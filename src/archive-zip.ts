import { openPromise, type Entry } from 'yauzl';
import { crc32 } from 'node:zlib';
import { attachImportedAssets } from './imported-assets.js';
import { basename, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, link, rename, writeFile, rm } from 'node:fs/promises';
import { dataPath } from './paths.js';
import {
  detectProvider,
  isAnthropicProjectConversation,
  parseConversationGroups,
  type Conversation,
  type Provider,
} from './parser.js';

export const assetRoot = () => join(process.env.UPLOADS_DIR || dataPath('uploads'), '.assets');
export const assetId = /^[a-f0-9]{64}\.(?:png|jpe?g|webp|gif|pdf)$/;
const MB = 1024 * 1024;

async function saveAsset(bytes: Buffer, id: string) {
  const dir = assetRoot();
  await mkdir(dir, { recursive: true });
  const temp = join(dir, randomUUID() + '.tmp');
  try {
    await writeFile(temp, bytes, { mode: 0o600, flag: 'wx' });
    try {
      await link(temp, join(dir, id));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS'].includes(code ?? '')) {
        // Identical content addresses have identical bytes. Publish a complete file atomically.
        await rename(temp, join(dir, id));
      } else if (code !== 'EEXIST') throw err;
    }
  } finally {
    await rm(temp, { force: true });
  }
}

type Row = Record<string, unknown>;
const row = (x: unknown): Row => (typeof x === 'object' && x !== null ? (x as Row) : {});
// Names and provider IDs are looked up only in this ZIP. No entry name becomes a filesystem path.
function messagesWithFiles(value: unknown): Array<{ message: Row; refs: unknown[] }> {
  const conv = row(value);
  const messages = Object.values(row(conv.mapping)).map((n) => row(row(n).message));
  if (Array.isArray(conv.chat_messages))
    for (const msg of conv.chat_messages) messages.push(row(msg));
  const chunks = row(conv.chunkedPrompt).chunks;
  if (Array.isArray(chunks)) for (const chunk of chunks) messages.push(row(chunk));
  const images = row(conv.imagenPrompt).imagenTurns;
  if (Array.isArray(images)) for (const image of images) messages.push(row(image));
  return messages.map((message) => {
    const parts = row(message.content).parts;
    const files = [
      row(message.metadata).attachments,
      message.attachments,
      message.files,
      message.generatedImages,
      [message.driveImage],
    ].flatMap((items) => (Array.isArray(items) ? items : []));
    return {
      message,
      refs: [
        ...(Array.isArray(parts) ? parts.map((p) => row(p).asset_pointer) : []),
        ...files.flatMap((f) => [
          f,
          row(f).id,
          row(f).name,
          row(f).file_name,
          row(f).file_uuid,
          row(f).fileId,
          row(f).filename,
        ]),
      ],
    };
  });
}

// These validation messages contain only static descriptions safe to show in a preview.
export class ArchiveZipValidationError extends Error {}

export async function readExportZip(path: string, signal?: AbortSignal, persistAssets = true) {
  const zip = await openPromise(path, { autoClose: false });
  const inputs: Array<{ name: string; items: unknown[] }> = [];
  const lookup = new Map<string, Entry | null>();
  const assets: Entry[] = [];
  const skipped: string[] = [];
  let total = 0;
  let provider: Provider = 'unknown';
  async function read(entry: Entry, limit: number) {
    if (entry.uncompressedSize > limit || total + entry.uncompressedSize > 512 * MB)
      throw new ArchiveZipValidationError('ZIP exceeds the archive size limit');
    const stream = await zip.openReadStreamPromise(entry);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      size += chunk.length;
      total += chunk.length;
      if (size > limit || total > 512 * MB)
        throw new ArchiveZipValidationError('ZIP exceeds the archive size limit');
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    if (crc32(bytes) !== entry.crc32)
      throw new ArchiveZipValidationError('ZIP entry failed its integrity check');
    return bytes;
  }
  try {
    if (zip.entryCount > 20000) throw new ArchiveZipValidationError('ZIP has too many entries');
    for await (const entry of zip.eachEntry()) {
      signal?.throwIfAborted();
      const name = basename(entry.fileName);
      if (entry.fileName.endsWith('/')) continue;
      if (/\.(?:png|jpe?g|gif|webp|pdf)$/i.test(name)) {
        assets.push(entry);
        const stem = name.replace(/\.[^.]+$/, '');
        const prefix = /^(file[-_][a-z0-9]+)/i.exec(name)?.[1];
        for (const alias of new Set([name, stem, ...(prefix ? [prefix] : [])])) {
          lookup.set(alias, lookup.has(alias) ? null : entry);
        }
        continue;
      }
      const official = /^conversations(?:[-_]\d+)?\.json$/i.test(name);
      const studio =
        /(^|\/)Google AI Studio\//i.test(entry.fileName) &&
        (!name.includes('.') || name.endsWith('.json'));
      // Claude exports can keep project conversations in separate JSON files
      // next to conversations.json; recognize them by content, not by name.
      const otherJson = !official && !studio && name.toLowerCase().endsWith('.json');
      if (!official && !studio && !otherJson) {
        skipped.push(entry.fileName);
        continue;
      }
      const content = (await read(entry, 256 * MB)).toString('utf8').replace(/^\uFEFF/, '');
      let data;
      try {
        data = JSON.parse(content);
      } catch (error) {
        if (official) throw error;
        skipped.push(entry.fileName);
        continue;
      }
      if (Array.isArray(data) && !data.length) continue;
      const kind = detectProvider(data);
      const project = otherJson && kind === 'anthropic' && isAnthropicProjectConversation(data);
      if (!official && !project && (otherJson || kind !== 'google-ai-studio')) {
        skipped.push(entry.fileName);
        continue;
      }
      if (
        !['openai', 'anthropic', 'google-ai-studio'].includes(kind) ||
        (provider !== 'unknown' && provider !== kind)
      )
        throw new ArchiveZipValidationError('Unsupported or mixed conversation ZIP');
      provider = kind;
      inputs.push({
        name: entry.fileName,
        items: Array.isArray(data)
          ? data
          : Array.isArray(data.conversations)
            ? data.conversations
            : [data],
      });
    }
    const saved = new Map<Entry, string>();
    const conversations: Conversation[] = [];
    const keys = new Set<string>();
    for (const input of inputs) {
      for (const [index, item] of input.items.entries()) {
        for (const { message, refs } of messagesWithFiles(item)) {
          const ids = new Set<string>();
          for (const ref of refs) {
            if (typeof ref !== 'string') continue;
            const entry = lookup.get(basename(ref.replace(/^file-service:\/\//, '')));
            if (!entry) continue;
            let id = saved.get(entry);
            if (!id) {
              const bytes = await read(entry, 32 * MB);
              id =
                createHash('sha256').update(bytes).digest('hex') +
                '.' +
                entry.fileName.split('.').pop()!.toLowerCase();
              if (persistAssets) await saveAsset(bytes, id);
              saved.set(entry, id);
            }
            ids.add(id);
          }
          attachImportedAssets(message, [...ids]);
        }
        const parsed = parseConversationGroups(item);
        if (parsed.error) throw new Error(parsed.error);
        for (const c of parsed.conversations) {
          const stable = row(item).id ?? row(item).uuid ?? row(item).conversation_id;
          const key =
            typeof stable === 'string' && stable ? c.key : c.key + ':' + input.name + ':' + index;
          if (keys.has(key))
            throw new ArchiveZipValidationError('Duplicate conversation ID in ZIP');
          keys.add(key);
          conversations.push({ ...c, key });
        }
      }
    }
    if (!conversations.length)
      throw new ArchiveZipValidationError('ZIP contains no supported conversations');
    for (const entry of assets) if (!saved.has(entry)) skipped.push(entry.fileName);
    return { provider, conversations, skipped };
  } finally {
    zip.close();
  }
}
