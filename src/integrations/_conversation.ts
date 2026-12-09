/**
 * Builds the conversation context an enforcement check can carry from a
 * framework's message list: `conversationHistory` (multi-turn injection, such
 * as a crescendo, is only visible across turns) and `toolOutputs` (the tool
 * results about to reach the model, for `tool_output_scan`).
 *
 * Understands OpenAI chat messages (`{ role, content, tool_calls,
 * tool_call_id }`) and LangChain messages (`_getType()` human / ai / system /
 * tool). Trims to the server's limits, because a check the server refuses
 * (400) fails open, or refuses every call with `fail_closed`.
 */
import type { ConversationTurn, ToolOutput } from '../types';

const MAX_TURNS = 50;
const MAX_CONTENT = 10_000;
const MAX_OUTPUTS = 100;
const MAX_NAME = 255;

type Role = 'user' | 'assistant' | 'system' | 'tool';

function roleOf(message: unknown): Role | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const m = message as { role?: unknown; _getType?: () => string; type?: unknown };
  const raw =
    typeof m.role === 'string'
      ? m.role
      : typeof m._getType === 'function'
        ? m._getType()
        : typeof m.type === 'string'
          ? m.type
          : undefined;
  switch (raw) {
    case 'user':
    case 'human':
      return 'user';
    case 'assistant':
    case 'ai':
      return 'assistant';
    case 'system':
    case 'developer':
      return 'system';
    case 'tool':
    case 'function':
      return 'tool';
    default:
      return undefined;
  }
}

/** The text of a message's content: a string, or the text of its parts. */
export function textOf(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = content
      .map((p) => (typeof p === 'string' ? p : p && typeof p === 'object' ? (p as { text?: unknown }).text : undefined))
      .filter((t): t is string => typeof t === 'string' && t.length > 0);
    return parts.length ? parts.join('\n') : undefined;
  }
  return undefined;
}

const contentOf = (message: unknown) => textOf((message as { content?: unknown })?.content);

/** Index of the last user message, or -1. */
export function lastUserIndex(messages: unknown[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) if (roleOf(messages[i]) === 'user') return i;
  return -1;
}

/**
 * The turns before the last user message (the one a check sends as its
 * `input`), as `conversationHistory`: user, assistant and system turns with
 * text, the most recent 50, each cut to 10,000 characters. `undefined` when
 * there are none.
 */
export function conversationHistory(messages: unknown): ConversationTurn[] | undefined {
  if (!Array.isArray(messages)) return undefined;
  const end = lastUserIndex(messages);
  const turns: ConversationTurn[] = [];
  for (const message of messages.slice(0, end < 0 ? messages.length : end)) {
    const role = roleOf(message);
    const text = contentOf(message);
    if (!text || role === undefined || role === 'tool') continue;
    turns.push({ role, content: text.slice(0, MAX_CONTENT) });
  }
  const recent = turns.slice(-MAX_TURNS);
  return recent.length ? recent : undefined;
}

/** A call's arguments, parsed when they are a JSON string. */
function parsed(args: unknown): unknown {
  if (typeof args !== 'string') return args;
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
}

/**
 * The tool results after the last user message (the current turn's tool
 * loop, about to reach the model), as `toolOutputs`, each named after the
 * call that produced it. At most 100. `undefined` when there are none.
 */
export function toolOutputsFromMessages(messages: unknown): ToolOutput[] | undefined {
  if (!Array.isArray(messages)) return undefined;
  const start = lastUserIndex(messages) + 1;
  const calls = new Map<string, { name: string; input: unknown }>();
  const outputs: ToolOutput[] = [];
  for (const message of messages.slice(start)) {
    const m = message as Record<string, any>;
    const role = roleOf(message);
    if (role === 'assistant') {
      for (const call of [...(m.tool_calls ?? []), ...(m.toolCalls ?? [])]) {
        const name = call?.function?.name ?? call?.name;
        const id = call?.id;
        if (typeof id === 'string' && typeof name === 'string') {
          calls.set(id, { name, input: parsed(call?.function?.arguments ?? call?.args) });
        }
      }
    } else if (role === 'tool') {
      const id = m.tool_call_id ?? m.toolCallId;
      const call = typeof id === 'string' ? calls.get(id) : undefined;
      const name = String(call?.name ?? m.name ?? 'tool').slice(0, MAX_NAME);
      outputs.push({ name, ...(call ? { input: call.input } : {}), output: textOf(m.content) ?? m.content });
    }
  }
  const recent = outputs.slice(-MAX_OUTPUTS);
  return recent.length ? recent : undefined;
}
