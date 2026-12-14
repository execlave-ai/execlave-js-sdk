// Compiled with tsc --noEmit: the middleware is accepted by createAgent's
// own types, with no cast.
import { Execlave } from '@execlave/sdk';
import { execlaveMiddleware } from '@execlave/sdk/integrations/langchain';
import { createAgent, tool } from 'langchain';
import { z } from 'zod';

const exe = new Execlave({ apiKey: 'exe_test_key_0123456789' });
const issueRefund = tool(async ({ order_id }) => `Refunded order ${order_id}`, {
  name: 'issue_refund',
  description: 'Refund an order.',
  schema: z.object({ order_id: z.string() }),
});

export const agent = createAgent({
  model: 'openai:gpt-4.1',
  tools: [issueRefund],
  middleware: [execlaveMiddleware(exe, { agentId: 'support-bot', userId: 'u1', onRefusal: 'raise' })],
});
