/**
 * One policy check for a single tool call (or an agent's input), shared by
 * every adapter that can stop a tool before it runs: LangChain agent
 * middleware, OpenAI Agents SDK tool and input guardrails. Mirror of the
 * Python SDK's `_tool_guard`.
 *
 * `checkToolCall` asks Execlave whether the call may run and turns the answer
 * into a {@link ToolDecision}. It never throws for a policy outcome, so each
 * adapter decides how a refusal reaches the agent (a returned tool message, a
 * guardrail's rejection). The enforcement modes arrive here as the client
 * already implements them:
 *
 * - `warn` / `monitor`: the server answers allowed with `warnings`. The call
 *   runs; the warnings are logged and returned.
 * - `block` (including the kill switch): the client throws a halt decision
 *   (`PolicyBlockedError`, `AgentPausedError`, ...). The call is refused.
 * - `require_approval`: the client waits for the reviewer's decision through
 *   the existing approval flow and returns when approved, or throws
 *   `PolicyDeniedError` / `ApprovalTimeoutError`. The call runs or is refused.
 *
 * Outages and checks that fail without a decision follow the client's
 * `enforcementOnOutage`: `fail_open` (the default) lets the call run and logs
 * the failure; `fail_closed` refuses it. A plan limit under
 * `planLimitBehavior: 'fail_closed'` arrives as `EnforcementPlanLimitError`, a
 * halt decision, and is refused like a block.
 */

import type { Execlave } from '../client';
import { isEnforcementError } from '../errors';
import type { EnforceViolation } from '../types';
import {
  checkFailureStops,
  enforcePolicyBound,
  sealMetadataEntry,
  truncateForClassifier,
  toolCallOf,
} from './_actionBinding';
import { conversationHistory, lastUserIndex, textOf } from './_conversation';

export const REFUSAL_PREFIX = 'Execlave policy blocked this tool call';
export const INPUT_REFUSAL_PREFIX = 'Execlave policy blocked this input';

/** The outcome of checking one tool call or input. */
export interface ToolDecision {
  allowed: boolean;
  /** Text for the agent when refused: "<prefix>: <reason>". */
  message?: string;
  /** The refusal itself (a halt decision, or the error of a check that must stop the call). */
  error?: Error;
  /** Warn/monitor-mode findings on an allowed call. */
  warnings: EnforceViolation[];
}

export interface CheckOptions {
  /** The end user the call acts for (recorded on refusals and approval requests). */
  userId?: string;
}

/**
 * Check one tool call against Execlave policy. Waits for as long as an
 * approval is pending.
 */
export async function checkToolCall(
  exe: Execlave,
  agentId: string,
  toolName: string,
  toolInput: unknown,
  opts: CheckOptions = {},
): Promise<ToolDecision> {
  return decide(exe, REFUSAL_PREFIX, `tool ${toolName}`, () =>
    enforcePolicyBound(exe, {
      agentId,
      input: truncateForClassifier(toolInput) ?? `tool:${toolName}`,
      tools: [toolName],
      toolCalls: [toolCallOf(toolName, toolInput)],
      metadata: sealMetadataEntry('toolInput', toolInput),
      ...(opts.userId ? { userId: opts.userId } : {}),
    }),
  );
}

/**
 * Check an agent's input (the user's message, or a message list) against
 * Execlave policy before the agent acts on it. For a message list the latest
 * user message is the input and the turns before it go as
 * `conversationHistory` (multi-turn injection is only visible across turns).
 * Same outcomes as {@link checkToolCall}; an input with no text is allowed
 * unchecked.
 */
export async function checkInput(
  exe: Execlave,
  agentId: string,
  agentInput: unknown,
  opts: CheckOptions = {},
): Promise<ToolDecision> {
  const text = truncateForClassifier(inputText(agentInput));
  if (!text) return { allowed: true, warnings: [] };
  const history = conversationHistory(agentInput);
  return decide(exe, INPUT_REFUSAL_PREFIX, 'agent input', () =>
    enforcePolicyBound(exe, {
      agentId,
      input: text,
      metadata: sealMetadataEntry('agentInput', agentInput),
      ...(opts.userId ? { userId: opts.userId } : {}),
      ...(history ? { conversationHistory: history } : {}),
    }),
  );
}

export const OUTPUT_REFUSAL_PREFIX = 'Execlave policy blocked this tool output';

/**
 * Scan a tool's output against Execlave policy (`tool_output_scan`) before the
 * model sees it: the preventive side of indirect prompt injection and data
 * leaks through tool results. Same outcomes as {@link checkToolCall}.
 */
export async function checkToolOutput(
  exe: Execlave,
  agentId: string,
  toolName: string,
  toolInput: unknown,
  output: unknown,
  opts: CheckOptions = {},
): Promise<ToolDecision> {
  return decide(exe, OUTPUT_REFUSAL_PREFIX, `output of tool ${toolName}`, () =>
    exe.enforceToolOutput({
      agentId,
      toolName,
      input: toolInput,
      output,
      ...(opts.userId ? { userId: opts.userId } : {}),
    }),
  );
}

async function decide(
  exe: Execlave,
  prefix: string,
  subject: string,
  check: () => Promise<{ warnings?: EnforceViolation[] }>,
): Promise<ToolDecision> {
  let result: { warnings?: EnforceViolation[] };
  try {
    result = await check();
  } catch (err) {
    if (isEnforcementError(err)) {
      return { allowed: false, message: `${prefix}: ${reason(err as Error)}`, error: err as Error, warnings: [] };
    }
    if (checkFailureStops(exe)) {
      // eslint-disable-next-line no-console
      console.warn('[execlave] Policy check failed for %s; refused (fail_closed):', subject, err);
      return {
        allowed: false,
        message: `${prefix}: ${checkFailed(err)}`,
        error: err instanceof Error ? err : new Error(String(err)),
        warnings: [],
      };
    }
    // eslint-disable-next-line no-console
    console.warn('[execlave] Policy check failed for %s (non-fatal):', subject, err);
    return { allowed: true, warnings: [] };
  }
  const warnings = (result?.warnings ?? []).filter((w) => w && typeof w === 'object');
  for (const w of warnings) {
    // eslint-disable-next-line no-console
    console.warn('[execlave] Execlave policy warning for %s: %s', subject, w.message ?? w.policyName ?? '');
  }
  return { allowed: true, warnings };
}

/**
 * The text of an input: a string as is; for a message list, the latest user
 * message's text (the earlier turns go as conversationHistory), or every
 * message's text when there is no user message.
 */
function inputText(agentInput: unknown): unknown {
  if (!Array.isArray(agentInput)) return agentInput;
  const last = lastUserIndex(agentInput);
  const messages = last >= 0 ? [agentInput[last]] : agentInput;
  const parts = messages
    .map((item) => textOf(item && typeof item === 'object' && 'content' in item ? (item as { content: unknown }).content : item))
    .filter((t): t is string => !!t);
  return parts.join('\n');
}

function checkFailed(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  const message = err instanceof Error ? err.message : String(err);
  return `the policy check failed and the client is fail_closed (${name}: ${message})`;
}

/**
 * The refusal in words the model (and a person reading the transcript) can
 * act on: each violated policy's message and name when the server sent them,
 * else the error text (denied or expired approval, outage, ...).
 */
function reason(err: Error): string {
  const violations = (err as { violations?: unknown }).violations;
  if (Array.isArray(violations)) {
    const parts = violations
      .filter((v): v is { message: string; policyName?: string } => !!v && typeof v === 'object' && !!v.message)
      .map((v) => (v.policyName ? `${v.message} (policy: ${v.policyName})` : String(v.message)));
    if (parts.length) return parts.join('; ');
  }
  return err.message;
}
