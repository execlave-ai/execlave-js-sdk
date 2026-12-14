/**
 * LangChain JS auto-instrumentation.
 *
 * Usage:
 *
 * ```ts
 * import { Execlave } from '@execlave/sdk';
 * import { ExeclaveCallbackHandler } from '@execlave/sdk/integrations/langchain';
 *
 * const exe = new Execlave({ apiKey: '...' });
 * const handler = new ExeclaveCallbackHandler(exe, { agentId: 'my-bot' });
 * await chain.invoke({ q }, { callbacks: [handler] });
 * ```
 *
 * Uses LangChain's `BaseCallbackHandler` (soft-imported so
 * `@execlave/sdk` has no compile-time dependency on langchain).
 * Consumers must install `@langchain/core` >= 0.3 themselves.
 *
 * Only TypeScript types are duck-typed here; at runtime the handler
 * implements the method names LangChain expects.
 */

import type { Execlave } from '../client';
import { isEnforcementError } from '../errors';
import {
  Span,
  SPAN_KIND_AGENT,
  SPAN_KIND_CHAIN,
  SPAN_KIND_LLM,
  SPAN_KIND_RETRIEVER,
  SPAN_KIND_TOOL,
  getSpanTree,
} from '../instrumentation/spans';
import {
  sealMetadataEntry,
  enforcePolicyBound,
  stopIfCheckFailed,
  type SealedMetadata,
  toolCallOf,
} from './_actionBinding';
import { conversationHistory, lastUserIndex, textOf } from './_conversation';
import type { ConversationTurn, ToolCall } from '../types';

/** The text of the latest user message in one conversation, cut for the classifier. */
function latestUserText(conversation: unknown[]): string | null {
  const i = lastUserIndex(conversation);
  if (i < 0) return null;
  const text = textOf((conversation[i] as { content?: unknown })?.content);
  return text ? text.slice(0, 4000) : null;
}

export interface ExeclaveCallbackHandlerOptions {
  /** Agent id registered with Execlave. Required for enforcement. */
  agentId: string;
  /** Run `enforcePolicy` on chain/tool starts. Default true. */
  enforce?: boolean;
  sessionId?: string;
  userId?: string;
}

/**
 * LangChain callback handler that streams into Execlave.
 *
 * This class does not `extends BaseCallbackHandler` at compile time —
 * we duck-type the interface so the SDK package does not require
 * `@langchain/core` to be installed. When registered with
 * `config.callbacks`, LangChain invokes matching methods by name.
 */
export class ExeclaveCallbackHandler {
  // LangChain inspects these. `name` is used for trace metadata.
  readonly name = 'ExeclaveCallbackHandler';
  readonly raiseError = true;
  readonly awaitHandlers = true;

  private _exe: Execlave;
  private _agentId: string;
  private _enforce: boolean;
  private _sessionId?: string;
  private _userId?: string;
  private _tree: ReturnType<typeof getSpanTree>;
  private _spans = new Map<string, Span>();
  private _toolMeta = new Map<string, { toolName: string; input: unknown }>();
  // Run IDs whose input has already been enforced (a top-level chain) or that
  // descend from such a run. Used so an LLM/chat callback nested under an
  // already-enforced chain is not gated a second time, while a direct
  // `model.invoke()` with no enforced ancestor still gets enforced.
  private _enforcedRuns = new Set<string>();

  constructor(exe: Execlave, opts: ExeclaveCallbackHandlerOptions) {
    if (!exe) throw new Error('ExeclaveCallbackHandler requires an Execlave client');
    if (!opts?.agentId) throw new Error('ExeclaveCallbackHandler requires agentId');
    this._exe = exe;
    this._agentId = opts.agentId;
    this._enforce = opts.enforce !== false;
    this._sessionId = opts.sessionId;
    this._userId = opts.userId;
    this._tree = getSpanTree(exe);
  }

  // --------------------------------------------------------------
  // Helpers
  // --------------------------------------------------------------
  private _open(
    runId: string,
    parentRunId: string | undefined,
    kind: Parameters<typeof this._tree.start>[0]['kind'],
    name: string,
    input?: unknown,
    metadata?: Record<string, unknown>,
  ): Span {
    const parent = parentRunId ? this._spans.get(parentRunId) : null;
    const span = this._tree.start({
      kind,
      name,
      parent,
      agentId: this._agentId,
      sessionId: this._sessionId,
      userId: this._userId,
      metadata,
    });
    if (input !== undefined) span.setInput(input);
    this._spans.set(runId, span);
    return span;
  }

  private _close(
    runId: string,
    output: unknown,
    status: 'success' | 'error' = 'success',
    errorMessage?: string,
    errorType?: string,
  ): void {
    this._enforcedRuns.delete(runId);
    const span = this._spans.get(runId);
    if (!span) return;
    this._spans.delete(runId);
    if (output !== undefined) {
      try {
        span.setOutput(output);
      } catch {
        /* noop */
      }
    }
    span.finish(status, errorMessage, errorType);
  }

  private async _enforceCall(
    input: string,
    tools?: string[],
    metadata?: SealedMetadata,
    history?: ConversationTurn[],
    toolCalls?: ToolCall[],
  ): Promise<void> {
    if (!this._enforce) return;
    try {
      await enforcePolicyBound(this._exe, {
        agentId: this._agentId,
        input,
        tools,
        metadata,
        ...(toolCalls ? { toolCalls } : {}),
        ...(this._userId ? { userId: this._userId } : {}),
        ...(this._sessionId ? { sessionId: this._sessionId } : {}),
        ...(history ? { conversationHistory: history } : {}),
      });
    } catch (err) {
      if (isEnforcementError(err)) throw err;
      stopIfCheckFailed(this._exe, err, 'the LangChain run');
      // eslint-disable-next-line no-console
      console.warn('[execlave] enforcePolicy failed (non-fatal):', err);
    }
  }

  // --------------------------------------------------------------
  // Chain callbacks
  // --------------------------------------------------------------
  async handleChainStart(
    chain: { name?: string; id?: string[] } | undefined,
    inputs: Record<string, unknown>,
    runId: string,
    // The trailing parameters are read positionally by LangChain, and their
    // ORDER CHANGED between major versions:
    //
    //   0.3.x  (…, runId, parentRunId?, tags?, metadata?, runType?, runName?)
    //   1.x    (…, runId, runType?, tags?, metadata?, runName?, parentRunId?, extra?)
    //
    // Binding `parentRunId` to the 4th position — correct for 0.3 — silently
    // receives `runType` (the string "chain") under 1.x. That is not a cosmetic
    // break: `!parentRunId` would then be false for every root chain, so
    // chain-level enforcement would never run, and the trace tree would be
    // parented to a non-existent run. Resolve it by shape instead of position.
    ...rest: unknown[]
  ): Promise<void> {
    const parentRunId = resolveParentRunId(rest);
    const name = chain?.name ?? chain?.id?.[chain.id.length - 1] ?? 'chain';
    if (!parentRunId) {
      // `extractInputText` only pulls known keys or joins top-level string
      // values — nested objects and non-string fields are silently dropped
      // from what gets bound. The certificate's digest must cover the WHOLE
      // sealed action context, so the full raw `inputs` dict goes in
      // metadata too: a drift there must still invalidate the certificate.
      const inputText = extractInputText(inputs);
      if (inputText) {
        await this._enforceCall(inputText, undefined, sealMetadataEntry('chainInputs', inputs));
        // Claim coverage only once enforcement actually ran, so nested LLM/chat callbacks
        // skip re-gating. Marking a run covered when its input yielded no text would let a
        // structured input (a message array, a state object) bypass every check: the chain
        // is skipped here and the model call below it trusts this run as already enforced.
        // An input with no text leaves the run uncovered, so the model call enforces its own.
        this._enforcedRuns.add(runId);
      }
    } else if (this._enforcedRuns.has(parentRunId)) {
      // Propagate coverage down the tree: a child chain under an enforced
      // ancestor is itself covered.
      this._enforcedRuns.add(runId);
    }
    this._open(runId, parentRunId, SPAN_KIND_CHAIN, name, inputs);
  }

  async handleChainEnd(outputs: unknown, runId: string): Promise<void> {
    this._close(runId, outputs, 'success');
  }

  async handleChainError(error: Error, runId: string): Promise<void> {
    this._close(runId, undefined, 'error', error?.message, error?.name);
  }

  // --------------------------------------------------------------
  // LLM callbacks
  // --------------------------------------------------------------
  async handleLLMStart(
    llm: { name?: string; id?: string[] } | undefined,
    prompts: string[],
    runId: string,
    parentRunId?: string,
    extraParams?: Record<string, unknown>,
  ): Promise<void> {
    // Enforce at the LLM boundary when no enforced ancestor covers this run —
    // i.e. a direct `model.invoke()`/`llm.invoke()` with no wrapping chain.
    // Without this the most common LangChain call shape is traced but never
    // gated, so a block-mode policy silently fails to stop the LLM call.
    if (!this._isCovered(parentRunId)) {
      const inputText = prompts.filter((p) => typeof p === 'string' && p).join('\n');
      if (inputText) {
        await this._enforceCall(inputText, undefined, sealMetadataEntry('llmPrompts', prompts));
      }
    }
    const name = llm?.name ?? llm?.id?.[llm.id.length - 1] ?? 'llm';
    const span = this._open(runId, parentRunId, SPAN_KIND_LLM, name, prompts);
    const invocation = (extraParams?.invocation_params ?? {}) as Record<string, unknown>;
    const model = (invocation.model ?? invocation.model_name) as string | undefined;
    if (model) span.setModel(model);
  }

  async handleChatModelStart(
    llm: { name?: string; id?: string[] } | undefined,
    messages: unknown[],
    runId: string,
    parentRunId?: string,
    extraParams?: Record<string, unknown>,
  ): Promise<void> {
    // Same LLM-boundary enforcement as handleLLMStart, for chat models.
    if (!this._isCovered(parentRunId)) {
      // One conversation (the usual case): its latest user message is the
      // input and the earlier turns go as conversationHistory. Otherwise
      // (a batch), every message's text.
      const conversation = messages.length === 1 && Array.isArray(messages[0]) ? (messages[0] as unknown[]) : null;
      const latest = conversation ? latestUserText(conversation) : null;
      const inputText = latest ?? extractMessagesText(messages);
      if (inputText) {
        await this._enforceCall(
          inputText,
          undefined,
          sealMetadataEntry('chatMessages', messages),
          latest && conversation ? conversationHistory(conversation) : undefined,
        );
      }
    }
    const name = llm?.name ?? llm?.id?.[llm.id.length - 1] ?? 'chat_model';
    const span = this._open(runId, parentRunId, SPAN_KIND_LLM, name, messages);
    const invocation = (extraParams?.invocation_params ?? {}) as Record<string, unknown>;
    const model = (invocation.model ?? invocation.model_name) as string | undefined;
    if (model) span.setModel(model);
  }

  /** A run is covered when an ancestor chain has already enforced its input. */
  private _isCovered(parentRunId?: string): boolean {
    return !!parentRunId && this._enforcedRuns.has(parentRunId);
  }

  async handleLLMEnd(output: any, runId: string): Promise<void> {
    const span = this._spans.get(runId);
    if (span) {
      const usage = output?.llmOutput?.tokenUsage ?? output?.llmOutput?.usage;
      if (usage) {
        const p = usage.promptTokens ?? usage.prompt_tokens ?? usage.input_tokens;
        const c = usage.completionTokens ?? usage.completion_tokens ?? usage.output_tokens;
        if (typeof p === 'number' && typeof c === 'number') span.setTokens(p, c);
      }
      const texts: string[] = [];
      for (const batch of output?.generations ?? []) {
        for (const gen of batch ?? []) {
          if (typeof gen.text === 'string') texts.push(gen.text);
          else if (gen.message?.content) texts.push(String(gen.message.content));
        }
      }
      if (texts.length) span.setOutput(texts.length === 1 ? texts[0] : texts);
    }
    this._close(runId, undefined, 'success');
  }

  async handleLLMError(error: Error, runId: string): Promise<void> {
    this._close(runId, undefined, 'error', error?.message, error?.name);
  }

  // --------------------------------------------------------------
  // Tool callbacks
  // --------------------------------------------------------------
  async handleToolStart(
    tool: { name?: string; id?: string[] } | undefined,
    input: string,
    runId: string,
    parentRunId?: string,
  ): Promise<void> {
    const toolName = tool?.name ?? tool?.id?.[tool.id.length - 1] ?? 'tool';
    // Seal the whole tool input into metadata, as the MCP, CrewAI and OpenAI adapters do: the
    // certificate's digest covers the sealed action context, not the classifier text, so
    // without this a change to the arguments would not invalidate it.
    await this._enforceCall(
      input ?? `tool:${toolName}`,
      [toolName],
      input === undefined || input === null ? undefined : sealMetadataEntry('toolInput', input),
      undefined,
      [toolCallOf(toolName, input)],
    );
    this._toolMeta.set(runId, { toolName, input });
    this._open(runId, parentRunId, SPAN_KIND_TOOL, toolName, input, { toolName });
  }

  async handleToolEnd(output: unknown, runId: string): Promise<void> {
    const meta = this._toolMeta.get(runId);
    this._toolMeta.delete(runId);
    if (this._enforce && meta && output !== undefined && output !== null) {
      await this._exe.enforceToolOutput({
        agentId: this._agentId,
        toolName: meta.toolName,
        output,
        input: meta.input,
        ...(this._userId ? { userId: this._userId } : {}),
      });
    }
    this._close(runId, output, 'success');
  }

  async handleToolError(error: Error, runId: string): Promise<void> {
    this._close(runId, undefined, 'error', error?.message, error?.name);
  }

  // --------------------------------------------------------------
  // Agent callbacks
  // --------------------------------------------------------------
  async handleAgentAction(action: { tool?: string; toolInput?: unknown }, runId: string, parentRunId?: string): Promise<void> {
    this._open(
      runId,
      parentRunId,
      SPAN_KIND_AGENT,
      String(action?.tool ?? 'agent_action'),
      action?.toolInput,
      { agentAction: String(action?.tool ?? 'agent_action') },
    );
  }

  async handleAgentEnd(action: { returnValues?: unknown; log?: unknown }, runId: string): Promise<void> {
    this._close(runId, action?.returnValues ?? action?.log, 'success');
  }

  // --------------------------------------------------------------
  // Retriever callbacks
  // --------------------------------------------------------------
  async handleRetrieverStart(
    retriever: { name?: string } | undefined,
    query: string,
    runId: string,
    parentRunId?: string,
  ): Promise<void> {
    const name = retriever?.name ?? 'retriever';
    this._open(runId, parentRunId, SPAN_KIND_RETRIEVER, name, query);
  }

  async handleRetrieverEnd(documents: any[], runId: string): Promise<void> {
    const span = this._spans.get(runId);
    if (span && Array.isArray(documents)) {
      span.addMetadata({
        retrievedDocs: documents.map((d) => ({
          id: d?.metadata?.id ?? d?.metadata?.source,
          length: typeof d?.pageContent === 'string' ? d.pageContent.length : 0,
        })),
      });
    }
    this._close(runId, undefined, 'success');
  }

  async handleRetrieverError(error: Error, runId: string): Promise<void> {
    this._close(runId, undefined, 'error', error?.message, error?.name);
  }
}

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

/**
 * LangChain's closed vocabulary for `runType`. A parent run id is never one of
 * these, which is what makes the two call shapes below separable.
 */
const RUN_TYPES = new Set([
  'chain',
  'llm',
  'tool',
  'retriever',
  'prompt',
  'parser',
  'embedding',
]);

/** LangChain run ids are UUIDs; `runName` is a human label and is not. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Recover `parentRunId` from `handleChainStart`'s trailing arguments across
 * LangChain major versions, which pass it at different positions:
 *
 *   0.3.x  (chain, inputs, runId, parentRunId?, tags?, metadata?, runType?, runName?)
 *   1.x    (chain, inputs, runId, runType?, tags?, metadata?, runName?, parentRunId?, extra?)
 *
 * The first trailing slot decides which shape this is: under 0.3 it holds the
 * parent run id, under 1.x it holds `runType`. Since `runType` comes from a
 * closed vocabulary and a run id never does, a string there that is not a known
 * run type is a parent run id — which also keeps non-UUID run ids working.
 *
 * When that slot is a run type (1.x) or absent (a 0.3 root chain), the 1.x
 * parent slot is consulted, and there a UUID shape is required: under 0.3 the
 * same index holds `runName`, and mistaking a chain's display name for a parent
 * id would suppress enforcement on a root chain.
 *
 * Every ambiguous case therefore resolves to `undefined`, which the handler
 * reads as "root chain — enforce it". Misidentification fails toward enforcing
 * rather than skipping.
 */
export function resolveParentRunId(rest: unknown[]): string | undefined {
  const first = rest[0];
  if (typeof first === 'string' && !RUN_TYPES.has(first)) return first;

  const atV1 = rest[4];
  if (typeof atV1 === 'string' && UUID_RE.test(atV1)) return atV1;
  return undefined;
}

/** Bounds for walking a structured input: depth, total text collected. */
const MAX_TEXT_DEPTH = 12;
const MAX_TEXT_CHARS = 100_000;

/**
 * Collect the text a model would receive from a nested value: strings, array items, object
 * values. A LangChain message is read once, from `content` (a string, or parts whose `text`
 * counts), so its serialised copies (`lc_kwargs`, ...) do not repeat it. Cycle-safe and bounded.
 */
function collectText(
  value: unknown,
  parts: string[],
  seen: WeakSet<object>,
  depth: number,
  budget: { chars: number },
): void {
  if (depth > MAX_TEXT_DEPTH || budget.chars <= 0) return;
  if (typeof value === 'string') {
    if (value) {
      parts.push(value);
      budget.chars -= value.length;
    }
    return;
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) collectText(item, parts, seen, depth + 1, budget);
    return;
  }
  const content = (value as { content?: unknown }).content;
  if (typeof content === 'string') {
    collectText(content, parts, seen, depth + 1, budget);
    return;
  }
  if (Array.isArray(content)) {
    for (const part of content) {
      const text = part && typeof part === 'object' ? (part as { text?: unknown }).text : part;
      collectText(text, parts, seen, depth + 1, budget);
    }
    return;
  }
  for (const v of Object.values(value)) collectText(v, parts, seen, depth + 1, budget);
}

function extractInputText(inputs: Record<string, unknown>): string | null {
  if (!inputs || typeof inputs !== 'object') return null;

  // Flat inputs: a known key, else the joined top-level strings. Unchanged.
  let flat = '';
  for (const key of ['input', 'question', 'query', 'q', 'prompt', 'text']) {
    const v = (inputs as any)[key];
    if (typeof v === 'string' && v) {
      flat = v;
      break;
    }
  }
  if (!flat) {
    flat = Object.values(inputs)
      .filter((v): v is string => typeof v === 'string')
      .join(' ');
  }

  // Structured inputs (message arrays, state objects, chat history) hold text a model will
  // read just as much as a flat string does. Without this they extracted to nothing and
  // skipped enforcement entirely.
  const nested: string[] = [];
  const seen = new WeakSet<object>();
  const budget = { chars: MAX_TEXT_CHARS };
  for (const v of Object.values(inputs)) {
    if (v && typeof v === 'object') collectText(v, nested, seen, 0, budget);
  }

  const text = [flat, ...nested].filter(Boolean).join('\n');
  return text || null;
}

/**
 * Pull enforceable text out of a chat-model `messages` argument. LangChain
 * passes `BaseMessage[][]` (a batch of message lists); we flatten it and take
 * each message's string `content`, so the enforced input reflects what the
 * model will actually receive.
 */
function extractMessagesText(messages: unknown[]): string | null {
  const parts: string[] = [];
  const visit = (m: unknown): void => {
    if (Array.isArray(m)) {
      m.forEach(visit);
    } else if (m && typeof m === 'object') {
      const content = (m as any).content;
      if (typeof content === 'string' && content) parts.push(content);
      else if (Array.isArray(content)) {
        for (const c of content) {
          if (typeof c === 'string') parts.push(c);
          else if (c && typeof c === 'object' && typeof (c as any).text === 'string') {
            parts.push((c as any).text);
          }
        }
      }
    } else if (typeof m === 'string' && m) {
      parts.push(m);
    }
  };
  messages.forEach(visit);
  return parts.length ? parts.join('\n') : null;
}

// Agent middleware for createAgent (langchain 1.x): enforcement before every tool call.
export { execlaveMiddleware } from './langchain-middleware';
export type { ExeclaveMiddlewareOptions, ExeclaveAgentMiddleware } from './langchain-middleware';
