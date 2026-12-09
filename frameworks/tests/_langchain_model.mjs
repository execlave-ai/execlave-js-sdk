// A scripted chat model written against LangChain's own BaseChatModel, so
// createAgent runs its real loop (model -> tool node -> model) without an LLM:
// the first turn asks for one refund, the next repeats what the tool answered.
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage } from '@langchain/core/messages';

export class ScriptedRefundModel extends BaseChatModel {
  _llmType() {
    return 'scripted-refund';
  }

  bindTools() {
    return this;
  }

  async _generate(messages) {
    const results = messages.filter((m) => m._getType?.() === 'tool' || m.type === 'tool');
    const message = results.length
      ? new AIMessage({ content: `The refund tool answered: ${results.at(-1).content}` })
      : new AIMessage({
          content: '',
          tool_calls: [{ id: 'call_1', name: 'issue_refund', args: { order_id: 'A-1001' }, type: 'tool_call' }],
        });
    return { generations: [{ text: String(message.content), message }] };
  }
}
