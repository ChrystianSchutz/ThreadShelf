import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { assetId, assetRoot } from './archive-zip.js';
import {
  archiveBackupRows,
  listSourceFilesInCollection,
  restoreFileRows,
  type ThreadConversationInput,
} from './store.js';
import { getAllCollections, writeManualCollections } from './services/collections.js';
import { listMasterPrompts, masterPromptsPath } from './generation/master-prompts.js';
import { normalizeCollectionName, validateTurns } from './validation.js';
import { dataPath } from './paths.js';
import { constants as bufferLimits } from 'node:buffer';
import { createGzip } from 'node:zlib';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const portableSource = (source: string) =>
  /^(threadshelf:\/\/chat\/[0-9a-f-]{36}|(?:archive:\/\/|capture:\/\/openrouter\/)[a-f0-9]{64})$/i.test(
    source,
  )
    ? source
    : 'archive://' + hash(source);
export const restoredPreferencesPath = () =>
  join(process.env.UPLOADS_DIR || dataPath('uploads'), '.restored-preferences');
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

async function* backupParts(preferences: unknown) {
  const stored = await archiveBackupRows();
  const current = new Set(
    stored.filter((r) => r.collection === 'threadshelf_conversations').map((r) => r.sourceFile),
  );
  const rows = stored.flatMap((r) =>
    r.collection !== '__threadshelf_chats'
      ? [r]
      : current.has(r.sourceFile)
        ? []
        : [{ ...r, collection: 'threadshelf_conversations' }],
  );
  const collections = [
    ...new Set([...(await getAllCollections(true)), ...rows.map((r) => r.collection)]),
  ];
  const sources = new Set(rows.map((r) => JSON.stringify([r.collection, r.sourceFile])));
  for (const collection of collections) {
    for (const source of await listSourceFilesInCollection(collection, true)) {
      if (!sources.has(JSON.stringify([collection, source])))
        throw new Error('Re-index legacy source files before creating a full backup.');
    }
  }
  const assets = new Set<string>();
  yield '{"format":"threadshelf-library","version":1,"collections":' +
    JSON.stringify(collections) +
    ',"threads":[';
  let first = true;
  for (const r of rows.sort((a, b) => a.ordinal - b.ordinal)) {
    const turns = validateTurns(JSON.parse(r.turnsJson));
    for (const turn of turns)
      for (const id of turn.archiveAssets ?? []) {
        if (!assetId.test(id)) throw new Error('Invalid attachment identifier');
        assets.add(id);
      }
    yield (first ? '' : ',') +
      JSON.stringify({
        collection: r.collection,
        source: portableSource(r.sourceFile),
        provider: r.provider,
        key: r.conversationKey,
        title: r.title,
        turns,
        ordinal: r.ordinal,
        createdInThreadShelf: r.createdInThreadShelf,
        threadCreatedAt: r.threadCreatedAt,
      });
    first = false;
  }
  yield '],"assets":{';
  first = true;
  for (const id of assets) {
    const bytes = await readFile(join(assetRoot(), id));
    yield (first ? '' : ',') + JSON.stringify(id) + ':"' + bytes.toString('base64') + '"';
    first = false;
  }
  yield '},"prompts":' +
    JSON.stringify(await listMasterPrompts()) +
    ',"preferences":' +
    JSON.stringify(browserPreferences(preferences)) +
    '}';
}

export async function compressBackup(
  parts: AsyncIterable<string>,
  signal?: AbortSignal,
  limit = Math.min(512 * 1024 * 1024, bufferLimits.MAX_STRING_LENGTH),
) {
  async function* bounded() {
    let size = 0;
    try {
      for await (const part of parts) {
        size += Buffer.byteLength(part);
        if (size > limit) throw new RangeError('Backup size limit');
        yield part;
      }
    } catch (error) {
      if (error instanceof RangeError)
        throw Object.assign(new Error('Library exceeds the 512 MiB portable backup limit'), {
          status: 413,
        });
      throw error;
    }
  }
  return pipeline(bounded(), createGzip(), (source) => buffer(source), { signal });
}

export function createArchiveBackup(preferences: unknown, signal?: AbortSignal) {
  return compressBackup(backupParts(preferences), signal);
}

// Called only against a newly-created, isolated data directory.
export async function restoreArchiveBackup(input: unknown) {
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
  const assets = row(data.assets);
  for (const raw of data.threads) {
    const r = row(raw);
    if (
      !collections.includes(String(r.collection)) ||
      typeof r.source !== 'string' ||
      portableSource(r.source) !== r.source ||
      typeof r.key !== 'string' ||
      typeof r.provider !== 'string' ||
      typeof r.title !== 'string'
    )
      throw new Error('Invalid thread identity');
    const turns = validateTurns(r.turns);
    for (const t of turns)
      for (const id of t.archiveAssets ?? [])
        if (!assetId.test(id) || !Object.hasOwn(assets, id)) throw new Error('Missing attachment');
    const gk = JSON.stringify([r.collection, r.source]);
    const g = groups.get(gk) ?? {
      collection: String(r.collection),
      source: r.source,
      provider: r.provider,
      threads: new Map<string, ThreadConversationInput>(),
    };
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
  await mkdir(assetRoot(), { recursive: true });
  for (const [id, b64] of Object.entries(assets)) {
    if (!assetId.test(id) || typeof b64 !== 'string') throw new Error('Invalid attachment');
    const bytes = Buffer.from(b64, 'base64');
    if (!id.startsWith(hash(bytes) + '.')) throw new Error('Attachment integrity check failed');
    await writeFile(join(assetRoot(), id), bytes, { flag: 'wx', mode: 0o600 });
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
  await writeFile(masterPromptsPath(), JSON.stringify(prompts), { mode: 0o600 });
  await writeManualCollections(collections);
  for (const g of groups.values())
    await restoreFileRows(g.collection, g.source, g.provider, [...g.threads.values()]);
  await writeFile(restoredPreferencesPath(), JSON.stringify(browserPreferences(data.preferences)), {
    mode: 0o600,
  });
  return data.threads.length;
}
