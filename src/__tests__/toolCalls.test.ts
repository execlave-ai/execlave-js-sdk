/**
 * W5: tool calls with their arguments reach /policies/enforce (argument rules
 * run before the tool) and the verdict-token verify call, and are part of the
 * allow-cache key.
 */
const mockRequest = jest.fn();
jest.mock('../http', () => ({ request: mockRequest }));

import { Execlave } from '../client';
import { enforcePolicyBound, sealMetadataEntry, toolCallOf } from '../integrations/_actionBinding';

function client(overrides: Record<string, unknown> = {}): Execlave {
  return new Execlave({
    apiKey: 'ag_test_key123456789012',
    asyncMode: false,
    enableControlChannel: false,
    debug: false,
    ...overrides,
  } as any);
}

const bodies = () => mockRequest.mock.calls.map((c) => c[0].body);

describe('toolCalls', () => {
  beforeEach(() => mockRequest.mockReset());

  it('sends toolCalls to enforce and to verify', async () => {
    mockRequest
      .mockResolvedValueOnce({ status: 200, data: { allowed: true, verdictToken: 'tok.sig' } })
      .mockResolvedValueOnce({ status: 200, data: { data: { valid: true } } });
    const args = { amount: 120, currency: 'EUR' };
    await enforcePolicyBound(client({ verifyVerdicts: true }), {
      agentId: 'agent-1',
      input: 'pay',
      tools: ['transfer_funds'],
      toolCalls: [toolCallOf('transfer_funds', args)],
      metadata: sealMetadataEntry('toolArguments', args),
    });
    expect(bodies()[0].toolCalls).toEqual([{ name: 'transfer_funds', arguments: args }]);
    expect(bodies()[1].toolCalls).toEqual([{ name: 'transfer_funds', arguments: args }]);
  });

  it('omits toolCalls when none are given (older servers have a strict schema)', async () => {
    mockRequest.mockResolvedValueOnce({ status: 200, data: { allowed: true } });
    await client().enforcePolicy({ agentId: 'agent-1', input: 'hi', tools: ['search'] });
    expect('toolCalls' in bodies()[0]).toBe(false);
  });

  it('never serves a cached allow for different arguments', async () => {
    mockRequest.mockResolvedValue({ status: 200, data: { allowed: true } });
    const exe = client();
    const call = (amount: number) =>
      exe.enforcePolicy({
        agentId: 'agent-1',
        input: 'pay',
        tools: ['transfer_funds'],
        toolCalls: [{ name: 'transfer_funds', arguments: { amount } }],
      });
    await call(120);
    await call(98765);
    expect(mockRequest).toHaveBeenCalledTimes(2);
    await call(120);
    expect(mockRequest).toHaveBeenCalledTimes(2); // same arguments: cache hit
  });
});

describe('toolCallOf', () => {
  it('parses a JSON object string so argument schemas see fields', () => {
    expect(toolCallOf('t', '{"a":1}')).toEqual({ name: 't', arguments: { a: 1 } });
  });
  it('keeps a plain string, and an absent value as null', () => {
    expect(toolCallOf('t', 'just text')).toEqual({ name: 't', arguments: 'just text' });
    expect(toolCallOf('t', undefined)).toEqual({ name: 't', arguments: null });
  });
  it('makes values JSON-safe like the sealed metadata', () => {
    const v = toolCallOf('t', { n: 1n, f: () => 1 }).arguments as Record<string, unknown>;
    expect(() => JSON.stringify(v)).not.toThrow();
  });
});
