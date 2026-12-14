/**
 * G-W5-2: every framework integration that takes a sessionId must also send it
 * with its policy checks, so data-flow rules (sink after source in the same
 * session) are scoped to it. The key is sent only when set: older servers
 * have a strict schema and reject an empty or unknown field.
 */
import { instrumentCrew } from '../integrations/crewai';
import { ExeclaveCallbackHandler } from '../integrations/langchain';
import { ExeclaveTracingProcessor } from '../integrations/openai-agents';
import { instrumentOpenAI } from '../integrations/openai-chat';

function makeExe() {
  const trace = {
    setInput: jest.fn().mockReturnThis(),
    setOutput: jest.fn().mockReturnThis(),
    setModel: jest.fn().mockReturnThis(),
    setTokens: jest.fn().mockReturnThis(),
    addMetadata: jest.fn().mockReturnThis(),
    finish: jest.fn(),
  };
  return {
    enforcePolicy: jest.fn(),
    startTrace: jest.fn((opts: any) => ({ ...trace, traceId: opts?.traceId ?? `tr_${Math.random()}` })),
  } as any;
}

function newExe() {
  const exe = makeExe();
  exe.enforcePolicy.mockResolvedValue({ allowed: true });
  return exe;
}

class FunctionSpanData {
  constructor(public input: unknown) {}
}

function chatClient(response: any) {
  return { chat: { completions: { create: jest.fn(async (_p: any) => response) } } };
}

const plainReply = { choices: [{ message: { content: 'ok' } }], model: 'm' };
const toolReply = {
  choices: [
    {
      message: {
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'send_email', arguments: '{"to":"a@b.c"}' } }],
      },
    },
  ],
  model: 'm',
};

describe('integrations pass sessionId to the policy check', () => {
  describe('crewai', () => {
    it('sends sessionId when set', async () => {
      const exe = newExe();
      const crew: any = {};
      instrumentCrew(crew, exe, { agentId: 'bot', sessionId: 'sess-1' });
      await crew.stepCallback({ tool: 'search', toolInput: { q: 'x' } });
      expect(exe.enforcePolicy).toHaveBeenCalledTimes(1);
      expect(exe.enforcePolicy.mock.calls[0][0].sessionId).toBe('sess-1');
    });

    it('omits the key without a session', async () => {
      const exe = newExe();
      const crew: any = {};
      instrumentCrew(crew, exe, { agentId: 'bot' });
      await crew.stepCallback({ tool: 'search', toolInput: { q: 'x' } });
      expect(exe.enforcePolicy).toHaveBeenCalledTimes(1);
      expect('sessionId' in exe.enforcePolicy.mock.calls[0][0]).toBe(false);
    });
  });

  describe('langchain', () => {
    it('sends sessionId when set', async () => {
      const exe = newExe();
      const h = new ExeclaveCallbackHandler(exe, { agentId: 'bot', sessionId: 'sess-2' });
      await h.handleChainStart({ name: 'root' }, { input: 'hello' }, 'r1');
      expect(exe.enforcePolicy).toHaveBeenCalledTimes(1);
      expect(exe.enforcePolicy.mock.calls[0][0].sessionId).toBe('sess-2');
    });

    it('omits the key without a session', async () => {
      const exe = newExe();
      const h = new ExeclaveCallbackHandler(exe, { agentId: 'bot' });
      await h.handleChainStart({ name: 'root' }, { input: 'hello' }, 'r1');
      expect(exe.enforcePolicy).toHaveBeenCalledTimes(1);
      expect('sessionId' in exe.enforcePolicy.mock.calls[0][0]).toBe(false);
    });
  });

  describe('openai-agents', () => {
    it('sends sessionId on the tool check and the input check when set', async () => {
      const exe = newExe();
      const p = new ExeclaveTracingProcessor(exe, { agentId: 'bot', enforce: true, sessionId: 'sess-3' });
      await p.onSpanStart({ spanId: 's1', spanData: new FunctionSpanData({ q: 'x' }) });
      class AgentSpanData {
        constructor(public input: unknown) {}
      }
      await p.onSpanStart({ spanId: 's2', spanData: new AgentSpanData('hello') });
      expect(exe.enforcePolicy).toHaveBeenCalledTimes(2);
      for (const call of exe.enforcePolicy.mock.calls) expect(call[0].sessionId).toBe('sess-3');
    });

    it('omits the key without a session', async () => {
      const exe = newExe();
      const p = new ExeclaveTracingProcessor(exe, { agentId: 'bot', enforce: true });
      await p.onSpanStart({ spanId: 's1', spanData: new FunctionSpanData({ q: 'x' }) });
      expect(exe.enforcePolicy).toHaveBeenCalledTimes(1);
      expect('sessionId' in exe.enforcePolicy.mock.calls[0][0]).toBe(false);
    });
  });

  describe('openai-chat', () => {
    it('sends sessionId on the request check and the tool-call check when set', async () => {
      const exe = newExe();
      const client = chatClient(toolReply);
      instrumentOpenAI(client, exe, { agentId: 'bot', sessionId: 'sess-4' });
      await client.chat.completions.create({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
      expect(exe.enforcePolicy).toHaveBeenCalledTimes(2);
      expect(exe.enforcePolicy.mock.calls[1][0].tools).toEqual(['send_email']);
      for (const call of exe.enforcePolicy.mock.calls) expect(call[0].sessionId).toBe('sess-4');
    });

    it('omits the key on both checks without a session', async () => {
      const exe = newExe();
      const client = chatClient(toolReply);
      instrumentOpenAI(client, exe, { agentId: 'bot' });
      await client.chat.completions.create({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
      expect(exe.enforcePolicy).toHaveBeenCalledTimes(2);
      for (const call of exe.enforcePolicy.mock.calls) expect('sessionId' in call[0]).toBe(false);
    });

    it('omits an empty sessionId', async () => {
      const exe = newExe();
      const client = chatClient(plainReply);
      instrumentOpenAI(client, exe, { agentId: 'bot', sessionId: '' });
      await client.chat.completions.create({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
      expect(exe.enforcePolicy).toHaveBeenCalledTimes(1);
      expect('sessionId' in exe.enforcePolicy.mock.calls[0][0]).toBe(false);
    });
  });
});
