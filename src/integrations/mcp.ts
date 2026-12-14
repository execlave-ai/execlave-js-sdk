/**
 * Model Context Protocol (MCP) client auto-instrumentation.
 *
 * Wrap an `@modelcontextprotocol/sdk` `Client` so every `callTool` is
 * policy-enforced (tool allowlist) and recorded as a `tool` span.
 *
 * ```ts
 * import { Client } from '@modelcontextprotocol/sdk/client/index.js';
 * import { Execlave } from '@execlave/sdk';
 * import { instrumentMcpClient } from '@execlave/sdk/integrations/mcp';
 *
 * const exe = new Execlave({ apiKey: '...' });
 * const mcp = new Client({ name: 'app', version: '1.0' });
 * instrumentMcpClient(mcp, exe, { agentId: 'my-bot' });
 *
 * const result = await mcp.callTool({ name: 'search', arguments: { q: 'x' } });
 * ```
 *
 * Each call is checked with the tool's descriptor (`toolDescriptors`), so
 * `tool_integrity` policies catch a tool whose description or schema changed
 * since the approved baseline (a poisoned or rug-pulled tool). Descriptors
 * come from the client's own `listTools` results; if the app never listed
 * the tools, the first checked call lists them once. After the tool runs,
 * its output is scanned (`tool_output_scan`) before it is returned; a blocked
 * output throws like a blocked call. Pass `scanToolOutputs: false` to skip
 * the scan.
 *
 * Idempotent. No compile-time dependency on the MCP SDK — the call
 * surface is duck-typed.
 */

import type { Execlave } from '../client';
import type { ToolDescriptorInput } from '../types';
import { serverIdentityOf, type McpServerEndpoint } from '../serverIdentity';
import { isEnforcementError } from '../errors';
import { SPAN_KIND_TOOL, getSpanTree } from '../instrumentation/spans';
import {
  truncateForClassifier,
  sealMetadataEntry,
  enforcePolicyBound,
  stopIfCheckFailed,
  toolCallOf,
} from './_actionBinding';

const MARKER = '_execlaveInstrumented';

export interface InstrumentMcpClientOptions {
  /** Agent id registered with Execlave. Required for enforcement. */
  agentId: string;
  /** Run `enforcePolicy` on tool calls. Default true. */
  enforce?: boolean;
  sessionId?: string;
  userId?: string;
  /**
   * The MCP server's name in tool descriptors (the `server` your tool
   * baseline uses). Default: the name the server reports
   * (`client.getServerVersion().name`), else `'mcp'`.
   */
  serverName?: string;
  /**
   * The endpoint this client connects to: the server URL, or
   * `{ command, args }` for stdio. When set, every tool descriptor carries
   * the server's identity (SHA-256 of the endpoint; the endpoint itself is
   * never sent), so a `tool_integrity` baseline pinned with it refuses a
   * server that only claims the pinned name. Without it, the server name is
   * whatever the server reports about itself.
   */
  serverEndpoint?: McpServerEndpoint;
  /** Scan each tool's output (`tool_output_scan`) before returning it. Default true. */
  scanToolOutputs?: boolean;
}

/**
 * Wrap `client.callTool` to enforce policies and record a tool span.
 * Returns the same client for fluent chaining.
 */
export function instrumentMcpClient<T>(
  client: T,
  exe: Execlave,
  opts: InstrumentMcpClientOptions,
): T {
  if (client === null || client === undefined) {
    throw new Error('instrumentMcpClient: client must not be null/undefined');
  }
  if (!exe) throw new Error('instrumentMcpClient: exe must not be null/undefined');
  if (!opts?.agentId) throw new Error('instrumentMcpClient: agentId is required');

  const c = client as any;
  if (c[MARKER]) return client;

  const original = c.callTool;
  if (typeof original !== 'function') {
    throw new TypeError('instrumentMcpClient: client.callTool is missing or not a function');
  }
  // Computed once, up front: a malformed endpoint is a configuration error
  // the integrator must see, not a silently missing identity.
  const serverIdentity =
    opts.serverEndpoint !== undefined ? serverIdentityOf(opts.serverEndpoint) : undefined;
  const enforce = opts.enforce !== false;
  const scanOutputs = enforce && opts.scanToolOutputs !== false;
  const tree = getSpanTree(exe);
  const boundOriginal = original.bind(c);

  // Tool descriptors by name, from the client's own listTools results.
  const descriptors = new Map<string, ToolDescriptorInput>();
  let listed = false;
  const serverName = (): string => {
    if (opts.serverName) return opts.serverName;
    try {
      const name = c.getServerVersion?.()?.name;
      if (typeof name === 'string' && name) return name;
    } catch {
      /* not connected yet */
    }
    return 'mcp';
  };
  const remember = (result: any): void => {
    for (const t of Array.isArray(result?.tools) ? result.tools : []) {
      if (!t || typeof t.name !== 'string') continue;
      descriptors.set(t.name, {
        ...exe.toolDescriptor({ server: serverName(), tool: t.name, descriptor: t, description: t.description }),
        ...(serverIdentity ? { serverIdentity } : {}),
      });
    }
  };
  const originalListTools = typeof c.listTools === 'function' ? c.listTools.bind(c) : null;
  if (originalListTools) {
    c.listTools = async (...listArgs: any[]) => {
      const result = await originalListTools(...listArgs);
      listed = true;
      try {
        remember(result);
      } catch {
        /* descriptors are best effort; the call is still checked */
      }
      return result;
    };
  }
  const descriptorFor = async (name: string): Promise<ToolDescriptorInput | undefined> => {
    if (!descriptors.has(name) && !listed && originalListTools) {
      listed = true;
      try {
        let cursor: string | undefined;
        for (let page = 0; page < 20; page += 1) {
          const result = await originalListTools(cursor ? { cursor } : undefined);
          remember(result);
          cursor = typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined;
          if (!cursor) break;
        }
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn('[execlave] MCP listTools failed; checking without a tool descriptor:', err);
      }
    }
    return descriptors.get(name);
  };

  const wrapped = async (request: any, ...rest: any[]): Promise<any> => {
    // Both `(name, args)` and `({ name, arguments })` shapes are
    // supported by various MCP SDK versions.
    const { name, args } = normaliseCallToolArgs(request, rest);

    if (enforce && name) {
      try {
        // `input` is a bounded view (truncateForClassifier) for policy/
        // classifier read, not a governance-complete record. The
        // certificate's action-binding digest covers the WHOLE sealed action
        // context, so the untruncated arguments are sealed into metadata via
        // the shared _actionBinding helper (see its module doc for why this
        // is centralized) too: a change past input's truncation point must
        // still invalidate the certificate, not silently escape it.
        await enforcePolicyBound(exe, {
          agentId: opts.agentId,
          input: truncateForClassifier(args) ?? `tool:${name}`,
          tools: [name],
          toolCalls: [toolCallOf(name, args)],
          metadata: sealMetadataEntry('toolArguments', args),
          ...(opts.userId ? { userId: opts.userId } : {}),
          ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
          ...(await descriptorFor(name).then((d) => (d ? { toolDescriptors: [d] } : {}))),
        });
      } catch (err) {
        if (isEnforcementError(err)) throw err;
        stopIfCheckFailed(exe, err, `the MCP tool call ${name}`);
        // eslint-disable-next-line no-console
        console.warn('[execlave] MCP enforcePolicy failed (non-fatal):', err);
      }
    }

    const span = tree.start({
      kind: SPAN_KIND_TOOL,
      name: String(name ?? 'mcp.tool'),
      agentId: opts.agentId,
      sessionId: opts.sessionId,
      userId: opts.userId,
      metadata: { mcpTool: true },
    });
    if (args !== undefined && args !== null) {
      try {
        span.setInput(args);
      } catch {
        /* noop */
      }
    }
    let result: any;
    try {
      result = await boundOriginal(request, ...rest);
    } catch (err: any) {
      span.finish('error', err?.message ?? String(err), err?.name ?? 'Error');
      throw err;
    }
    try {
      const text = extractContent(result?.content);
      if (text !== null) span.setOutput(text);
    } catch {
      /* noop */
    }
    if (scanOutputs && name) {
      try {
        await exe.enforceToolOutput({
          agentId: opts.agentId,
          toolName: name,
          input: args,
          output: contentText(result?.content) ?? result,
          ...(opts.userId ? { userId: opts.userId } : {}),
        });
      } catch (err: any) {
        const stop = isEnforcementError(err)
          ? err
          : (() => {
              try {
                stopIfCheckFailed(exe, err, `the output of MCP tool ${name}`);
                return null;
              } catch (refusal) {
                return refusal;
              }
            })();
        if (stop) {
          span.finish('error', (stop as Error).message, (stop as Error).name);
          throw stop;
        }
        // eslint-disable-next-line no-console
        console.warn('[execlave] MCP tool output scan failed (non-fatal):', err);
      }
    }
    span.finish(result?.isError ? 'error' : 'success');
    return result;
  };

  try {
    c.callTool = wrapped;
    c[MARKER] = true;
  } catch {
    /* frozen object */
  }
  return client;
}

// ----------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------
function normaliseCallToolArgs(
  request: any,
  rest: any[],
): { name: string | null; args: unknown } {
  if (typeof request === 'string') {
    return { name: request, args: rest[0] };
  }
  if (request && typeof request === 'object') {
    const name =
      typeof request.name === 'string'
        ? request.name
        : typeof request?.params?.name === 'string'
          ? request.params.name
          : null;
    const args =
      request.arguments !== undefined
        ? request.arguments
        : request?.params?.arguments;
    return { name, args };
  }
  return { name: null, args: undefined };
}

/** The full text of an MCP result's content (for the output scan; not truncated). */
function contentText(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const item of content) {
    const text = (item as any)?.text;
    if (typeof text === 'string') parts.push(text);
  }
  return parts.length ? parts.join('\n') : null;
}

function extractContent(content: unknown): string | null {
  if (!Array.isArray(content)) return truncateForClassifier(content);
  const parts: string[] = [];
  for (const item of content) {
    const text = (item as any)?.text;
    if (typeof text === 'string') parts.push(text);
    else {
      const s = truncateForClassifier(item);
      if (s) parts.push(s);
    }
  }
  return parts.length ? parts.join('\n').slice(0, 4000) : null;
}
