/**
 * Every adapter that checks a call must send the end user it was given, so
 * the violations and approval requests the call raises name that user (and an
 * end-user erasure reaches them). Mirror of the Python SDK's user_id contract
 * test.
 */
import { instrumentCrew } from '../integrations/crewai';
import { ExeclaveCallbackHandler } from '../integrations/langchain';
import { execlaveMiddleware } from '../integrations/langchain-middleware';
import { instrumentMcpClient } from '../integrations/mcp';
import {
  ExeclaveTracingProcessor,
  execlaveInputGuardrail,
  execlaveToolGuardrail,
  execlaveToolOutputGuardrail,
} from '../integrations/openai-agents';
import { instrumentOpenAI } from '../integrations/openai-chat';

const USER = 'end-user-1';

function makeExe() {
  const trace = {
    setInput: jest.fn().mockReturnThis(),
    setOutput: jest.fn().mockReturnThis(),
    setModel: jest.fn().mockReturnThis(),
    setTokens: jest.fn().mockReturnThis(),
    addMetadata: jest.fn().mockReturnThis(),
    finish: jest.fn(),
  };
  const exe: any = {
    enforcePolicy: jest.fn().mockResolvedValue({ allowed: true }),
    startTrace: jest.fn((opts: any) => ({ ...trace, traceId: opts?.traceId ?? `tr_${Math.random()}` })),
  };
  exe.enforceToolOutput = jest.fn(async (opts: any) => exe.enforcePolicy({ ...opts, input: 'tool_output' }));
  return exe;
}

class FunctionSpanData {
  type = 'function';
  constructor(public name: string, public input: unknown, public output?: unknown) {}
}

const ADAPTERS: Record<string, (exe: any) => Promise<void>> = {
  mcp: async (exe) => {
    const client = instrumentMcpClient(
      { callTool: async (..._a: any[]) => ({ content: [{ type: 'text', text: 'ok' }] }) } as any,
      exe,
      { agentId: 'bot', userId: USER },
    );
    await client.callTool({ name: 'search', arguments: { q: 'x' } });
  },
  openai_chat: async (exe) => {
    const client = instrumentOpenAI(
      { chat: { completions: { create: async (..._a: any[]) => ({ choices: [] }) } } } as any,
      exe,
      { agentId: 'bot', userId: USER },
    );
    await client.chat.completions.create({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
  },
  langchain_callbacks: async (exe) => {
    const handler = new ExeclaveCallbackHandler(exe, { agentId: 'bot', userId: USER });
    await handler.handleChainStart({ name: 'root' } as any, { input: 'hello' }, 'r1');
    await handler.handleToolStart({ name: 'search' }, 'query', 't1', 'r1');
    await handler.handleToolEnd('result', 't1');
  },
  langchain_middleware: async (exe) => {
    const mw = execlaveMiddleware(exe, { agentId: 'bot', userId: USER });
    await mw.wrapToolCall({ toolCall: { name: 'search', args: { q: 'x' }, id: 'c1' } }, async () => 'ok');
  },
  openai_agents_guardrails: async (exe) => {
    const opts = { agentId: 'bot', userId: USER };
    const call = { name: 'search', arguments: '{"q":"x"}' };
    await execlaveToolGuardrail(exe, opts).run({ toolCall: call } as any);
    await execlaveToolOutputGuardrail(exe, opts).run({ toolCall: call, output: 'r' } as any);
    await execlaveInputGuardrail(exe, opts).execute({ input: 'hello' } as any);
  },
  crewai: async (exe) => {
    const crew: any = {};
    instrumentCrew(crew, exe, { agentId: 'bot', userId: USER });
    await crew.stepCallback({ tool: 'search', toolInput: { q: 'x' }, result: 'r' });
  },
  openai_agents_processor: async (exe) => {
    const processor = new ExeclaveTracingProcessor(exe, { agentId: 'bot', userId: USER, enforce: true });
    const span = { spanId: 's1', spanData: new FunctionSpanData('search', { q: 'x' }) };
    await processor.onSpanStart(span);
    (span.spanData as any).output = 'result';
    await processor.onSpanEnd(span);
  },
};

describe('every adapter sends the end user on its checks', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it.each(Object.keys(ADAPTERS).sort())('%s', async (name) => {
    const exe = makeExe();
    await ADAPTERS[name](exe);
    expect(exe.enforcePolicy).toHaveBeenCalled();
    for (const [opts] of exe.enforcePolicy.mock.calls) {
      expect(opts.userId).toBe(USER);
    }
  });
});
