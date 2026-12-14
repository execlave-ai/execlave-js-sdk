/**
 * LangChain.js agent middleware that enforces Execlave policy on every tool
 * call: {@link execlaveMiddleware}. For agents built with `createAgent` from
 * `langchain` 1.x (agent middleware lives in the `langchain` package).
 * Mirror of the Python SDK's `ExeclaveMiddleware`.
 *
 * ```ts
 * import { createAgent } from 'langchain';
 * import { Execlave } from '@execlave/sdk';
 * import { execlaveMiddleware } from '@execlave/sdk/integrations/langchain';
 *
 * const exe = new Execlave({ apiKey: process.env.EXECLAVE_API_KEY! });
 * const agent = createAgent({
 *   model: 'openai:gpt-4.1',
 *   tools: [issueRefund],
 *   middleware: [execlaveMiddleware(exe, { agentId: 'support-bot' })],
 * });
 * ```
 *
 * Before each tool call the middleware asks Execlave whether it may run
 * (`wrapToolCall`):
 *
 * - **warn** (or monitor): the tool runs; the warning is logged.
 * - **block** (including the kill switch): the tool does not run. The agent
 *   receives a `ToolMessage` with `status: 'error'` and the content
 *   "Execlave policy blocked this tool call: <reason>", so the model can tell
 *   the user or choose another action. Pass `onRefusal: 'raise'` to stop the
 *   run instead: `invoke` rejects with LangChain's `MiddlewareError`, whose
 *   `cause` is the refusal (`PolicyBlockedError` and friends);
 *   `findEnforcementError(err)` returns it.
 * - **require_approval**: the call waits for the reviewer's decision through
 *   the client's approval flow (Slack or the dashboard), then runs or is
 *   refused as above.
 *
 * After the tool runs, its output is scanned (`tool_output_scan` policies)
 * before the model sees it. A blocked output is replaced by an error
 * `ToolMessage` "Execlave policy blocked this tool output: <reason>" (or the
 * run stops with `onRefusal: 'raise'`). Pass `scanToolOutputs: false` to skip
 * the scan.
 *
 * Outages follow the client's `enforcementOnOutage`: `fail_open` (the default)
 * lets the call run and reports the bypass to Execlave; `fail_closed` refuses
 * it.
 *
 * The middleware enforces; it does not trace. Add
 * {@link ExeclaveCallbackHandler} to the run's callbacks for spans (it also
 * enforces, so pass `enforce: false` to it when both are used, to avoid
 * checking each tool call twice).
 *
 * No compile-time dependency on `langchain`: the middleware object carries
 * LangChain's global middleware brand (`Symbol.for('AgentMiddleware')`), and
 * the refusal `ToolMessage` is built from the installed `@langchain/core`.
 */

import type { Execlave } from '../client';
import { checkToolCall, checkToolOutput, REFUSAL_PREFIX, type ToolDecision } from './_toolGuard';

export interface ExeclaveMiddlewareOptions {
  /** The agent id registered with Execlave. */
  agentId: string;
  /** The end user the calls act for (recorded on refusals and approval requests). */
  userId?: string;
  /**
   * `'message'` (default) returns the refusal to the model as an error
   * `ToolMessage`; `'raise'` stops the run with the refusal error.
   */
  onRefusal?: 'message' | 'raise';
  /**
   * Scan each tool's output against `tool_output_scan` policies before the
   * model sees it. Default true.
   */
  scanToolOutputs?: boolean;
}

/** The tool call a `wrapToolCall` hook receives (the fields used here). */
interface ToolCallRequestLike {
  toolCall: { name?: string; args?: unknown; id?: string };
}

type ToolCallHandlerLike = (request: ToolCallRequestLike) => unknown;

/**
 * The middleware object `createAgent({ middleware: [...] })` accepts. Typed
 * loosely so the SDK has no compile-time dependency on `langchain`; it is
 * assignable to LangChain's `AgentMiddleware`.
 */
export interface ExeclaveAgentMiddleware {
  readonly name: string;
  wrapToolCall: (request: any, handler: any) => Promise<any>;
}

const MIDDLEWARE_BRAND = Symbol.for('AgentMiddleware');

/**
 * Enforce Execlave policy before every tool call of a LangChain.js agent
 * (`createAgent`). See the module documentation for the outcomes.
 */
export function execlaveMiddleware(
  exe: Execlave,
  opts: ExeclaveMiddlewareOptions,
): ExeclaveAgentMiddleware {
  if (!exe) throw new Error('execlaveMiddleware requires an Execlave client');
  if (!opts?.agentId) throw new Error('execlaveMiddleware requires an agentId');
  const onRefusal = opts.onRefusal ?? 'message';
  if (onRefusal !== 'message' && onRefusal !== 'raise') {
    throw new Error("execlaveMiddleware: onRefusal must be 'message' or 'raise'");
  }

  const refuse = (request: ToolCallRequestLike, decision: ToolDecision): unknown => {
    if (onRefusal === 'raise' && decision.error) throw decision.error;
    const { ToolMessage } = loadMessages();
    const call = request.toolCall ?? {};
    return new ToolMessage({
      content: decision.message ?? REFUSAL_PREFIX,
      tool_call_id: call.id ?? '',
      name: call.name,
      status: 'error',
    });
  };

  return {
    [MIDDLEWARE_BRAND]: true,
    name: 'ExeclaveMiddleware',
    wrapToolCall: async (request: ToolCallRequestLike, handler: ToolCallHandlerLike) => {
      const call = request?.toolCall ?? {};
      const decision = await checkToolCall(exe, opts.agentId, String(call.name || 'tool'), call.args, {
        userId: opts.userId,
      });
      if (!decision.allowed) return refuse(request, decision);
      const result = await handler(request);
      if (opts.scanToolOutputs === false || !isToolMessage(result)) return result;
      const scan = await checkToolOutput(exe, opts.agentId, String(call.name || 'tool'), call.args, result.content, {
        userId: opts.userId,
      });
      return scan.allowed ? result : refuse(request, scan);
    },
  } as ExeclaveAgentMiddleware;
}

/** A ToolMessage (a Command, which also updates agent state, is passed through unscanned). */
function isToolMessage(value: unknown): value is { content: unknown } {
  if (!value || typeof value !== 'object') return false;
  const v = value as { _getType?: () => string; type?: string; content?: unknown };
  const kind = typeof v._getType === 'function' ? v._getType() : v.type;
  return kind === 'tool' && 'content' in v;
}

function loadMessages(): { ToolMessage: new (fields: Record<string, unknown>) => unknown } {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    return require('@langchain/core/messages');
  } catch (err) {
    const missing = new Error(
      'execlaveMiddleware needs @langchain/core (installed with langchain 1.x): npm install langchain @langchain/core',
    );
    (missing as Error & { cause?: unknown }).cause = err;
    throw missing;
  }
}
