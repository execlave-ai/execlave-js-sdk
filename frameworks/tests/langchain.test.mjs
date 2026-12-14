// execlaveMiddleware against a real LangChain.js install: createAgent's own
// agent loop and tool node, with only the model and the Execlave API stood in.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Execlave, PolicyBlockedError, EnforcementUnavailableError, findEnforcementError } from '@execlave/sdk';
import { execlaveMiddleware, ExeclaveCallbackHandler } from '@execlave/sdk/integrations/langchain';
import { createAgent, tool } from 'langchain';
import { z } from 'zod';

import { clientOptions, startPolicyServer } from './_server.mjs';
import { ScriptedRefundModel } from './_langchain_model.mjs';

function makeAgent(exe, opts = {}, ran = []) {
  const issueRefund = tool(
    async ({ order_id }) => {
      ran.push(order_id);
      return `Refunded order ${order_id}`;
    },
    { name: 'issue_refund', description: 'Refund an order.', schema: z.object({ order_id: z.string() }) },
  );
  return createAgent({
    model: new ScriptedRefundModel({}),
    tools: [issueRefund],
    middleware: [execlaveMiddleware(exe, { agentId: 'support-bot', userId: 'end-user-1', ...opts })],
  });
}

const ask = (agent, config) =>
  agent.invoke({ messages: [{ role: 'user', content: 'Refund order A-1001' }] }, config);
const lastText = (result) => String(result.messages.at(-1).content);

// LangChain rejects with its own MiddlewareError; the refusal is its cause.
async function refusalOf(promise) {
  const err = await promise.then(
    () => assert.fail('the run should have been stopped'),
    (e) => e,
  );
  return findEnforcementError(err);
}

test('no policy: the tool runs and the check carries the call', async () => {
  const server = await startPolicyServer();
  try {
    const exe = new Execlave(clientOptions(server.baseUrl));
    const ran = [];
    const result = await ask(makeAgent(exe, {}, ran));
    assert.deepEqual(ran, ['A-1001']);
    assert.equal(lastText(result), 'The refund tool answered: Refunded order A-1001');
    const [check] = server.enforced();
    assert.deepEqual(check.tools, ['issue_refund']);
    assert.deepEqual(check.metadata, { toolInput: { order_id: 'A-1001' } });
    assert.equal(check.userId, 'end-user-1');
  } finally {
    await server.close();
  }
});

test('block: the tool does not run and the model gets the refusal', async () => {
  const server = await startPolicyServer({ decide: (b) => (b.tools?.includes('issue_refund') ? 'block' : 'allow') });
  try {
    const exe = new Execlave(clientOptions(server.baseUrl));
    const ran = [];
    const result = await ask(makeAgent(exe, {}, ran));
    assert.deepEqual(ran, []);
    const toolMessage = result.messages.find((m) => m._getType?.() === 'tool' || m.type === 'tool');
    assert.equal(toolMessage.status, 'error');
    assert.equal(
      lastText(result),
      'The refund tool answered: Execlave policy blocked this tool call: ' +
        'Tool invocation denied for: issue_refund (policy: Block refunds)',
    );
  } finally {
    await server.close();
  }
});

test('tool output scan: a blocked output never reaches the model', async () => {
  const server = await startPolicyServer({ decide: (b) => (b.toolOutputs ? 'block' : 'allow') });
  try {
    const exe = new Execlave(clientOptions(server.baseUrl));
    const ran = [];
    const result = await ask(makeAgent(exe, {}, ran));
    assert.deepEqual(ran, ['A-1001']);
    assert.match(lastText(result), /Execlave policy blocked this tool output: /);
    assert.doesNotMatch(lastText(result), /Refunded order/);
    const scan = server.enforced().find((b) => b.toolOutputs);
    assert.deepEqual(scan.toolOutputs, [
      { name: 'issue_refund', input: { order_id: 'A-1001' }, output: 'Refunded order A-1001' },
    ]);
    assert.equal(scan.userId, 'end-user-1');
  } finally {
    await server.close();
  }
});

test('scanToolOutputs false: the output is not scanned', async () => {
  const server = await startPolicyServer({ decide: (b) => (b.toolOutputs ? 'block' : 'allow') });
  try {
    const exe = new Execlave(clientOptions(server.baseUrl));
    const result = await ask(makeAgent(exe, { scanToolOutputs: false }));
    assert.equal(lastText(result), 'The refund tool answered: Refunded order A-1001');
    assert.equal(server.enforced().filter((b) => b.toolOutputs).length, 0);
  } finally {
    await server.close();
  }
});

test("block with onRefusal 'raise': the run rejects with the refusal", async () => {
  const server = await startPolicyServer({ decide: () => 'block' });
  try {
    const exe = new Execlave(clientOptions(server.baseUrl));
    const ran = [];
    assert.ok((await refusalOf(ask(makeAgent(exe, { onRefusal: 'raise' }, ran)))) instanceof PolicyBlockedError);
    assert.deepEqual(ran, []);
  } finally {
    await server.close();
  }
});

test('fail_closed with Execlave unreachable: the tool does not run', async () => {
  const exe = new Execlave(clientOptions('http://127.0.0.1:9', { enforcementOnOutage: 'fail_closed' }));
  const ran = [];
  const result = await ask(makeAgent(exe, {}, ran));
  assert.deepEqual(ran, []);
  assert.match(lastText(result), /Execlave policy blocked this tool call: Enforcement unavailable/);
  assert.ok((await refusalOf(ask(makeAgent(exe, { onRefusal: 'raise' }, ran)))) instanceof EnforcementUnavailableError);
  assert.deepEqual(ran, []);
});

test('fail_open with Execlave unreachable: the tool runs', async () => {
  const exe = new Execlave(clientOptions('http://127.0.0.1:9'));
  const ran = [];
  await ask(makeAgent(exe, {}, ran));
  assert.deepEqual(ran, ['A-1001']);
});

test('the callback handler traces the same run without checking twice', async () => {
  const server = await startPolicyServer();
  try {
    const exe = new Execlave(clientOptions(server.baseUrl));
    const handler = new ExeclaveCallbackHandler(exe, { agentId: 'support-bot', enforce: false });
    await ask(makeAgent(exe), { callbacks: [handler] });
    assert.equal(server.enforced().filter((b) => b.tools?.includes('issue_refund')).length, 1);
  } finally {
    await server.close();
  }
});
