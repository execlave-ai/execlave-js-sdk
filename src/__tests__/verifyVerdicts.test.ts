/**
 * verifyVerdicts (hardening W1): framework integrations verify each allow's
 * verdict token with the action about to run before running it.
 */
const mockRequest = jest.fn();
jest.mock('../http', () => ({ request: mockRequest }));

import { Execlave } from '../client';
import { EnforcementCheckFailedError, ExeclaveError, VerdictRejectedError } from '../errors';
import { enforcePolicyBound, sealMetadataEntry } from '../integrations/_actionBinding';

function client(overrides: Record<string, unknown> = {}): Execlave {
  return new Execlave({
    apiKey: 'ag_test_key123456789012',
    asyncMode: false,
    enableControlChannel: false,
    debug: false,
    ...overrides,
  } as any);
}

const opts = () => ({
  agentId: 'agent-1',
  input: 'send the invoice',
  tools: ['send_email'],
  metadata: sealMetadataEntry('toolArguments', { to: 'bob@example.com' }),
});

const urls = () => mockRequest.mock.calls.map((c) => String(c[0].url));

describe('verifyVerdicts', () => {
  beforeEach(() => mockRequest.mockReset());

  it('verifies the token with the same action before returning the allow', async () => {
    mockRequest
      .mockResolvedValueOnce({ status: 200, data: { allowed: true, verdictToken: 'tok.sig' } })
      .mockResolvedValueOnce({ status: 200, data: { data: { valid: true, decisionId: 'd' } } });
    const exe = client({ verifyVerdicts: true });
    await expect(enforcePolicyBound(exe, opts())).resolves.toMatchObject({ allowed: true });
    expect(urls()[1]).toMatch(/\/policies\/verdicts\/verify$/);
    const verifyBody = mockRequest.mock.calls[1][0].body;
    expect(verifyBody).toMatchObject({
      token: 'tok.sig',
      agentId: 'agent-1',
      input: 'send the invoice',
      tools: ['send_email'],
      metadata: { toolArguments: { to: 'bob@example.com' } },
    });
  });

  it('throws VerdictRejectedError when the token is refused', async () => {
    mockRequest
      .mockResolvedValueOnce({ status: 200, data: { allowed: true, verdictToken: 'tok.sig' } })
      .mockResolvedValueOnce({ status: 200, data: { data: { valid: false, reason: 'replayed' } } });
    await expect(enforcePolicyBound(client({ verifyVerdicts: true }), opts())).rejects.toBeInstanceOf(
      VerdictRejectedError
    );
  });

  it('never caches an allow (a token is single use)', async () => {
    mockRequest.mockImplementation(async (req: { url: string }) =>
      req.url.endsWith('/verify')
        ? { status: 200, data: { data: { valid: true } } }
        : { status: 200, data: { allowed: true, verdictToken: 'tok.sig' } }
    );
    const exe = client({ verifyVerdicts: true });
    await enforcePolicyBound(exe, opts());
    await enforcePolicyBound(exe, opts());
    expect(urls().filter((u) => u.endsWith('/policies/enforce'))).toHaveLength(2);
  });

  it('a server allow without a token is refused under fail_closed', async () => {
    mockRequest.mockResolvedValueOnce({
      status: 200,
      data: { allowed: true, degraded: ['verdict_token_unavailable'] },
    });
    await expect(
      enforcePolicyBound(client({ verifyVerdicts: true, enforcementOnOutage: 'fail_closed' }), opts())
    ).rejects.toBeInstanceOf(EnforcementCheckFailedError);
  });

  it('a server allow without a token proceeds under fail_open and is reported as a bypass', async () => {
    mockRequest.mockResolvedValueOnce({ status: 200, data: { allowed: true } });
    const onEnforcementBypassed = jest.fn();
    await expect(
      enforcePolicyBound(
        client({ verifyVerdicts: true, enforcementOnOutage: 'fail_open', onEnforcementBypassed }),
        opts()
      )
    ).resolves.toMatchObject({ allowed: true });
    expect(urls()).toHaveLength(1);
    expect(onEnforcementBypassed).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'server_error', source: 'fail_open_verdict_check' })
    );
  });

  it('a verification that cannot run is refused under fail_closed', async () => {
    mockRequest
      .mockResolvedValueOnce({ status: 200, data: { allowed: true, verdictToken: 'tok.sig' } })
      .mockRejectedValueOnce(new ExeclaveError('API request failed (503): unavailable'));
    const err = await enforcePolicyBound(
      client({ verifyVerdicts: true, enforcementOnOutage: 'fail_closed' }),
      opts()
    ).catch((e) => e);
    expect(err).toBeInstanceOf(EnforcementCheckFailedError);
    expect(err.statusCode).toBe(503);
  });

  it('a verification that cannot run under fail_open is reported as a bypass, not silent', async () => {
    mockRequest
      .mockResolvedValueOnce({ status: 200, data: { allowed: true, verdictToken: 'tok.sig' } })
      .mockRejectedValueOnce(new ExeclaveError('Network error: ECONNRESET'));
    const onEnforcementBypassed = jest.fn();
    await expect(
      enforcePolicyBound(
        client({ verifyVerdicts: true, enforcementOnOutage: 'fail_open', onEnforcementBypassed }),
        opts()
      )
    ).resolves.toMatchObject({ allowed: true });
    expect(onEnforcementBypassed).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'network_error', source: 'fail_open_verdict_check' })
    );
  });

  it('a fail_open outage allow (already reported as a bypass) is not verified', async () => {
    mockRequest.mockRejectedValueOnce(new ExeclaveError('ECONNRESET'));
    await expect(
      enforcePolicyBound(client({ verifyVerdicts: true, enforcementOnOutage: 'fail_open' }), opts())
    ).resolves.toMatchObject({ allowed: true, source: 'fail_open_network_error' });
    expect(urls()).toHaveLength(1);
  });

  it('off by default: no verification, allows cached as before', async () => {
    mockRequest.mockResolvedValue({ status: 200, data: { allowed: true, verdictToken: 'tok.sig' } });
    const exe = client();
    await enforcePolicyBound(exe, opts());
    await enforcePolicyBound(exe, opts());
    expect(urls()).toHaveLength(1);
  });
});
