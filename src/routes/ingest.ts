import { Router, type RequestHandler, type ErrorRequestHandler } from 'express';
import { ArchiveZipValidationError } from '../archive-zip.js';
import multer from 'multer';
import { join, basename, dirname, normalize, resolve, relative, isAbsolute } from 'path';
import { existsSync, mkdirSync } from 'fs';
import { copyFile, mkdir, mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID, createHash } from 'crypto';
import { readFile } from 'node:fs/promises';
import { requireLoopback } from './loopback.js';
import { parseConversationGroups } from '../parser.js';
import {
  AmbiguousRestoredSourceError,
  listImportSourceFiles,
  replaceImportedFiles,
  resolveImportedSources,
  type ImportedFile,
} from '../store.js';
import { dataPath } from '../paths.js';
import {
  chooseExportFiles,
  ingestFolder,
  isExportFileName,
  listExportFiles,
  listPreviewFiles,
  readImportFile,
} from '../ingest.js';
import {
  ValidationError,
  normalizeCollectionName,
  normalizeCollectionSelector,
  normalizeBoolean,
} from '../validation.js';

import { abortOnDisconnect, isAbortError } from './stream-abort.js';

const router = Router();

const UPLOADS_DIR = process.env.UPLOADS_DIR || dataPath('uploads');
const INCOMING_DIR = join(UPLOADS_DIR, '.incoming');
const MAX_UPLOAD_SIZE = 500 * 1024 * 1024; // 500 MB
const MAX_UPLOAD_FILES = 1000;

const uploadLimits = {
  fileSize: MAX_UPLOAD_SIZE,
  files: MAX_UPLOAD_FILES,
  fields: 10,
  parts: MAX_UPLOAD_FILES + 10,
  fieldNameSize: 4096,
};

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => {
      mkdirSync(INCOMING_DIR, { recursive: true });
      callback(null, INCOMING_DIR);
    },
    filename: (_req, _file, callback) => callback(null, randomUUID()),
  }),
  limits: uploadLimits,
});

const tryNormalizeCollectionName = (value: unknown): string => {
  try {
    return normalizeCollectionName(value);
  } catch {
    return '';
  }
};

const safeUploadRelativePath = (rawPath: string): string | null => {
  const normalized = normalize(String(rawPath || '').replace(/\\/g, '/'));
  if (!normalized || isAbsolute(normalized) || normalized.startsWith('..')) return null;
  return normalized;
};

const isInsideDirectory = (parentDir: string, childPath: string): boolean => {
  const parent = resolve(parentDir);
  const child = resolve(childPath);
  const rel = relative(parent, child);
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
};

const getUploadedFiles = (files: unknown): Express.Multer.File[] => {
  return Array.isArray(files) ? (files as Express.Multer.File[]) : [];
};

const cleanupUploadedTemps = async (files: readonly Express.Multer.File[]): Promise<void> => {
  await Promise.all(
    files.map((file) => (file.path ? rm(file.path, { force: true }) : Promise.resolve())),
  );
};

const getUploadTarget = (
  files: readonly Express.Multer.File[],
  requestedCollection: string,
): {
  collectionName: string;
  targetDir: string;
} => {
  const firstPath = (files[0]?.fieldname ?? '').replace(/\\/g, '/');
  const topDir = firstPath.split('/').filter(Boolean)[0];
  const collectionName =
    requestedCollection || tryNormalizeCollectionName(topDir || 'upload') || 'upload';

  return {
    collectionName,
    targetDir: join(UPLOADS_DIR, collectionName),
  };
};

const uploadRelativePath = (fieldname: string): { rel: string; relativePath: string | null } => {
  const rel = fieldname.replace(/\\/g, '/');
  const parts = rel.split('/').filter(Boolean);
  const pathInsideFolder = parts.length > 1 ? join(...parts.slice(1)) : parts[0];

  return {
    rel,
    relativePath: safeUploadRelativePath(pathInsideFolder ?? ''),
  };
};

const ensureUploadTarget = async (targetDir: string): Promise<void> => {
  if (!existsSync(UPLOADS_DIR)) await mkdir(UPLOADS_DIR, { recursive: true });
  if (!existsSync(targetDir)) await mkdir(targetDir, { recursive: true });
};

const persistUploadedFiles = async (
  files: readonly Express.Multer.File[],
  targetDir: string,
  onFile?: (processedFiles: number, relativePath: string) => void,
): Promise<{ ok: true } | { ok: false; error: string }> => {
  await ensureUploadTarget(targetDir);

  for (const [index, file] of files.entries()) {
    const { rel, relativePath } = uploadRelativePath(file.fieldname);
    if (!relativePath) {
      return { ok: false, error: `Unsafe upload path: ${rel}` };
    }

    const outPath = join(targetDir, relativePath);
    if (!isInsideDirectory(targetDir, outPath)) {
      return { ok: false, error: `Upload path escapes target directory: ${rel}` };
    }

    const outDir = dirname(outPath);
    if (!existsSync(outDir)) await mkdir(outDir, { recursive: true });
    await copyFile(file.path, outPath);
    onFile?.(index + 1, relativePath);
  }

  return { ok: true };
};

const writeEvent = (res: import('express').Response, payload: unknown): void => {
  if (res.destroyed || res.writableEnded) return;
  res.write(`${JSON.stringify(payload)}\n`);
};

const canonicalSourcePath = (filePath: string): string => {
  const canonical = resolve(filePath).replace(/\\/g, '/');
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
};

// Explicit Host/Origin checks run app-wide. A browser can omit Origin on GET,
// so also check the browser's site metadata before reading a preview.
const requireLocalPreview: RequestHandler = (req, res, next) => {
  const site = req.get('Sec-Fetch-Site');
  const referer = req.get('Referer');
  let allowed = !site || site === 'same-origin' || site === 'none';
  if (!site && referer) {
    try {
      allowed = new URL(referer).origin === req.protocol + '://' + req.get('Host');
    } catch {
      allowed = false;
    }
  }
  if (!allowed || req.get('Sec-Fetch-Mode') === 'no-cors') {
    res.status(403).json({ error: 'Reading a folder on this computer requires a local request.' });
    return;
  }
  next();
};

function previewReadError(error: unknown, sourceFile: string): string {
  if (error instanceof ArchiveZipValidationError) return error.message;
  if (error instanceof SyntaxError) return 'Invalid JSON in archive.';
  if (error instanceof Error && error.message === 'Invalid JSON') return 'Invalid JSON';
  return sourceFile.toLowerCase().endsWith('.zip')
    ? 'Could not read the ZIP archive.'
    : 'Could not read this file.';
}

interface PreviewInput {
  name: string;
  path: string;
  sourceFile: string;
}

async function previewFiles(
  inputs: PreviewInput[],
  selected: Set<string>,
  collection: string,
  clearFirst: boolean,
  signal: AbortSignal,
) {
  const sources = collection === 'all' ? [] : await listImportSourceFiles(collection);
  const known = new Set(sources.map(canonicalSourcePath));
  const checkRestored = sources.some((source) => source.startsWith('archive://'));
  const candidates: ImportedFile[] = [];
  const candidateEntries: { status: string }[] = [];
  const entries = [];
  for (const { name, path, sourceFile } of inputs) {
    signal.throwIfAborted();
    if (!selected.has(path)) {
      entries.push({
        name,
        status: 'skipped',
        conversations: 0,
        reason: isExportFileName(basename(sourceFile))
          ? 'Superseded by another selected copy.'
          : 'Unsupported file or account metadata.',
      });
      continue;
    }
    try {
      const { parsed, provider, ignoredEntries } = await readImportFile(
        path,
        sourceFile,
        signal,
        false,
      );
      const conversations = parsed.conversations.length;
      const status =
        parsed.error || !conversations
          ? 'skipped'
          : known.has(canonicalSourcePath(sourceFile))
            ? 'reindex'
            : 'new';
      const reason = parsed.error?.startsWith('Invalid JSON:')
        ? 'Invalid JSON'
        : parsed.error || (!conversations ? 'No readable conversations.' : undefined);
      const entry = {
        name,
        status,
        conversations,
        provider,
        reason,
        skippedEntries: ignoredEntries.length,
      };
      entries.push(entry);
      if (checkRestored && !parsed.error && conversations) {
        candidates.push({ sourceFile, provider, conversations: parsed.conversations });
        candidateEntries.push(entry);
      }
    } catch (error) {
      signal.throwIfAborted();
      entries.push({
        name,
        status: 'invalid',
        conversations: 0,
        reason: previewReadError(error, sourceFile),
      });
    }
  }
  // Match the whole batch, as ingest does. Two copies of a moved export can
  // be ambiguous even when each looks like a unique match on its own.
  if (candidates.length) {
    signal.throwIfAborted();
    const resolved = await resolveImportedSources(collection, candidates, clearFirst);
    for (const [i, file] of resolved.entries()) {
      const original = candidates[i]!;
      if (file.sourceFile !== original.sourceFile) {
        candidateEntries[i]!.status = 'reindex';
        known.add(canonicalSourcePath(original.sourceFile));
      }
    }
  }
  return { entries, known };
}

router.get('/api/ingest-preview', requireLoopback, requireLocalPreview, async (req, res) => {
  const folderPath = req.query.folderPath;
  let collection: string;
  let clearFirst: boolean;
  try {
    collection = normalizeCollectionSelector(req.query.collection);
    clearFirst = normalizeBoolean(req.query.clearFirst, { field: 'clearFirst' });
  } catch (e) {
    if (e instanceof ValidationError) {
      return res.status(400).json({ error: e.message, field: e.field });
    }
    throw e;
  }

  if (!folderPath || typeof folderPath !== 'string' || folderPath.trim().length === 0) {
    return res.status(400).json({ error: 'Missing folderPath' });
  }
  if ((folderPath as string).length > 4096) {
    return res.status(400).json({ error: 'folderPath too long' });
  }

  try {
    const { signal } = abortOnDisconnect(req, res);
    const { files, entries: folderEntries } = await listPreviewFiles(folderPath, signal);
    const inputs = folderEntries.map(({ relativePath, fullPath }) => ({
      name: relativePath,
      path: fullPath,
      sourceFile: fullPath,
    }));
    const { entries, known } = await previewFiles(
      inputs,
      new Set(files),
      collection,
      clearFirst,
      signal,
    );
    const duplicates = files
      .map((sourceFile) => ({
        sourceFile,
        name: basename(sourceFile),
        canonicalPath: canonicalSourcePath(sourceFile),
      }))
      .filter((file) => known.has(file.canonicalPath));
    res.json({ collection, files, duplicates, entries });
  } catch (e) {
    if (e instanceof AmbiguousRestoredSourceError)
      return res.status(409).json({ error: e.message });
    if (!isAbortError(e) && !res.destroyed)
      res
        .status(500)
        .json({ error: 'Could not inspect this folder. Check its location and read permissions.' });
  }
});

router.post(
  '/api/ingest-preview-upload',
  requireLoopback,
  requireLocalPreview,
  async (req, res) => {
    const signal = abortOnDisconnect(req, res).signal;
    const staging = await mkdtemp(join(tmpdir(), 'threadshelf-preview-'));
    try {
      const receive = multer({ dest: staging, limits: uploadLimits }).any();
      await new Promise<void>((done, fail) =>
        receive(req, res, (error) => (error ? fail(error) : done())),
      );
      const files = getUploadedFiles(req.files);
      if (!files.length) return res.status(400).json({ error: 'No files uploaded.' });
      const { collectionName, targetDir } = getUploadTarget(
        files,
        tryNormalizeCollectionName(req.body?.collectionName),
      );
      const clearFirst = normalizeBoolean(req.body?.clearFirst, { field: 'clearFirst' });
      const inputs: PreviewInput[] = [];
      // The upload route overwrites matching paths, then indexes the whole collection folder.
      // Model that view in memory without touching the actual upload destinations.
      const committed = existsSync(targetDir) ? await listExportFiles(targetDir) : [];
      const byDestination = new Map<string, PreviewInput>();
      for (const sourceFile of committed) {
        byDestination.set(canonicalSourcePath(sourceFile), {
          name: relative(targetDir, sourceFile),
          path: sourceFile,
          sourceFile,
        });
      }
      for (const file of files) {
        const { rel, relativePath } = uploadRelativePath(file.fieldname);
        if (!relativePath || !isInsideDirectory(targetDir, join(targetDir, relativePath)))
          return res.status(400).json({ error: 'Unsafe upload path.' });
        const sourceFile = join(targetDir, relativePath);
        const item = { name: rel, path: file.path, sourceFile };
        inputs.push(item);
        byDestination.set(canonicalSourcePath(sourceFile), item);
      }
      const candidates = [...byDestination.values()].filter((item) =>
        isExportFileName(basename(item.sourceFile)),
      );
      const selected = new Set(
        chooseExportFiles(
          candidates.map((item) => ({
            name: basename(item.sourceFile),
            relativePath: relative(targetDir, item.sourceFile),
            fullPath: item.path,
          })),
        ),
      );
      inputs.push(...candidates.filter((item) => item.path === item.sourceFile));
      res.json({
        collection: collectionName,
        entries: (await previewFiles(inputs, selected, collectionName, clearFirst, signal)).entries,
      });
    } catch (error) {
      if (error instanceof AmbiguousRestoredSourceError)
        return res.status(409).json({ error: error.message });
      if (error instanceof ValidationError) return res.status(400).json({ error: error.message });
      throw error;
    } finally {
      await rm(staging, { recursive: true, force: true, maxRetries: 3 });
    }
  },
);

// Staging and cleanup can also fail outside the per-file parser. Keep those
// filesystem errors out of the default HTTP error response.
const previewUploadError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (!res.destroyed) {
    if (error instanceof multer.MulterError) res.status(400).json({ error: error.message });
    else res.status(500).json({ error: 'Could not inspect the uploaded files.' });
  }
};
router.use('/api/ingest-preview-upload', previewUploadError);

router.post('/api/ingest-capture', requireLoopback, upload.single('file'), async (req, res) => {
  const file = req.file;
  if (!file) return res.status(400).json({ error: 'Expected a captured conversation' });
  try {
    if (file.size > 16 * 1024 * 1024)
      return res.status(413).json({ error: 'Captured conversation exceeds 16 MiB' });
    let data;
    let url;
    try {
      data = JSON.parse(await readFile(file.path, 'utf8'));
      url = new URL(data.sourceUrl);
    } catch {
      return res.status(400).json({ error: 'Invalid capture' });
    }
    const room = url.searchParams.get('room');
    if (url.origin !== 'https://openrouter.ai' || !room || data.platform !== 'openrouter')
      return res.status(400).json({ error: 'Expected an OpenRouter chat' });
    const parsed = parseConversationGroups(data);
    if (
      parsed.error ||
      parsed.conversations.length !== 1 ||
      !parsed.conversations[0]!.key.startsWith('openrouter:')
    )
      return res.status(400).json({ error: 'No readable OpenRouter conversation' });
    const sourceFile = 'capture://openrouter/' + createHash('sha256').update(room).digest('hex');
    await replaceImportedFiles(
      'openrouter',
      [{ sourceFile, provider: 'openrouter', conversations: parsed.conversations }],
      { signal: abortOnDisconnect(req, res).signal, requireFullCapture: true },
    );
    res.json({ saved: true });
  } finally {
    await cleanupUploadedTemps([file]);
  }
});

router.post('/api/ingest-upload', upload.any(), async (req, res) => {
  const files = getUploadedFiles(req.files);
  let clearFirst: boolean;
  try {
    clearFirst = normalizeBoolean(req.body?.clearFirst, { field: 'clearFirst' });
  } catch (e) {
    await cleanupUploadedTemps(files);
    if (e instanceof ValidationError) {
      return res.status(400).json({ error: e.message, field: e.field });
    }
    throw e;
  }

  if (files.length === 0) {
    return res
      .status(400)
      .json({ error: 'No files uploaded. Choose a folder with JSON export files.' });
  }

  const requestedCollection = tryNormalizeCollectionName(req.body?.collectionName);
  const { collectionName, targetDir } = getUploadTarget(files, requestedCollection);

  try {
    const persisted = await persistUploadedFiles(files, targetDir);
    if (!persisted.ok) {
      return res.status(400).json({ status: 'error', error: persisted.error });
    }

    const result = await ingestFolder(collectionName, targetDir, { clearFirst });
    res.json({ status: 'completed', result, collectionName });
  } catch (e) {
    console.error('[/api/ingest-upload]', e);
    res.status(500).json({ status: 'error', error: (e as Error).message });
  } finally {
    await cleanupUploadedTemps(files);
  }
});

router.post('/api/ingest-upload-progress', upload.any(), async (req, res) => {
  const files = getUploadedFiles(req.files);
  let clearFirst: boolean;
  try {
    clearFirst = normalizeBoolean(req.body?.clearFirst, { field: 'clearFirst' });
  } catch (e) {
    await cleanupUploadedTemps(files);
    if (e instanceof ValidationError) {
      return res.status(400).json({ error: e.message, field: e.field });
    }
    throw e;
  }
  const requestedCollection = tryNormalizeCollectionName(req.body?.collectionName);

  if (!files.length) {
    return res.status(400).json({ status: 'error', error: 'No files uploaded' });
  }

  const { collectionName, targetDir } = getUploadTarget(files, requestedCollection);

  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  const controller = abortOnDisconnect(req, res, 'Indexing stopped');

  try {
    writeEvent(res, {
      status: 'starting',
      phase: 'uploading',
      totalFiles: files.length,
      processedFiles: 0,
      totalChunks: 0,
      totalTokens: 0,
      elapsedMs: 0,
    });

    const persisted = await persistUploadedFiles(
      files,
      targetDir,
      (processedFiles, relativePath) => {
        writeEvent(res, {
          status: 'progress',
          phase: 'uploading',
          totalFiles: files.length,
          processedFiles,
          currentFile: relativePath,
          totalChunks: 0,
          totalTokens: 0,
          elapsedMs: 0,
        });
      },
    );
    if (!persisted.ok) {
      writeEvent(res, { status: 'error', error: persisted.error });
      return;
    }

    const onProgress = (data: unknown) => writeEvent(res, data);
    const result = await ingestFolder(collectionName, targetDir, {
      clearFirst,
      onProgress,
      signal: controller.signal,
    });
    writeEvent(res, { status: 'completed', result, collectionName });
  } catch (e) {
    if (!isAbortError(e)) {
      console.error('[/api/ingest-upload-progress]', e);
      writeEvent(res, { status: 'error', error: (e as Error).message });
    }
  } finally {
    await cleanupUploadedTemps(files);
    res.end();
  }
});

router.post('/api/ingest-progress', requireLoopback, requireLocalPreview, async (req, res) => {
  const folderPath = req.body?.folderPath;
  let clearFirst: boolean;
  try {
    clearFirst = normalizeBoolean(req.body?.clearFirst, { field: 'clearFirst' });
  } catch (e) {
    if (e instanceof ValidationError) {
      return res.status(400).json({ error: e.message, field: e.field });
    }
    throw e;
  }

  if (!folderPath || typeof folderPath !== 'string') {
    return res.status(400).json({ error: 'Missing folderPath' });
  }
  if (folderPath.length > 4096 || folderPath.includes('\0')) {
    return res.status(400).json({ error: 'Invalid folderPath' });
  }

  const collectionName =
    tryNormalizeCollectionName(req.body?.collection) ||
    tryNormalizeCollectionName(basename(folderPath)) ||
    'chunks';

  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  const controller = abortOnDisconnect(req, res, 'Indexing stopped');

  const onProgress = (data: unknown) => {
    res.write(`${JSON.stringify(data)}\n`);
  };

  try {
    const result = await ingestFolder(collectionName, folderPath, {
      clearFirst,
      onProgress,
      signal: controller.signal,
    });
    res.write(`${JSON.stringify({ status: 'completed', result })}\n`);
  } catch (e) {
    if (!isAbortError(e)) {
      console.error('[/api/ingest-progress]', e);
      writeEvent(res, { status: 'error', error: (e as Error).message });
    }
  } finally {
    res.end();
  }
});

export default router;
