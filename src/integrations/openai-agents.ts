/**
 * OpenAI Agents SDK auto-instrumentation.
 *
 * Plug into the Agents SDK tracing pipeline:
 *
 * ```ts
 * import { setTraceProcessors } from '@openai/agents';
 * import { Execlave } from '@execlave/sdk';
 * import { ExeclaveTracingProcessor } from '@execlave/sdk/integrations/openai-agents';
 *
 * const exe = new Execlave({ apiKey: '...' });
 * setTraceProcessors([new ExeclaveTracingProcessor(exe, { agentId: 'my-bot' })]);
 * ```
 *
 * The processor maps each agent_span / generation_span / function_span /
 * handoff_span / guardrail_span into an Execlave span via the shared
 * instrumentation layer.
 *
 * The processor traces. To enforce, use the guardrails below: the Agents
 * SDK runs them before a tool (or the agent) runs and honours their
 * decision, while a tracing processor cannot stop a run.
 *
 * ```ts
 * import { Agent, run } from '@openai/agents';
 * import {
 *   execlaveInputGuardrail,
 *   guardAgentTools,
 * } from '@execlave/sdk/integrations/openai-agents';
 *
 * const agent = new Agent({
 *   name: 'support',
 *   tools: [issueRefund],
 *   inputGuardrails: [execlaveInputGuardrail(exe, { agentId: 'support-bot' })],
 * });
 * guardAgentTools(agent, exe, { agentId: 'support-bot' });
 * ```
 *
 * No compile-time dependency on the OpenAI Agents SDK — span shapes and
 * guardrail definitions are duck-typed (they are the plain objects the SDK's
 * `defineToolInputGuardrail` and friends build).
 */

import type { Execlave } from '../client';
import { isEnforcementError } from '../errors';
import {
  Span,
  SPAN_KIND_AGENT,
  SPAN_KIND_GUARDRAIL,
  SPAN_KIND_HANDOFF,
  SPAN_KIND_LLM,
  SPAN_KIND_TOOL,
  getSpanTree,
} from '../instrumentation/spans';
import {
  truncateForClassifier,
  sealMetadataEntry,
  enforcePolicyBound,
  stopIfCheckFailed,
  toolCallOf,
} from './_actionBinding';
import { checkInput, checkToolCall, checkToolOutput, type ToolDecision } from './_toolGuard';

export interface ExeclaveTracingProcessorOptions {
  /** Agent id registered with Execlave. Required for enforcement. */
  agentId: string;
  /**
   * Run `enforcePolicy` on tool and input span starts. Default false.
   *
   * @deprecated The Agents SDK catches every error a tracing processor
   * throws, so this cannot stop a tool or a run; it only records decisions.
   * Enforce with {@link execlaveInputGuardrail} and {@link guardAgentTools}.
   */
  enforce?: boolean;
  sessionId?: string;
  userId?: string;
}

// Mapping from Agents-SDK span-data class names to Execlave span kinds.
// Keyed on `span.spanData.constructor.name` to stay version-tolerant.
const KIND_MAP: Record<string, string> = {
  AgentSpanData: SPAN_KIND_AGENT,
  GenerationSpanData: SPAN_KIND_LLM,
  ResponseSpanData: SPAN_KIND_LLM,
  FunctionSpanData: SPAN_KIND_TOOL,
  HandoffSpanData: SPAN_KIND_HANDOFF,
  GuardrailSpanData: SPAN_KIND_GUARDRAIL,
  CustomSpanData: SPAN_KIND_AGENT,
};

/**
 * TracingProcessor implementation for the OpenAI Agents SDK that streams
 * spans into Execlave.
 *
 * Implements the duck-typed methods the Agents SDK invokes: `onTraceStart`,
 * `onTraceEnd`, `onSpanStart`, `onSpanEnd`, `shutdown`, `forceFlush`.
 */
export class ExeclaveTracingProcessor {
  readonly name = 'ExeclaveTracingProcessor';

  private _exe: Execlave;
  private _agentId: string;
  private _enforce: boolean;
  private _sessionId?: string;
  private _userId?: string;
  private _tree: ReturnType<typeof getSpanTree>;
  private _spans = new Map<string, Span>();

  constructor(exe: Execlave, opts: ExeclaveTracingProcessorOptions) {
    if (!exe) throw new Error('ExeclaveTracingProcessor requires an Execlave client');
    if (!opts?.agentId) throw new Error('ExeclaveTracingProcessor requires agentId');
    this._exe = exe;
    this._agentId = opts.agentId;
    this._enforce = opts.enforce === true;
    if (this._enforce) {
      // eslint-disable-next-line no-console
      console.warn(
        '[execlave] ExeclaveTracingProcessor({ enforce: true }) is deprecated and cannot block: the ' +
          'Agents SDK catches every error a tracing processor throws. It only records decisions. ' +
          'Use execlaveInputGuardrail and guardAgentTools (@execlave/sdk/integrations/openai-agents) to enforce.',
      );
    }
    this._sessionId = opts.sessionId;
    this._userId = opts.userId;
    this._tree = getSpanTree(exe);
  }

  // --------------------------------------------------------------
  // TracingProcessor interface
  // --------------------------------------------------------------
  onTraceStart(_trace: unknown): void {
    /* no-op */
  }

  onTraceEnd(_trace: unknown): void {
    /* no-op */
  }

  async onSpanStart(span: any): Promise<void> {
    try {
      await this._startSpan(span);
    } catch (err) {
      if (isEnforcementError(err)) throw err;
      // eslint-disable-next-line no-console
      console.warn('[execlave] onSpanStart failed (non-fatal):', err);
    }
  }

  async onSpanEnd(span: any): Promise<void> {
    try {
      await this._endSpan(span);
    } catch (err) {
      if (isEnforcementError(err)) throw err;
      // eslint-disable-next-line no-console
      console.warn('[execlave] onSpanEnd failed (non-fatal):', err);
    }
  }

  async shutdown(): Promise<void> {
    try {
      await this._exe.flush();
    } catch {
      /* noop */
    }
  }

  async forceFlush(): Promise<void> {
    try {
      await this._exe.flush();
    } catch {
      /* noop */
    }
  }

  // --------------------------------------------------------------
  // Internals
  // --------------------------------------------------------------
  private async _enforceTool(toolName: string, args: unknown): Promise<void> {
    if (!this._enforce) return;
    try {
      await enforcePolicyBound(this._exe, {
        agentId: this._agentId,
        input: truncateForClassifier(args) ?? `tool:${toolName}`,
        tools: [toolName],
        toolCalls: [toolCallOf(toolName, args)],
        metadata: sealMetadataEntry('toolArguments', args),
        ...(this._userId ? { userId: this._userId } : {}),
        ...(this._sessionId ? { sessionId: this._sessionId } : {}),
      });
    } catch (err) {
      if (isEnforcementError(err)) throw err;
      stopIfCheckFailed(this._exe, err, `the tool call ${toolName}`);
      // eslint-disable-next-line no-console
      console.warn('[execlave] enforcePolicy failed (non-fatal):', err);
    }
  }

  private async _enforceInput(kind: string, name: string, input: unknown): Promise<void> {
    if (!this._enforce) return;
    const inputStr = truncateForClassifier(input);
    if (!inputStr) return;
    try {
      await enforcePolicyBound(this._exe, {
        agentId: this._agentId,
        input: inputStr,
        metadata: sealMetadataEntry('spanInput', input),
        ...(this._userId ? { userId: this._userId } : {}),
        ...(this._sessionId ? { sessionId: this._sessionId } : {}),
      });
    } catch (err) {
      if (isEnforcementError(err)) throw err;
      stopIfCheckFailed(this._exe, err, `the ${kind} input of ${name}`);
      // eslint-disable-next-line no-console
      console.warn(`[execlave] ${kind}:${name} input enforcement failed (non-fatal):`, err);
    }
  }

  private async _startSpan(span: any): Promise<void> {
    const spanId = getAttr(span, 'spanId') ?? getAttr(span, 'id');
    if (!spanId) return;
    const parentId = getAttr(span, 'parentId');
    const spanData = getAttr(span, 'spanData');
    const dataClass = spanData ? (spanData as { constructor?: { name?: string } }).constructor?.name ?? '' : '';
    const kind = (KIND_MAP[dataClass] ?? SPAN_KIND_AGENT) as Parameters<typeof this._tree.start>[0]['kind'];
    const name = spanName(spanData) ?? kind;

    // Enforcement runs before the span opens so a block aborts the SDK run
    // without producing an orphaned span. Tool spans check tool-allowlist
    // policies; agent/generation spans check injection/content policies on
    // the input (where prompt injection arrives).
    if (kind === SPAN_KIND_TOOL) {
      const args = getAttr(spanData, 'input') ?? getAttr(spanData, 'arguments');
      await this._enforceTool(name, args);
    } else if (kind === SPAN_KIND_AGENT || kind === SPAN_KIND_LLM) {
      const input = getAttr(spanData, 'input') ?? getAttr(spanData, 'messages') ?? getAttr(spanData, 'prompt');
      if (input) {
        await this._enforceInput(kind, name, input);
      }
    }

    const parent = parentId ? this._spans.get(String(parentId)) : null;
    const ourSpan = this._tree.start({
      kind,
      name,
      parent,
      agentId: this._agentId,
      sessionId: this._sessionId,
      userId: this._userId,
      metadata: { openaiAgentsSpanId: String(spanId) },
    });

    const input = getAttr(spanData, 'input');
    if (input !== undefined && input !== null) {
      try {
        ourSpan.setInput(input);
      } catch {
        /* noop */
      }
    }
    const model = getAttr(spanData, 'model');
    if (typeof model === 'string' && model) ourSpan.setModel(model);
    this._spans.set(String(spanId), ourSpan);
  }

  private async _endSpan(span: any): Promise<void> {
    const spanId = getAttr(span, 'spanId') ?? getAttr(span, 'id');
    if (!spanId) return;
    const ourSpan = this._spans.get(String(spanId));
    if (!ourSpan) return;
    this._spans.delete(String(spanId));

    const spanData = getAttr(span, 'spanData');
    const output = getAttr(spanData, 'output');
    if (output !== undefined && output !== null) {
      try {
        ourSpan.setOutput(output);
      } catch {
        /* noop */
      }
    }

    // Tool output enforcement: scan the result before it feeds back to the
    // model. A block-mode tool_output_scan policy throws PolicyBlockedError,
    // preventing poisoned/PII-laden tool output from reaching the LLM.
    const dataClass = spanData ? (spanData as { constructor?: { name?: string } }).constructor?.name ?? '' : '';
    const kind = KIND_MAP[dataClass] ?? SPAN_KIND_AGENT;
    if (this._enforce && kind === SPAN_KIND_TOOL && output) {
      const toolName = spanName(spanData) ?? 'unknown_tool';
      const input = getAttr(spanData, 'input') ?? getAttr(spanData, 'arguments');
      await this._exe.enforceToolOutput({
        agentId: this._agentId,
        toolName,
        output,
        input,
        ...(this._userId ? { userId: this._userId } : {}),
      });
    }

    const usage = getAttr(spanData, 'usage') as Record<string, unknown> | null;
    if (usage && typeof usage === 'object') {
      const p = (usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokens ?? usage.inputTokens) as
        | number
        | undefined;
      const c = (usage.completion_tokens ?? usage.output_tokens ?? usage.completionTokens ?? usage.outputTokens) as
        | number
        | undefined;
      if (typeof p === 'number' && typeof c === 'number') ourSpan.setTokens(p, c);
    }
    const error = getAttr(span, 'error');
    if (error) {
      const msg = (error as { message?: string }).message ?? truncateForClassifier(error) ?? 'error';
      const type = (error as { name?: string }).name ?? 'Error';
      ourSpan.finish('error', msg, type);
    } else {
      ourSpan.finish('success');
    }
  }
}

// ----------------------------------------------------------------------
// Defensive getters — span-data shape varies across SDK versions.
// ----------------------------------------------------------------------
function getAttr(obj: any, name: string): unknown {
  if (obj === null || obj === undefined) return undefined;
  // Try snake_case fallback (Python parity).
  const snake = name.replace(/([A-Z])/g, '_$1').toLowerCase();
  if (typeof obj === 'object') {
    if (name in obj && obj[name] !== undefined) return obj[name];
    if (snake in obj && obj[snake] !== undefined) return obj[snake];
  }
  return undefined;
}

function spanName(spanData: any): string | null {
  if (!spanData) return null;
  for (const attr of ['name', 'toolName', 'tool_name', 'functionName', 'function_name', 'agentName', 'agent_name', 'model']) {
    const v = getAttr(spanData, attr);
    if (typeof v === 'string' && v) return v;
  }
  return null;
}

// --------------------------------------------------------------
// Enforcement: guardrails the Agents SDK runs and honours
// --------------------------------------------------------------

export interface ExeclaveGuardrailOptions {
  /** The agent id registered with Execlave. */
  agentId: string;
  /** The end user the calls act for (recorded on refusals and approval requests). */
  userId?: string;
  /**
   * `'message'` (default) rejects the call and gives the model the reason in
   * place of the tool output; `'raise'` halts the run: `run` rejects with the
   * Agents SDK's `ToolInputGuardrailTripwireTriggered` /
   * `ToolOutputGuardrailTripwireTriggered` (current releases wrap it in a
   * `ToolCallError`, whose `error` is the tripwire).
   */
  onRefusal?: 'message' | 'raise';
}

const GUARDRAIL_MARKER = Symbol.for('execlave.guardrail');

type ToolGuardrailOutput = {
  behavior: { type: 'allow' } | { type: 'rejectContent'; message: string } | { type: 'throwException' };
  outputInfo?: unknown;
};

function checkOptions(fn: string, exe: Execlave, opts: { agentId?: string; onRefusal?: string }): void {
  if (!exe) throw new Error(`${fn} requires an Execlave client`);
  if (!opts?.agentId) throw new Error(`${fn} requires an agentId`);
  if (opts.onRefusal !== undefined && opts.onRefusal !== 'message' && opts.onRefusal !== 'raise') {
    throw new Error(`${fn}: onRefusal must be 'message' or 'raise'`);
  }
}

function guardrailOutput(decision: ToolDecision, onRefusal: 'message' | 'raise'): ToolGuardrailOutput {
  if (decision.allowed) {
    return { behavior: { type: 'allow' }, outputInfo: decision.warnings.length ? { warnings: decision.warnings } : undefined };
  }
  const outputInfo = { message: decision.message };
  if (onRefusal === 'raise') return { behavior: { type: 'throwException' }, outputInfo };
  return { behavior: { type: 'rejectContent', message: decision.message ?? '' }, outputInfo };
}

/** A function call's arguments arrive as a JSON string. */
function parseArguments(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * A tool input guardrail that checks each function tool call against
 * Execlave policy before the tool runs. Attach it with
 * `tool({ ..., inputGuardrails: [...] })`, or to every function tool of an
 * agent with {@link guardAgentTools}.
 */
export function execlaveToolGuardrail(exe: Execlave, opts: ExeclaveGuardrailOptions) {
  checkOptions('execlaveToolGuardrail', exe, opts);
  const onRefusal = opts.onRefusal ?? 'message';
  return {
    type: 'tool_input' as const,
    name: 'execlave_policy',
    [GUARDRAIL_MARKER]: true,
    run: async (data: { toolCall: { name?: string; arguments?: unknown } }): Promise<ToolGuardrailOutput> => {
      const call = data?.toolCall ?? {};
      const decision = await checkToolCall(exe, opts.agentId, String(call.name || 'tool'), parseArguments(call.arguments), {
        userId: opts.userId,
      });
      return guardrailOutput(decision, onRefusal);
    },
  };
}

/**
 * A tool output guardrail that scans each function tool's output against
 * Execlave policy (`tool_output_scan`) before the model sees it. A blocked
 * output is replaced by the reason (or the run halts with
 * `onRefusal: 'raise'`).
 */
export function execlaveToolOutputGuardrail(exe: Execlave, opts: ExeclaveGuardrailOptions) {
  checkOptions('execlaveToolOutputGuardrail', exe, opts);
  const onRefusal = opts.onRefusal ?? 'message';
  return {
    type: 'tool_output' as const,
    name: 'execlave_output_policy',
    [GUARDRAIL_MARKER]: true,
    run: async (data: { toolCall: { name?: string; arguments?: unknown }; output: unknown }): Promise<ToolGuardrailOutput> => {
      const call = data?.toolCall ?? {};
      const decision = await checkToolOutput(
        exe,
        opts.agentId,
        String(call.name || 'tool'),
        parseArguments(call.arguments),
        data?.output,
        { userId: opts.userId },
      );
      return guardrailOutput(decision, onRefusal);
    },
  };
}

export interface GuardAgentToolsOptions extends ExeclaveGuardrailOptions {
  /** Also scan each tool's output (`tool_output_scan`). Default true. */
  scanToolOutputs?: boolean;
}

/**
 * Add {@link execlaveToolGuardrail} (and, unless `scanToolOutputs: false`,
 * {@link execlaveToolOutputGuardrail}) to every function tool of `agent` (its
 * `tools` list; handoff targets are agents of their own and need their own
 * call). Idempotent per tool. Returns the agent.
 *
 * Tool objects are shared wherever they are used: a tool already guarded for
 * one agent keeps that guardrail (and its `agentId`).
 */
export function guardAgentTools<T extends { tools?: unknown[] }>(
  agent: T,
  exe: Execlave,
  opts: GuardAgentToolsOptions,
): T {
  checkOptions('guardAgentTools', exe, opts);
  const input = execlaveToolGuardrail(exe, opts);
  const output = opts.scanToolOutputs === false ? undefined : execlaveToolOutputGuardrail(exe, opts);
  const marked = (list: unknown[]) => list.some((g) => !!g && (g as Record<symbol, unknown>)[GUARDRAIL_MARKER]);
  for (const t of agent?.tools ?? []) {
    const fnTool = t as { type?: string; inputGuardrails?: unknown[]; outputGuardrails?: unknown[] };
    if (!fnTool || fnTool.type !== 'function') continue;
    const inputs = fnTool.inputGuardrails ?? [];
    if (!marked(inputs)) fnTool.inputGuardrails = [...inputs, input];
    if (output) {
      const outputs = fnTool.outputGuardrails ?? [];
      if (!marked(outputs)) fnTool.outputGuardrails = [...outputs, output];
    }
  }
  return agent;
}

/**
 * An input guardrail that checks the agent's input against Execlave policy
 * before the model runs (`runInParallel: false`). A refusal trips it: `run`
 * rejects with `InputGuardrailTripwireTriggered`, whose
 * `result.output.outputInfo.message` holds the reason.
 */
export function execlaveInputGuardrail(exe: Execlave, opts: Omit<ExeclaveGuardrailOptions, 'onRefusal'>) {
  checkOptions('execlaveInputGuardrail', exe, opts);
  return {
    name: 'execlave_input_policy',
    runInParallel: false,
    execute: async (args: { input: unknown }) => {
      const decision = await checkInput(exe, opts.agentId, args?.input, { userId: opts.userId });
      return {
        tripwireTriggered: !decision.allowed,
        outputInfo: { message: decision.message, warnings: decision.warnings },
      };
    },
  };
}
