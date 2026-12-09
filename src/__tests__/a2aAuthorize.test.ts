/**
 * authorizeAgentCall forwards the caller's identity credential and the
 * message to scan. With FF_A2A_AUTH on, the server refuses (401) a call
 * without the credential, and the SDK had no way to send one.
 */
const mockRequest = jest.fn();
jest.mock('../http', () => ({ request: mockRequest }));

import { Execlave } from '../client';

function client(): Execlave {
  return new Execlave({ apiKey: 'exe_test_key_0123456789', asyncMode: false, enableControlChannel: false } as any);
}

const authorizeBody = () =>
  mockRequest.mock.calls.find(([o]) => String(o?.url).includes('/agents/authorize'))?.[0].body;

describe('authorizeAgentCall', () => {
  beforeEach(() => {
    mockRequest.mockReset();
    mockRequest.mockResolvedValue({ status: 200, data: { authorized: true } });
  });

  it('sends only the required fields by default', async () => {
    await client().authorizeAgentCall({ callerAgentId: 'a', calleeAgentId: 'b', action: 'summarize' });
    expect(authorizeBody()).toEqual({ callerAgentId: 'a', calleeAgentId: 'b', action: 'summarize' });
  });

  it('forwards callerCredential, message and payload', async () => {
    await client().authorizeAgentCall({
      callerAgentId: 'a',
      calleeAgentId: 'b',
      action: 'summarize',
      callerCredential: 'exe_agt_test',
      message: 'Summarise ticket 42',
      payload: { ticket: 42 },
    });
    expect(authorizeBody()).toEqual({
      callerAgentId: 'a',
      calleeAgentId: 'b',
      action: 'summarize',
      callerCredential: 'exe_agt_test',
      message: 'Summarise ticket 42',
      payload: { ticket: 42 },
    });
  });
});
