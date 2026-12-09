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

// Older rollouts lack per-block metadata. These wrappers are the fallback for them.
const CODEX_AGENTS_MD =
  /^# AGENTS\.md instructions for [^\n]+\r?\n\r?\n<INSTRUCTIONS>(?:(?!<\/INSTRUCTIONS>)[\s\S])*<\/INSTRUCTIONS>$/;
const CODEX_CONTEXT =
  /^<(environment_context|user_instructions|turn_aborted)>(?:(?!<\/\1>)[\s\S])*<\/\1>$/;

function messageBlocks(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((item) => {
    const { type, text } = object(item);
    return ['text', 'input_text', 'output_text'].includes(String(type)) && typeof text === 'string'
      ? [text]
      : [];
  });
}

// Codex emits user_message after the corresponding response_item. Stop at the next
// record boundary so a later copy of a wrapper cannot authenticate an earlier one.
function codexUserText(records: unknown[], index: number, msg: Row): string[] {
  const kinds = object(msg.internal_chat_message_metadata_passthrough).content_item_kinds;
  if (
    Array.isArray(kinds) &&
    Array.isArray(msg.content) &&
    kinds.length === msg.content.length &&
    kinds.every((kind) => typeof kind === 'string') &&
    kinds.includes('user.text')
  ) {
    return messageBlocks(msg.content.filter((_, i) => kinds[i] === 'user.text'));
  }
  const blocks = messageBlocks(msg.content);
  for (let i = index + 1; i < records.length; i++) {
    const row = object(records[i]);
    const event = object(row.payload);
    if (row.type !== 'event_msg' || event.type === 'task_started' || event.type === 'task_complete')
      break;
    if (event.type === 'user_message' && typeof event.message === 'string' && event.message.trim())
      return [event.message];
    const item = object(event.item);
    if (event.type === 'item_completed' && item.type === 'UserMessage') {
      const authored = messageBlocks(item.content);
      if (authored.length) return authored;
    }
  }
  return blocks.filter(
    (block) => !CODEX_AGENTS_MD.test(block.trim()) && !CODEX_CONTEXT.test(block.trim()),
  );
}

function claudeUserBlock(block: string): string {
  const value = block.trim();
  if (
    /^(?:\s*<((?:local-command|bash)-(?:stdout|stderr))>(?:(?!<\/\1>)[\s\S])*<\/\1>)+$/.test(value)
  )
    return '';
  const shellInput = /^<bash-input>((?:(?!<\/bash-input>)[\s\S])*)<\/bash-input>$/.exec(value);
  if (shellInput) return '!' + shellInput[1];
  // Only top-level fields in a complete slash command describe what was typed.
  const field = /\s*<(command-name|command-message|command-args)>([\s\S]*?)<\/\1>/gy;
  const fields = new Map<string, string>();
  while (field.lastIndex < value.length) {
    const match = field.exec(value);
    if (!match || !match[1] || fields.has(match[1])) return block;
    fields.set(match[1], match[2]?.trim() ?? '');
  }
  const name = fields.get('command-name') ?? '';
  if (!/^\/[^\s<>]+$/.test(name) || !fields.has('command-message')) return block;
  const args = fields.get('command-args');
  return args ? name + ' ' + args : '';
}

export function agentConversations(
  records: unknown[],
  provider: string,
  options: { includeAi?: boolean; includeUser?: boolean },
): Conversation[] {
  const groups = new Map<string, Turn[]>();
  let session = '';
  for (const [index, record] of records.entries()) {
    const row = object(record);
    const payload = object(row.payload);
    if (provider === 'codex' && row.type === 'session_meta') session = String(payload.id);
    if (provider === 'codex' && (row.type !== 'response_item' || payload.type !== 'message'))
      continue;
    if (
      provider === 'claude-code' &&
      (row.isMeta ||
        row.isCompactSummary ||
        row.isSidechain ||
        !['user', 'assistant'].includes(String(row.type)))
    )
      continue;
    const msg = provider === 'codex' ? payload : object(row.message);
    const id = provider === 'codex' ? session : row.sessionId;
    if (typeof id !== 'string' || !id) continue;
    const blocks =
      provider === 'codex' && msg.role === 'user'
        ? codexUserText(records, index, msg)
        : messageBlocks(msg.content);
    const authored =
      provider === 'claude-code' && msg.role === 'user' ? blocks.map(claudeUserBlock) : blocks;
    const text = authored.filter((block) => block.trim()).join('\n');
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
