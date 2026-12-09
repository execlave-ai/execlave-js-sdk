// The same middleware from a CommonJS consumer: require() loads the CJS builds
// of @execlave/sdk and langchain, so the refusal ToolMessage and the
// middleware brand must work across that boundary too.
const assert = require('node:assert/strict');
const { test } = require('node:test');

const { Execlave } = require('@execlave/sdk');
const { execlaveMiddleware } = require('@execlave/sdk/integrations/langchain');
const { createAgent, tool } = require('langchain');
const { z } = require('zod');

test('cjs consumer: block refuses the tool call', async () => {
  const { startPolicyServer, clientOptions } = await import('./_server.mjs');
  const { ScriptedRefundModel } = await import('./_langchain_model.mjs');
  const server = await startPolicyServer({ decide: () => 'block' });
  try {
    const exe = new Execlave(clientOptions(server.baseUrl));
    const ran = [];
    const issueRefund = tool(
      async ({ order_id }) => {
        ran.push(order_id);
        return `Refunded order ${order_id}`;
      },
      { name: 'issue_refund', description: 'Refund an order.', schema: z.object({ order_id: z.string() }) },
    );
    const agent = createAgent({
      model: new ScriptedRefundModel({}),
      tools: [issueRefund],
      middleware: [execlaveMiddleware(exe, { agentId: 'support-bot' })],
    });
    const result = await agent.invoke({ messages: [{ role: 'user', content: 'Refund order A-1001' }] });
    assert.deepEqual(ran, []);
    assert.match(String(result.messages.at(-1).content), /Execlave policy blocked this tool call/);
  } finally {
    await server.close();
  }
});
