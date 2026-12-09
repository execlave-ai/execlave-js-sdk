// Compiled with tsc --noEmit: the guardrails are accepted by the Agents SDK's
// own types, with no cast.
import { Execlave } from '@execlave/sdk';
import {
  execlaveInputGuardrail,
  execlaveToolGuardrail,
  execlaveToolOutputGuardrail,
  guardAgentTools,
} from '@execlave/sdk/integrations/openai-agents';
import { Agent, tool } from '@openai/agents';
import { z } from 'zod';

const exe = new Execlave({ apiKey: 'exe_test_key_0123456789' });
const opts = { agentId: 'support-bot', userId: 'u1' };

const issueRefund = tool({
  name: 'issue_refund',
  description: 'Refund an order.',
  parameters: z.object({ order_id: z.string() }),
  execute: async ({ order_id }) => `Refunded order ${order_id}`,
  inputGuardrails: [execlaveToolGuardrail(exe, opts)],
  outputGuardrails: [execlaveToolOutputGuardrail(exe, opts)],
});

export const agent = guardAgentTools(
  new Agent({ name: 'support', tools: [issueRefund], inputGuardrails: [execlaveInputGuardrail(exe, opts)] }),
  exe,
  opts,
);
