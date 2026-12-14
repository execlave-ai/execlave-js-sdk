import { createHash } from 'crypto';

/**
 * The endpoint an MCP client was configured to reach: an HTTP(S) or
 * WebSocket URL for remote transports, or the command line for stdio.
 */
export type McpServerEndpoint = string | URL | { command: string; args?: readonly string[] };

const DEFAULT_PORTS: Record<string, number> = { http: 80, https: 443, ws: 80, wss: 443 };

/**
 * The canonical form hashed into a server identity. The Python SDK builds the
 * same array, so the same endpoint yields the same identity in both SDKs:
 *
 * - URL: `["url", scheme, hostname, port | null, path]`. Scheme and host are
 *   lowercased, a default port is dropped, an empty path is `/`, a trailing
 *   slash is dropped, and user info, query and fragment are left out (they
 *   may carry credentials that rotate).
 * - stdio: `["stdio", command, ...args]`.
 */
export function canonicalServerEndpoint(endpoint: McpServerEndpoint): unknown[] {
  if (typeof endpoint === 'object' && !(endpoint instanceof URL)) {
    if (!endpoint || typeof endpoint.command !== 'string' || endpoint.command.length === 0) {
      throw new TypeError('serverEndpoint: a stdio endpoint needs a non-empty command');
    }
    return ['stdio', endpoint.command, ...(endpoint.args ?? []).map(String)];
  }
  let url: URL;
  try {
    url = endpoint instanceof URL ? endpoint : new URL(endpoint);
  } catch {
    throw new TypeError('serverEndpoint: expected an http(s) or ws(s) URL, or { command, args }');
  }
  const scheme = url.protocol.replace(/:$/, '').toLowerCase();
  if (!(scheme in DEFAULT_PORTS)) {
    throw new TypeError(`serverEndpoint: unsupported URL scheme "${scheme}"`);
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const port = url.port === '' ? null : Number(url.port);
  let path = url.pathname || '/';
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return ['url', scheme, hostname, port === DEFAULT_PORTS[scheme] ? null : port, path];
}

/**
 * The server identity sent with MCP tool descriptors (G-W5-3): SHA-256 (hex)
 * of the canonical endpoint. A server's name is what the server reports about
 * itself, so a malicious server can claim a trusted name and copy its public
 * tool descriptors; the identity is what the agent actually connected to, and
 * a server pinned with one must present the same one. Only the digest leaves
 * the process, never the URL or command line.
 */
export function serverIdentityOf(endpoint: McpServerEndpoint): string {
  return createHash('sha256').update(JSON.stringify(canonicalServerEndpoint(endpoint))).digest('hex');
}
