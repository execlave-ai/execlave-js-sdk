/**
 * The heartbeat reports when the server last returned a policy decision for
 * each agent (lastPolicyCheckAt). It was always null.
 */
const mockRequest = jest.fn();
jest.mock('../http', () => ({ request: mockRequest }));

import { Execlave } from '../client';

function client(): Execlave {
  const exe = new Execlave({ apiKey: 'exe_test_key_0123456789', asyncMode: false, enableControlChannel: false } as any);
  (exe as any)._agents.set('bot', { id: '00000000-0000-0000-0000-000000000001' });
  return exe;
}

const heartbeatBody = () => mockRequest.mock.calls.find(([o]) => String(o?.url).includes('/heartbeat'))?.[0].body;

describe('heartbeat lastPolicyCheckAt', () => {
  beforeEach(() => mockRequest.mockReset());

  it('is null before any check', async () => {
    mockRequest.mockResolvedValue({ status: 200, data: {} });
    const exe = client();
    await (exe as any)._sendHeartbeats();
    expect(heartbeatBody()).toEqual({ lastPolicyCheckAt: null });
  });

  it('reports the last server decision', async () => {
    mockRequest.mockResolvedValue({ status: 200, data: { allowed: true } });
    const exe = client();
    await exe.enforcePolicy({ agentId: 'bot', input: 'hi' });
    await (exe as any)._sendHeartbeats();
    const sent = heartbeatBody().lastPolicyCheckAt;
    expect(typeof sent).toBe('string');
    expect(Number.isNaN(Date.parse(sent))).toBe(false);
  });

  it('does not count a fail_open outage as a decision', async () => {
    mockRequest.mockRejectedValueOnce(new Error('down')).mockResolvedValue({ status: 200, data: {} });
    const exe = client();
    await exe.enforcePolicy({ agentId: 'bot', input: 'hi' });
    await (exe as any)._sendHeartbeats();
    expect(heartbeatBody()).toEqual({ lastPolicyCheckAt: null });
  });
});
