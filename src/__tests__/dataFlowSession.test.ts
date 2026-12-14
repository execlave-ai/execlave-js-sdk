/**
 * G-W5-2: data-flow rules are scoped by session, and a decision that depends
 * on earlier calls must not be served from the allow cache (keyed by the
 * call's content only): send_email allowed, read_customer, then send_email
 * again must reach the server.
 */
const mockRequest = jest.fn();
jest.mock('../http', () => ({ request: mockRequest }));

import { Execlave } from '../client';
import { instrumentMcpClient } from '../integrations/mcp';

function client(): Execlave {
  return new Execlave({
    apiKey: 'ag_test_key123456789012',
    asyncMode: false,
    enableControlChannel: false,
    debug: false,
  } as any);
}

const bodies = () => mockRequest.mock.calls.map((c) => c[0].body);

describe('data-flow session and cache', () => {
  beforeEach(() => mockRequest.mockReset());

  it('sends sessionId when given, and omits it otherwise (older servers are strict)', async () => {
    mockRequest.mockResolvedValue({ status: 200, data: { allowed: true } });
    const exe = client();
    await exe.enforcePolicy({ agentId: 'a', input: 'x', tools: ['search'], sessionId: 'sess-1' });
    await exe.enforcePolicy({ agentId: 'a', input: 'y', tools: ['search'] });
    expect(bodies()[0].sessionId).toBe('sess-1');
    expect('sessionId' in bodies()[1]).toBe(false);
  });

  it('does not cache an allow the server marks cacheable: false', async () => {
    mockRequest.mockResolvedValue({ status: 200, data: { allowed: true, cacheable: false } });
    const exe = client();
    const send = () => exe.enforcePolicy({ agentId: 'a', input: 'mail', tools: ['send_email'], sessionId: 's' });
    await send();
    await send();
    expect(mockRequest).toHaveBeenCalledTimes(2);
  });

  it('still caches an ordinary allow', async () => {
    mockRequest.mockResolvedValue({ status: 200, data: { allowed: true } });
    const exe = client();
    const search = () => exe.enforcePolicy({ agentId: 'a', input: 'q', tools: ['search'] });
    await search();
    await search();
    expect(mockRequest).toHaveBeenCalledTimes(1);
  });

  it('keys the cache by session', async () => {
    mockRequest.mockResolvedValue({ status: 200, data: { allowed: true } });
    const exe = client();
    await exe.enforcePolicy({ agentId: 'a', input: 'q', tools: ['search'], sessionId: 's1' });
    await exe.enforcePolicy({ agentId: 'a', input: 'q', tools: ['search'], sessionId: 's2' });
    expect(mockRequest).toHaveBeenCalledTimes(2);
  });

  it('the MCP wrapper sends its sessionId with each tool check', async () => {
    mockRequest.mockResolvedValue({ status: 200, data: { allowed: true } });
    const raw: any = {
      listTools: async () => ({ tools: [] }),
      callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    };
    const mcp = instrumentMcpClient(raw, client(), { agentId: 'a', sessionId: 'sess-9', scanToolOutputs: false });
    await mcp.callTool({ name: 'send_email', arguments: { to: 'x' } });
    const check = bodies().find((b: any) => Array.isArray(b?.tools) && b.tools.includes('send_email'));
    expect(check.sessionId).toBe('sess-9');
  });
});
