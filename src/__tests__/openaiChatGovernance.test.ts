/**
 * instrumentOpenAI sends the conversation context with each request check
 * (earlier turns as conversationHistory, the current turn's tool results as
 * toolOutputs) and checks each tool call in the response before the app
 * receives it.
 */
import { PolicyBlockedError } from '../errors';
import { conversationHistory, toolOutputsFromMessages } from '../integrations/_conversation';
import { instrumentOpenAI } from '../integrations/openai-chat';

const BLOCK = [{ policyId: 'p', policyName: 'P', policyType: 't', message: 'no', enforcementMode: 'block' }];

function makeExe(block?: (o: any) => boolean) {
  const trace = {
    setInput: jest.fn().mockReturnThis(),
    setOutput: jest.fn().mockReturnThis(),
    setModel: jest.fn().mockReturnThis(),
    setTokens: jest.fn().mockReturnThis(),
    addMetadata: jest.fn().mockReturnThis(),
    finish: jest.fn(),
  };
  return {
    enforcePolicy: jest.fn(async (o: any) => {
      if (block?.(o)) throw new PolicyBlockedError(BLOCK);
      return { allowed: true };
    }),
    startTrace: jest.fn((o: any) => ({ ...trace, traceId: o?.traceId ?? `tr_${Math.random()}` })),
  } as any;
}

const MESSAGES = [
  { role: 'system', content: 'You are a support agent.' },
  { role: 'user', content: 'Hi' },
  { role: 'assistant', content: 'Hello, how can I help?' },
  { role: 'user', content: [{ type: 'text', text: 'Refund order A-1001' }] },
  { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'issue_refund', arguments: '{"order_id":"A-1001"}' } }] },
  { role: 'tool', tool_call_id: 'c1', content: 'Refunded order A-1001' },
];

function client(response: any): any {
  return { chat: { completions: { create: jest.fn(async (..._a: any[]) => response) } } };
}

describe('conversation helpers', () => {
  it('builds history from the turns before the last user message', () => {
    expect(conversationHistory(MESSAGES)).toEqual([
      { role: 'system', content: 'You are a support agent.' },
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello, how can I help?' },
    ]);
  });

  it('keeps the most recent 50 turns, each at most 10,000 characters', () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ role: 'user', content: `${i}`.padEnd(12_000, 'x') }));
    const history = conversationHistory([...many, { role: 'user', content: 'now' }])!;
    expect(history).toHaveLength(50);
    expect(history[0].content.startsWith('10')).toBe(true);
    expect(history[0].content).toHaveLength(10_000);
  });

  it("names the current turn's tool results after their calls", () => {
    expect(toolOutputsFromMessages(MESSAGES)).toEqual([
      { name: 'issue_refund', input: { order_id: 'A-1001' }, output: 'Refunded order A-1001' },
    ]);
  });

  it('understands LangChain messages', () => {
    const lc = (type: string, content: string, extra: any = {}) => ({ _getType: () => type, content, ...extra });
    const msgs = [lc('human', 'earlier'), lc('ai', 'reply'), lc('human', 'now')];
    expect(conversationHistory(msgs)).toEqual([
      { role: 'user', content: 'earlier' },
      { role: 'assistant', content: 'reply' },
    ]);
  });
});

describe('instrumentOpenAI governance', () => {
  it('sends conversationHistory and toolOutputs with the request check', async () => {
    const exe = makeExe();
    const c = instrumentOpenAI(client({ choices: [{ message: { content: 'Done' } }] }), exe, { agentId: 'bot', userId: 'u1' });
    await c.chat.completions.create({ model: 'm', messages: MESSAGES });
    const check = exe.enforcePolicy.mock.calls[0][0];
    expect(check.input).toBe('Refund order A-1001');
    expect(check.conversationHistory).toHaveLength(3);
    expect(check.toolOutputs[0].name).toBe('issue_refund');
    expect(check.userId).toBe('u1');
  });

  it('checks a tool call in the response and throws when it is blocked', async () => {
    const exe = makeExe((o) => o.tools?.includes('wire_funds'));
    const response = {
      choices: [{ message: { content: null, tool_calls: [{ id: 'c9', type: 'function', function: { name: 'wire_funds', arguments: '{"amount":5000}' } }] } }],
    };
    const c = instrumentOpenAI(client(response), exe, { agentId: 'bot' });
    await expect(c.chat.completions.create({ model: 'm', messages: [{ role: 'user', content: 'pay' }] })).rejects.toBeInstanceOf(PolicyBlockedError);
    const toolCheck = exe.enforcePolicy.mock.calls.find(([o]: any[]) => o.tools)[0];
    expect(toolCheck.metadata).toEqual({ toolArguments: { amount: 5000 } });
  });

  it('checkToolCalls false returns the response unchecked', async () => {
    const exe = makeExe((o) => !!o.tools);
    const response = { choices: [{ message: { tool_calls: [{ id: 'c9', type: 'function', function: { name: 'wire_funds', arguments: '{}' } }] } }] };
    const c = instrumentOpenAI(client(response), exe, { agentId: 'bot', checkToolCalls: false });
    await expect(c.chat.completions.create({ model: 'm', messages: [{ role: 'user', content: 'pay' }] })).resolves.toBe(response);
  });
});

describe('conversation context in other checks', () => {
  const lc = (type: string, content: string) => ({ _getType: () => type, content });

  it('LangChain chat model check: latest user message as input, earlier turns as history', async () => {
    const { ExeclaveCallbackHandler } = await import('../integrations/langchain');
    const exe = makeExe();
    const handler = new ExeclaveCallbackHandler(exe, { agentId: 'bot' });
    await handler.handleChatModelStart({ name: 'chat' }, [[lc('human', 'earlier'), lc('ai', 'reply'), lc('human', 'now')]], 'r1');
    const check = exe.enforcePolicy.mock.calls[0][0];
    expect(check.input).toBe('now');
    expect(check.conversationHistory).toEqual([
      { role: 'user', content: 'earlier' },
      { role: 'assistant', content: 'reply' },
    ]);
  });

  it('input guardrail over a message list: latest user message as input, earlier turns as history', async () => {
    const { execlaveInputGuardrail } = await import('../integrations/openai-agents');
    const exe = makeExe();
    const items = [
      { role: 'user', content: 'earlier' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'reply' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'now' }] },
    ];
    await execlaveInputGuardrail(exe, { agentId: 'bot' }).execute({ input: items } as any);
    const check = exe.enforcePolicy.mock.calls[0][0];
    expect(check.input).toBe('now');
    expect(check.conversationHistory).toEqual([
      { role: 'user', content: 'earlier' },
      { role: 'assistant', content: 'reply' },
    ]);
  });
});
