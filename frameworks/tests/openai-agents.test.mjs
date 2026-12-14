// Execlave guardrails against a real OpenAI Agents SDK install: run()'s own
// loop, tool execution and guardrail handling, with only the model and the
// Execlave API stood in.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Execlave } from '@execlave/sdk';
import {
  execlaveInputGuardrail,
  guardAgentTools,
} from '@execlave/sdk/integrations/openai-agents';
import {
  Agent,
  InputGuardrailTripwireTriggered,
  ToolInputGuardrailTripwireTriggered,
  run,
  setTracingDisabled,
  tool,
} from '@openai/agents';
import { z } from 'zod';

import { ScriptedRefundModel } from './_agents_model.mjs';
import { clientOptions, startPolicyServer } from './_server.mjs';

setTracingDisabled(true);

function makeAgent(exe, opts = {}, ran = [], model = new ScriptedRefundModel()) {
  const issueRefund = tool({
    name: 'issue_refund',
    description: 'Refund an order.',
    parameters: z.object({ order_id: z.string() }),
    execute: async ({ order_id }) => {
      ran.push(order_id);
      return `Refunded order ${order_id}`;
    },
  });
  const agent = new Agent({ name: 'support', model, tools: [issueRefund], ...opts.agent });
  return guardAgentTools(agent, exe, { agentId: 'support-bot', userId: 'end-user-1', ...opts.guard });
}

const ask = (agent) => run(agent, 'Refund order A-1001');

test('no policy: the tool runs, its call and output are checked', async () => {
  const server = await startPolicyServer();
  try {
    const exe = new Execlave(clientOptions(server.baseUrl));
    const ran = [];
    const result = await ask(makeAgent(exe, {}, ran));
    assert.deepEqual(ran, ['A-1001']);
    assert.equal(result.finalOutput, 'The refund tool answered: Refunded order A-1001');
    const [check, scan] = server.enforced();
    assert.deepEqual(check.tools, ['issue_refund']);
    assert.deepEqual(check.metadata, { toolInput: { order_id: 'A-1001' } });
    assert.equal(check.userId, 'end-user-1');
    assert.equal(scan.toolOutputs[0].name, 'issue_refund');
    assert.equal(scan.userId, 'end-user-1');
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
    assert.equal(
      result.finalOutput,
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
    assert.match(result.finalOutput, /Execlave policy blocked this tool output: /);
    assert.doesNotMatch(result.finalOutput, /Refunded order/);
  } finally {
    await server.close();
  }
});

test("block with onRefusal 'raise': the run stops", async () => {
  const server = await startPolicyServer({ decide: () => 'block' });
  try {
    const exe = new Execlave(clientOptions(server.baseUrl));
    const ran = [];
    const err = await ask(makeAgent(exe, { guard: { onRefusal: 'raise' } }, ran)).then(
      () => assert.fail('run should stop'),
      (e) => e,
    );
    // Current releases wrap the tripwire in ToolCallError (its `error`).
    const tripwire = err instanceof ToolInputGuardrailTripwireTriggered ? err : err.error;
    assert.ok(tripwire instanceof ToolInputGuardrailTripwireTriggered);
    assert.deepEqual(ran, []);
  } finally {
    await server.close();
  }
});

test('input guardrail: a blocked input stops the run before the model runs', async () => {
  const server = await startPolicyServer({ decide: (b) => (b.tools ? 'allow' : 'block') });
  try {
    const exe = new Execlave(clientOptions(server.baseUrl));
    const model = new ScriptedRefundModel();
    const agent = makeAgent(
      exe,
      { agent: { inputGuardrails: [execlaveInputGuardrail(exe, { agentId: 'support-bot', userId: 'end-user-1' })] } },
      [],
      model,
    );
    const err = await ask(agent).then(() => assert.fail('run should stop'), (e) => e);
    assert.ok(err instanceof InputGuardrailTripwireTriggered);
    assert.match(err.result.output.outputInfo.message, /^Execlave policy blocked this input: /);
    assert.equal(model.calls, 0);
  } finally {
    await server.close();
  }
});

test('fail_closed with Execlave unreachable: the tool does not run', async () => {
  const exe = new Execlave(clientOptions('http://127.0.0.1:9', { enforcementOnOutage: 'fail_closed' }));
  const ran = [];
  const result = await ask(makeAgent(exe, {}, ran));
  assert.deepEqual(ran, []);
  assert.match(result.finalOutput, /Execlave policy blocked this tool call: Enforcement unavailable/);
});

test('guardAgentTools is idempotent', async () => {
  const exe = new Execlave(clientOptions('http://127.0.0.1:9'));
  const agent = makeAgent(exe);
  guardAgentTools(agent, exe, { agentId: 'support-bot' });
  assert.equal(agent.tools[0].inputGuardrails.length, 1);
  assert.equal(agent.tools[0].outputGuardrails.length, 1);
});
