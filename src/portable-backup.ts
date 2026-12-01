import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { constants as bufferLimits } from 'node:buffer';
import { normalizeCollectionName, validateTurns } from './validation.js';
import { assetId } from './archive-zip.js';
import type { ThreadConversationInput } from './store.js';

export const backupSizeLimit = Math.min(512 * 1024 * 1024, bufferLimits.MAX_STRING_LENGTH);

export async function readPortableBackup(file: string): Promise<unknown> {
  const json = await pipeline(createReadStream(file), createGunzip(), async (source) => {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const chunks: string[] = [];
    let size = 0;
    for await (const chunk of source) {
      size += chunk.length;
      if (size > backupSizeLimit) throw new Error('Portable backup exceeds the 512 MiB limit');
      chunks.push(decoder.decode(chunk, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join('');
  });
  try {
    return JSON.parse(json);
  } catch {
    throw new Error('Invalid backup JSON');
  }
}

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const portableSource = (source: string) =>
  /^(threadshelf:\/\/chat\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|(?:archive:\/\/|capture:\/\/openrouter\/)[a-f0-9]{64})$/i.test(
    source,
  )
    ? source
    : 'archive://' + hash(source);
type Row = Record<string, unknown>;
const row = (value: unknown): Row =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
export function browserPreferences(value: unknown) {
  const input = row(value);
  const list = (key: string) => (Array.isArray(input[key]) ? input[key].map(row) : []);
  const pointer = (r: Row) => ({
    collection: str(r.collection, 63),
    sourceFile: portableSource(str(r.sourceFile, 4096)),
    conversationKey: str(r.conversationKey, 4096),
  });
  return {
    pinnedConversations: list('pinnedConversations').map((r) => ({
      ...pointer(r),
      title: str(r.title, 500),
      provider: str(r.provider, 80),
    })),
    passages: list('passages').map((r) => ({
      ...pointer(r),
      id: str(r.id, 80),
      text: str(r.text, 4000),
      tag: str(r.tag, 80),
      matchIdx: Number.isSafeInteger(r.matchIdx) ? Number(r.matchIdx) : 0,
    })),
    savedSearches: list('savedSearches').map((r) => ({
      id: str(r.id, 80),
      collection: str(r.collection, 63),
      q: str(r.q, 4000),
      mode: r.mode === 'keyword' ? 'keyword' : 'semantic',
      model: str(r.model, 250),
      from: str(r.from, 40),
      to: str(r.to, 40),
      savedAt: str(r.savedAt, 64),
    })),
  };
}

export function validatePortableBackup(input: unknown) {
  const data = row(input);
  if (
    data.format !== 'threadshelf-library' ||
    data.version !== 1 ||
    !Array.isArray(data.threads) ||
    !Array.isArray(data.collections)
  )
    throw new Error('Unsupported ThreadShelf backup');
  const collections = data.collections.map((c) => {
    if (typeof c !== 'string' || normalizeCollectionName(c) !== c)
      throw new Error('Invalid collection');
    return c;
  });
  const groups = new Map<
    string,
    {
      collection: string;
      source: string;
      provider: string;
      threads: Map<string, ThreadConversationInput>;
    }
  >();
  if (!data.assets || typeof data.assets !== 'object' || Array.isArray(data.assets))
    throw new Error('Invalid attachment table');
  const assets = row(data.assets);
  const knownCollections = new Set(collections);
  if (knownCollections.size !== collections.length) throw new Error('Duplicate collection');
  for (const raw of data.threads) {
    const r = row(raw);
    if (
      typeof r.collection !== 'string' ||
      !knownCollections.has(r.collection) ||
      typeof r.source !== 'string' ||
      portableSource(r.source) !== r.source ||
      typeof r.key !== 'string' ||
      typeof r.provider !== 'string' ||
      typeof r.title !== 'string'
    )
      throw new Error('Invalid thread identity');
    const turns = validateTurns(r.turns);
    for (const t of turns) {
      if (t.archiveAssets === undefined) continue;
      if (!Array.isArray(t.archiveAssets)) throw new Error('Invalid attachment references');
      for (const id of t.archiveAssets) {
        if (typeof id !== 'string' || !assetId.test(id))
          throw new Error('Invalid attachment reference');
        if (!Object.hasOwn(assets, id)) throw new Error('Missing attachment: ' + id);
      }
    }
    const gk = JSON.stringify([r.collection, r.source]);
    const g = groups.get(gk) ?? {
      collection: String(r.collection),
      source: r.source,
      provider: r.provider,
      threads: new Map<string, ThreadConversationInput>(),
    };
    if (g.provider !== r.provider) throw new Error('Inconsistent source provider');
    if (g.threads.has(r.key)) throw new Error('Duplicate thread identity');
    g.threads.set(r.key, {
      key: r.key,
      title: r.title,
      turns,
      createdInThreadShelf: r.createdInThreadShelf === true,
      threadCreatedAt: str(r.threadCreatedAt, 50),
    });
    groups.set(gk, g);
  }
  for (const [id, b64] of Object.entries(assets)) {
    if (!assetId.test(id) || typeof b64 !== 'string') throw new Error('Invalid attachment');
    const bytes = Buffer.from(b64, 'base64');
    if (bytes.toString('base64') !== b64) throw new Error('Invalid attachment encoding: ' + id);
    if (!id.startsWith(hash(bytes) + '.'))
      throw new Error('Attachment integrity check failed: ' + id);
  }
  const prompts = row(data.prompts);
  if (
    !Array.isArray(prompts.prompts) ||
    prompts.prompts.length > 50 ||
    prompts.prompts.some(
      (p) =>
        typeof p?.id !== 'string' || typeof p?.name !== 'string' || typeof p?.text !== 'string',
    )
  )
    throw new Error('Invalid master prompts');
  const promptIds = new Set(prompts.prompts.map((p) => p.id));
  if (promptIds.size !== prompts.prompts.length) throw new Error('Duplicate master prompt');
  if (prompts.activeId !== undefined && prompts.activeId !== '' && !promptIds.has(prompts.activeId))
    throw new Error('Invalid active master prompt');
  const preferences = browserPreferences(data.preferences);
  if (data.preferences !== undefined) {
    if (
      !data.preferences ||
      typeof data.preferences !== 'object' ||
      Array.isArray(data.preferences)
    )
      throw new Error('Invalid browser preferences');
    const stored = row(data.preferences);
    for (const [name, normalized] of Object.entries(preferences)) {
      const entries = stored[name];
      if (entries === undefined) continue;
      if (
        !Array.isArray(entries) ||
        entries.some((entry, i) => {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return true;
          // Optional fields absent in older backups retain their default values.
          return Object.entries(row(normalized[i])).some(
            ([key, value]) => Object.hasOwn(entry, key) && entry[key] !== value,
          );
        })
      )
        throw new Error('Invalid browser preferences: ' + name);
    }
  }
  return {
    collections,
    groups,
    assets: assets as Record<string, string>,
    prompts,
    preferences,
    counts: {
      collections: collections.length,
      conversations: data.threads.length,
      attachments: Object.keys(assets).length,
    },
  };
}
