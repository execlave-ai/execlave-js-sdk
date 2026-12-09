// A scripted model written against the Agents SDK's own Model interface, so
// run() drives its real loop (model -> tool -> model) without an LLM: the
// first turn asks for one refund, the next repeats what the tool answered.
import { Usage } from '@openai/agents';

function resultText(item) {
  const out = item.output;
  if (typeof out === 'string') return out;
  if (out && typeof out === 'object' && typeof out.text === 'string') return out.text;
  return JSON.stringify(out);
}

export class ScriptedRefundModel {
  calls = 0;

  async getResponse(request) {
    this.calls += 1;
    const items = Array.isArray(request.input) ? request.input : [];
    const results = items.filter((i) => i.type === 'function_call_result');
    const output = results.length
      ? [{
          type: 'message', role: 'assistant', status: 'completed', id: `msg_${this.calls}`,
          content: [{ type: 'output_text', text: `The refund tool answered: ${resultText(results.at(-1))}` }],
        }]
      : [{
          type: 'function_call', callId: 'call_1', name: 'issue_refund', id: `fc_${this.calls}`,
          arguments: JSON.stringify({ order_id: 'A-1001' }), status: 'completed',
        }];
    return { usage: new Usage(), output, responseId: `resp_${this.calls}` };
  }

  async *getStreamedResponse() {
    throw new Error('not used');
  }
}
