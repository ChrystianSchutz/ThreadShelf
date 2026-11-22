import type { Conversation } from './parser.js';
import type { Turn } from './validation.js';

type Row = Record<string, unknown>;
const object = (x: unknown): Row => (x && typeof x === 'object' ? (x as Row) : {});

export function agentProvider(data: unknown): 'codex' | 'claude-code' | undefined {
  if (!Array.isArray(data)) return;
  for (const record of data) {
    const row = object(record);
    if (row.type === 'session_meta' && typeof object(row.payload).id === 'string') return 'codex';
    if (
      typeof row.sessionId === 'string' &&
      ['assistant', 'user'].includes(String(row.type)) &&
      object(row.message).role === row.type
    )
      return 'claude-code';
  }
}

export function agentConversations(
  records: unknown[],
  provider: string,
  options: { includeAi?: boolean; includeUser?: boolean },
): Conversation[] {
  const groups = new Map<string, Turn[]>();
  let session = '';
  for (const record of records) {
    const row = object(record);
    const payload = object(row.payload);
    if (provider === 'codex' && row.type === 'session_meta') session = String(payload.id);
    if (provider === 'codex' && (row.type !== 'response_item' || payload.type !== 'message'))
      continue;
    if (
      provider === 'claude-code' &&
      (row.isMeta || !['user', 'assistant'].includes(String(row.type)))
    )
      continue;
    const msg = provider === 'codex' ? payload : object(row.message);
    const id = provider === 'codex' ? session : row.sessionId;
    if (typeof id !== 'string' || !id) continue;
    const text =
      typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content
              .map(object)
              .filter(
                (b) =>
                  ['text', 'input_text', 'output_text'].includes(String(b.type)) &&
                  typeof b.text === 'string',
              )
              .map((b) => b.text)
              .join('\n')
          : '';
    if (!text.trim()) continue;
    const meta = typeof row.timestamp === 'string' ? { createdAt: row.timestamp } : {};
    let turn: Turn;
    if (msg.role === 'user' && options.includeUser !== false) turn = { user: text, ...meta };
    else if (msg.role === 'assistant' && options.includeAi !== false)
      turn = { ai: text, ...(typeof msg.model === 'string' ? { model: msg.model } : {}), ...meta };
    else continue;
    const turns = groups.get(id) ?? [];
    turns.push(turn);
    groups.set(id, turns);
  }
  return Array.from(groups, ([id, turns]) => ({
    key: provider + ':' + id,
    title: (turns.find((t) => t.user)?.user ?? id).slice(0, 120),
    turns,
  }));
}

export function decodeTranscript(raw: string): unknown {
  try {
    const value = JSON.parse(raw);
    return agentProvider([value]) ? [value] : value;
  } catch {
    const lines = raw
      .trim()
      .split(/\r?\n/)
      .filter((line) => line.trim());
    let rows;
    try {
      rows = lines.map((line) => JSON.parse(line));
    } catch {
      throw new Error('Invalid JSON');
    }
    if (!agentProvider(rows)) throw new Error('Invalid JSON');
    return rows;
  }
}
