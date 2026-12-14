/**
 * Every adapter that checks a call before it runs must honour
 * `enforcementOnOutage: 'fail_closed'` for a check that fails without a
 * decision (an unexpected error inside the check): the call is refused with
 * EnforcementCheckFailedError. With fail_open the error is logged and the call
 * runs. A plan limit under `planLimitBehavior: 'fail_closed'` reaches every
 * adapter as EnforcementPlanLimitError, a halt decision, and stops it.
 *
 * Before 1.11.1 every adapter logged any error that was not a halt decision
 * and let the call run, whatever the client's settings.
 */

import {
  EnforcementCheckFailedError,
  EnforcementPlanLimitError,
  PlanLimitExceededError,
  isEnforcementError,
} from '../errors';
import { recordLlmCall, recordToolCall } from '../instrumentation/events';
import { instrumentCrew } from '../integrations/crewai';
import { ExeclaveCallbackHandler } from '../integrations/langchain';
import { instrumentMcpClient } from '../integrations/mcp';
import { ExeclaveTracingProcessor } from '../integrations/openai-agents';
import { instrumentOpenAI } from '../integrations/openai-chat';

function makeExe(mode: 'fail_open' | 'fail_closed', error: unknown) {
  const trace = {
    setInput: jest.fn().mockReturnThis(),
    setOutput: jest.fn().mockReturnThis(),
    setModel: jest.fn().mockReturnThis(),
    setTokens: jest.fn().mockReturnThis(),
    addMetadata: jest.fn().mockReturnThis(),
    finish: jest.fn(),
  };
  return {
    enforcementOnOutage: mode,
    enforcePolicy: jest.fn().mockRejectedValue(error),
    startTrace: jest.fn((opts: any) => ({ ...trace, traceId: opts?.traceId ?? `tr_${Math.random()}` })),
  } as any;
}

class FunctionSpanData {
  constructor(public input: unknown) {}
}

type Adapter = (exe: any) => Promise<boolean>;

/** Each runs one checked call and resolves to whether the call ran. */
const ADAPTERS: Record<string, Adapter> = {
  mcp: async (exe) => {
    let ran = false;
    const client = instrumentMcpClient(
      { callTool: async (..._args: any[]) => { ran = true; return { content: [] }; } } as any,
      exe,
      { agentId: 'bot' },
    );
    await client.callTool({ name: 'search', arguments: { q: 'x' } });
    return ran;
  },
  openai_chat: async (exe) => {
    let ran = false;
    const client = instrumentOpenAI(
      { chat: { completions: { create: async (..._args: any[]) => { ran = true; return { choices: [] }; } } } } as any,
      exe,
      { agentId: 'bot' },
    );
    await client.chat.completions.create({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
    return ran;
  },
  langchain: async (exe) => {
    const handler = new ExeclaveCallbackHandler(exe, { agentId: 'bot' });
    await handler.handleToolStart({ name: 'search' }, 'query', 'run-1');
    return true; // LangChain runs the tool when the callback returns
  },
  crewai: async (exe) => {
    const crew: any = {};
    instrumentCrew(crew, exe, { agentId: 'bot' });
    await crew.stepCallback({ tool: 'search', toolInput: { q: 'x' } });
    return true;
  },
  openai_agents_processor: async (exe) => {
    const processor = new ExeclaveTracingProcessor(exe, { agentId: 'bot', enforce: true });
    await processor.onSpanStart({ spanId: 's1', spanData: new FunctionSpanData({ q: 'x' }) });
    return true;
  },
  record_llm_call: async (exe) => {
    let ran = false;
    await recordLlmCall(exe, { agentId: 'bot', input: 'hi' }, async () => { ran = true; });
    return ran;
  },
  record_tool_call: async (exe) => {
    let ran = false;
    await recordToolCall(exe, { agentId: 'bot', toolName: 'search', input: 'q' }, async () => { ran = true; });
    return ran;
  },
};

const names = Object.keys(ADAPTERS).sort();

describe('fail_closed in every adapter', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it.each(names)('%s refuses when the check fails without a decision', async (name) => {
    const cause = new Error('unexpected');
    const exe = makeExe('fail_closed', cause);
    const caught = await ADAPTERS[name](exe).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(caught).toBeInstanceOf(EnforcementCheckFailedError);
    expect(isEnforcementError(caught)).toBe(true);
    expect((caught as Error & { cause?: unknown }).cause).toBe(cause);
  });

  it.each(names)('%s lets the call run with fail_open', async (name) => {
    const exe = makeExe('fail_open', new Error('unexpected'));
    await expect(ADAPTERS[name](exe)).resolves.toBe(true);
  });

  it.each(names)('%s stops on a plan limit even with fail_open', async (name) => {
    const exe = makeExe('fail_open', new EnforcementPlanLimitError('enforcements', 100, 100));
    await expect(ADAPTERS[name](exe)).rejects.toBeInstanceOf(PlanLimitExceededError);
  });
});

describe('EnforcementPlanLimitError', () => {
  it('is a PlanLimitExceededError and a halt decision; the plain one is not', () => {
    const err = new EnforcementPlanLimitError('maxTracesPerMonth', 1, 1);
    expect(err).toBeInstanceOf(PlanLimitExceededError);
    expect(isEnforcementError(err)).toBe(true);
    expect(isEnforcementError(new PlanLimitExceededError('maxTracesPerMonth', 1, 1))).toBe(false);
  });
});
