import { readFile, writeFile, mkdir } from 'node:fs/promises';
import {
  browserPreferences,
  backupSizeLimit,
  validatePortableBackup,
} from './portable-backup.js';
import { portableSource } from './archive-source.js';
import { join } from 'node:path';
import { assetId, assetRoot } from './archive-zip.js';
import { archiveBackupRows, listSourceFilesInCollection, restoreFileRows } from './store.js';
import { getAllCollections, writeManualCollections } from './services/collections.js';
import { listMasterPrompts, masterPromptsPath } from './generation/master-prompts.js';
import { validateTurns } from './validation.js';
import { dataPath } from './paths.js';
import { createGzip } from 'node:zlib';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';

export const restoredPreferencesPath = () =>
  join(process.env.UPLOADS_DIR || dataPath('uploads'), '.restored-preferences');
export { browserPreferences } from './portable-backup.js';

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
  limit = backupSizeLimit,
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
  const backup = validatePortableBackup(input);
  await mkdir(assetRoot(), { recursive: true });
  for (const [id, b64] of Object.entries(backup.assets)) {
    await writeFile(join(assetRoot(), id), Buffer.from(b64, 'base64'), { flag: 'wx', mode: 0o600 });
  }
  await writeFile(masterPromptsPath(), JSON.stringify(backup.prompts), { mode: 0o600 });
  await writeManualCollections(backup.collections);
  for (const g of backup.groups.values())
    await restoreFileRows(g.collection, g.source, g.provider, [...g.threads.values()]);
  await writeFile(restoredPreferencesPath(), JSON.stringify(backup.preferences), { mode: 0o600 });
  return backup.counts.conversations;
}
