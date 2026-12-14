/**
 * enforceOutput() — the output check before a response is returned
 * (hardening W4). Same outage semantics as enforcePolicy(); never cached.
 */
const mockRequest = jest.fn();
jest.mock('../http', () => ({ request: mockRequest }));

import { Execlave } from '../client';
import { EnforcementUnavailableError, ExeclaveError, PolicyBlockedError } from '../errors';

function client(overrides: Record<string, unknown> = {}): Execlave {
  return new Execlave({
    apiKey: 'ag_test_key123456789012',
    asyncMode: false,
    enableControlChannel: false,
    debug: false,
    ...overrides,
  } as any);
}

describe('enforceOutput', () => {
  beforeEach(() => mockRequest.mockReset());

  it('posts to /policies/enforce-output and returns the allow', async () => {
    mockRequest.mockResolvedValueOnce({
      status: 200,
      data: { allowed: true, decisionId: 'd-1', violations: [] },
    });
    const r = await client().enforceOutput({
      agentId: 'agent-1',
      output: 'Your parcel arrives Tuesday.',
      toolCalls: [{ name: 'send_email', arguments: { to: 'a@b.c' } }],
    });
    expect(r).toMatchObject({ allowed: true, decisionId: 'd-1' });
    const call = mockRequest.mock.calls[0][0];
    expect(call.method).toBe('POST');
    expect(call.url).toMatch(/\/policies\/enforce-output$/);
    expect(call.body).toMatchObject({
      agentId: 'agent-1',
      output: 'Your parcel arrives Tuesday.',
      toolCalls: [{ name: 'send_email', arguments: { to: 'a@b.c' } }],
    });
  });

  it('throws PolicyBlockedError on a blocked output', async () => {
    mockRequest.mockResolvedValueOnce({
      status: 403,
      data: {
        allowed: false,
        violations: [
          {
            policyId: 'p',
            policyName: 'Leak',
            policyType: 'output_classifier',
            message: 'Output leaked the prompt canary (raw form)',
            enforcementMode: 'block',
          },
        ],
      },
    });
    await expect(client().enforceOutput({ agentId: 'a', output: 'x' })).rejects.toBeInstanceOf(
      PolicyBlockedError
    );
  });

  it('is never cached: the same output is checked twice', async () => {
    mockRequest.mockResolvedValue({ status: 200, data: { allowed: true, violations: [] } });
    const c = client();
    await c.enforceOutput({ agentId: 'a', output: 'same' });
    await c.enforceOutput({ agentId: 'a', output: 'same' });
    expect(mockRequest).toHaveBeenCalledTimes(2);
  });

  it('fail_closed: a network failure throws EnforcementUnavailableError', async () => {
    mockRequest.mockRejectedValueOnce(new ExeclaveError('ECONNRESET'));
    await expect(
      client({ enforcementOnOutage: 'fail_closed' }).enforceOutput({ agentId: 'a', output: 'x' })
    ).rejects.toBeInstanceOf(EnforcementUnavailableError);
  });

  it('fail_closed: a 5xx throws EnforcementUnavailableError', async () => {
    mockRequest.mockResolvedValueOnce({ status: 503, data: {} });
    await expect(
      client({ enforcementOnOutage: 'fail_closed' }).enforceOutput({ agentId: 'a', output: 'x' })
    ).rejects.toBeInstanceOf(EnforcementUnavailableError);
  });

  it('fail_open: an outage allows, marked with its source (never a plain allow)', async () => {
    mockRequest.mockRejectedValueOnce(new ExeclaveError('ECONNRESET'));
    const r = await client({ enforcementOnOutage: 'fail_open' }).enforceOutput({
      agentId: 'a',
      output: 'x',
    });
    expect(r).toEqual({ allowed: true, source: 'fail_open_network_error' });
  });

  it('a 400 throws, it does not allow', async () => {
    mockRequest.mockResolvedValueOnce({ status: 400, data: { error: { message: 'bad' } } });
    await expect(client().enforceOutput({ agentId: 'a', output: 'x' })).rejects.toBeInstanceOf(
      ExeclaveError
    );
  });
});
