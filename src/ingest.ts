import { readdir, readFile } from 'fs/promises';
import { readExportZip } from './archive-zip.js';
import { decodeTranscript } from './agent-transcript.js';
import { join, relative, resolve } from 'path';
import { parseConversationGroups, detectProvider } from './parser.js';
import {
  AmbiguousRestoredSourceError,
  hasRestoredSources,
  resolveImportedSources,
  replaceImportedFiles,
  type ImportedFile,
} from './store.js';

interface DirEntry {
  readonly name: string;
  readonly relativePath: string;
  readonly fullPath: string;
}

const SKIP_FILES = new Set(
  [
    'users.json',
    'projects.json',
    'user.json',
    'message_feedback.json',
    'shared_conversations.json',
    'sora.json',
    'applet_access_history.json',
  ].map((n) => n.toLowerCase()),
);

// Name-level filter shared with watch mode (which only has a path, no dirent).
export const isExportFileName = (name: string): boolean => {
  const lowerName = name.toLowerCase();
  if (SKIP_FILES.has(lowerName)) return false;
  return (
    /\.(?:jsonl?|zip)$/.test(lowerName) || (!name.includes('.') && !/^file[-_]/.test(lowerName))
  );
};

const isPotentialExportFile = (entry: { name: string; isFile: () => boolean }): boolean => {
  return entry.isFile() && isExportFileName(entry.name);
};

const getCanonicalExportKey = (fileName: string): string => {
  const lower = fileName.replace(/\\/g, '/').toLowerCase();
  return lower.endsWith('.json') ? lower.slice(0, -5) : lower;
};

const collectExportEntries = async (
  folderPath: string,
  includeSkipped = false,
  signal?: AbortSignal,
): Promise<DirEntry[]> => {
  const entries: DirEntry[] = [];

  const walk = async (currentDir: string): Promise<void> => {
    signal?.throwIfAborted();
    const dirEntries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of dirEntries) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory() && entry.name !== '.assets') {
        await walk(fullPath);
      } else if (isPotentialExportFile(entry) || (includeSkipped && entry.isFile())) {
        entries.push({
          name: entry.name,
          relativePath: relative(folderPath, fullPath),
          fullPath,
        });
      }
    }
  };

  await walk(folderPath);
  return entries;
};

export const chooseExportFiles = (entries: DirEntry[]): string[] => {
  const byKey = new Map<string, DirEntry>();

  for (const entry of entries) {
    const key = getCanonicalExportKey(entry.relativePath || entry.name);
    const existing = byKey.get(key);
    const isJson = entry.name.toLowerCase().endsWith('.json');

    if (!existing || (isJson && !existing.name.toLowerCase().endsWith('.json'))) {
      byKey.set(key, entry);
    }
  }

  return [...byKey.values()].map((entry) => entry.fullPath);
};

export const listExportFiles = async (folderPath: string): Promise<string[]> => {
  const resolved = resolve(folderPath);
  const entries = await collectExportEntries(resolved);
  return chooseExportFiles(entries);
};

export async function listPreviewFiles(folderPath: string, signal: AbortSignal) {
  const entries = await collectExportEntries(resolve(folderPath), true, signal);
  const files = chooseExportFiles(entries.filter((entry) => isExportFileName(entry.name)));
  return { entries, files };
}

// A browser upload has a random temporary filename. Use its intended source
// name to choose the same decoder for a preview and the subsequent import.
export async function readImportFile(
  path: string,
  sourceName: string,
  signal?: AbortSignal,
  persistAssets = true,
): Promise<{
  provider: ReturnType<typeof detectProvider>;
  parsed: ReturnType<typeof parseConversationGroups>;
  ignoredEntries: string[];
}> {
  signal?.throwIfAborted();
  if (sourceName.toLowerCase().endsWith('.zip')) {
    const zip = await readExportZip(path, signal, persistAssets);
    return {
      provider: zip.provider,
      parsed: { conversations: zip.conversations },
      ignoredEntries: zip.skipped,
    };
  }
  const json = decodeTranscript(await readFile(path, { encoding: 'utf8', signal }));
  return {
    provider: detectProvider(json),
    parsed: parseConversationGroups(json),
    ignoredEntries: [],
  };
}

export interface ProgressEvent {
  readonly status: string;
  readonly phase?: string;
  readonly progressPercent?: number;
  readonly embeddingDone?: number;
  readonly embeddingTotal?: number;
  readonly totalFiles: number;
  readonly processedFiles: number;
  readonly currentFile?: string;
  readonly totalChunks: number;
  readonly totalTokens: number;
  readonly elapsedMs: number;
  readonly errorsCount?: number;
  readonly providers?: Record<string, number>;
}

export interface IngestResult {
  readonly conversations: number;
  readonly ingested: number;
  readonly totalTokens: number;
  readonly files: string[];
  readonly errors: string[];
  readonly skippedFiles?: readonly string[];
  readonly replacementSkipped?: boolean;
  readonly replacementBlocked?: string;
  readonly providers: Record<string, number>;
  readonly elapsedMs: number;
}

export interface IngestOptions {
  readonly expectedProvider?: 'codex' | 'claude-code';
  readonly validateFile?: (file: string) => Promise<void>;
  readonly clearFirst?: boolean;
  readonly onProgress?: (data: ProgressEvent) => void;
  readonly signal?: AbortSignal;
}

export const ingestFolder = async (
  collection: string,
  folderPath: string,
  opts: IngestOptions = {},
): Promise<IngestResult> => {
  const resolved = resolve(folderPath);
  opts.signal?.throwIfAborted();

  let entries: DirEntry[];
  try {
    entries = await collectExportEntries(resolved);
  } catch (e) {
    return {
      conversations: 0,
      ingested: 0,
      totalTokens: 0,
      files: [],
      errors: [`Folder error: ${(e as Error).message}`],
      providers: {},
      elapsedMs: 0,
    };
  }

  const files = chooseExportFiles(entries);

  return ingestFilesInternal(collection, files, opts, opts.clearFirst === true);
};

// Ingest an explicit list of export files (watch mode re-indexes just the
// files that changed). `clearFirst` is intentionally ignored here — clearing
// belongs to whole-folder ingests.
export const ingestFiles = async (
  collection: string,
  files: readonly string[],
  opts: IngestOptions = {},
): Promise<IngestResult> => ingestFilesInternal(collection, files, opts, false);

const ingestFilesInternal = async (
  collection: string,
  files: readonly string[],
  opts: IngestOptions,
  clearFirst: boolean,
): Promise<IngestResult> => {
  const { onProgress = () => {} } = opts;
  opts.signal?.throwIfAborted();
  const errors: string[] = [];
  const totalFiles = files.length;
  let processedFiles = 0;
  let totalChunks = 0;
  let totalTokens = 0;
  let totalConversations = 0;
  const ingestedFiles: string[] = [];
  const stagedFiles: ImportedFile[] = [];
  const ignoredEntries: string[] = [];
  const skippedFiles: string[] = [];
  const providers: Record<string, number> = {};
  const startTime = Date.now();

  onProgress({
    status: 'starting',
    totalFiles,
    processedFiles: 0,
    totalChunks: 0,
    totalTokens: 0,
    elapsedMs: 0,
  });

  const planTogether = !clearFirst && files.length > 1 && (await hasRestoredSources(collection));
  const stage = clearFirst || planTogether;
  const indexFile = async (imported: ImportedFile, fileIndex: number, plannedSource?: string) => {
    if (planTogether) await opts.validateFile?.(imported.sourceFile);
    const previousTokens = totalTokens;
    totalChunks += await replaceImportedFiles(collection, [imported], {
      signal: opts.signal,
      plannedSource,
      onEmbeddingProgress: (done, total, tokens) => {
        totalTokens = previousTokens + tokens;
        onProgress({
          status: 'progress',
          phase: 'embedding',
          totalFiles,
          processedFiles: fileIndex,
          currentFile: imported.sourceFile,
          totalChunks,
          totalTokens,
          elapsedMs: Date.now() - startTime,
          embeddingDone: done,
          embeddingTotal: total,
          progressPercent:
            (stage ? 20 : 0) +
            ((stage ? 75 : 95) * (fileIndex + done / Math.max(total, 1))) / Math.max(totalFiles, 1),
        });
      },
    });
    ingestedFiles.push(imported.sourceFile);
    totalConversations += imported.conversations.length;
  };

  for (const filePath of files) {
    opts.signal?.throwIfAborted();
    try {
      onProgress({
        status: 'progress',
        phase: 'reading',
        totalFiles,
        processedFiles,
        currentFile: filePath,
        totalChunks,
        totalTokens,
        elapsedMs: Date.now() - startTime,
        errorsCount: errors.length,
        providers,
      });

      await opts.validateFile?.(filePath);
      const {
        parsed,
        provider,
        ignoredEntries: ignored,
      } = await readImportFile(filePath, filePath, opts.signal);
      for (const name of ignored) ignoredEntries.push(name);
      opts.signal?.throwIfAborted();
      providers[provider] = (providers[provider] || 0) + 1;

      if (parsed.error) {
        errors.push(`${filePath}: ${parsed.error}`);
        processedFiles++;
        continue;
      }

      if (
        parsed.conversations.length === 0 ||
        (opts.expectedProvider && provider !== opts.expectedProvider)
      ) {
        skippedFiles.push(filePath);
        processedFiles++;
        continue;
      }

      onProgress({
        status: 'progress',
        phase: stage ? 'reading' : 'embedding',
        progressPercent: stage ? (20 * processedFiles) / Math.max(totalFiles, 1) : undefined,
        totalFiles,
        processedFiles,
        currentFile: filePath,
        totalChunks,
        totalTokens,
        elapsedMs: Date.now() - startTime,
        errorsCount: errors.length,
        providers,
      });

      const imported = { sourceFile: filePath, provider, conversations: parsed.conversations };
      if (stage) stagedFiles.push(imported);
      else await indexFile(imported, processedFiles);
    } catch (e) {
      if (opts.signal?.aborted) throw opts.signal.reason;
      errors.push(`${filePath}: ${(e as Error).message}`);
    }

    processedFiles++;
    onProgress({
      status: 'progress',
      phase: stage ? 'reading' : undefined,
      progressPercent: ((stage ? 20 : 95) * processedFiles) / Math.max(totalFiles, 1),
      totalFiles,
      processedFiles,
      currentFile: filePath,
      totalChunks,
      totalTokens,
      elapsedMs: Date.now() - startTime,
      errorsCount: errors.length,
      providers,
    });
  }

  if (planTogether) {
    // Preserve per-file error handling, but determine ambiguous source identities
    // using the whole batch before the first successful import creates a binding.
    const plan = await resolveImportedSources(collection, stagedFiles);
    for (const [index, file] of stagedFiles.entries()) {
      opts.signal?.throwIfAborted();
      try {
        await indexFile(file, index, plan[index]!.sourceFile);
      } catch (e) {
        if (opts.signal?.aborted) throw opts.signal.reason;
        errors.push(`${file.sourceFile}: ${(e as Error).message}`);
      }
    }
  }

  let replacementBlocked: string | undefined;
  let replacementSkipped =
    clearFirst && (errors.length > 0 || skippedFiles.length > 0 || stagedFiles.length === 0);
  if (clearFirst && !replacementSkipped) {
    try {
      totalChunks = await replaceImportedFiles(collection, stagedFiles, {
        clearFirst: true,
        signal: opts.signal,
        onEmbeddingProgress: (done, total, tokens) => {
          totalTokens = tokens;
          onProgress({
            status: 'progress',
            phase: 'embedding',
            totalFiles,
            processedFiles,
            totalChunks: done,
            totalTokens,
            elapsedMs: Date.now() - startTime,
            embeddingDone: done,
            embeddingTotal: total,
            progressPercent: 20 + (75 * done) / Math.max(total, 1),
          });
        },
      });
      ingestedFiles.push(...stagedFiles.map((file) => file.sourceFile));
      totalConversations = stagedFiles.reduce(
        (count, file) => count + file.conversations.length,
        0,
      );
    } catch (error) {
      if (opts.signal?.aborted) throw opts.signal.reason;
      if ((error as { status?: number }).status === 409) {
        replacementSkipped = true;
        replacementBlocked = (error as Error).message;
      }
      errors.push(`Collection replacement: ${(error as Error).message}`);
      if (error instanceof AmbiguousRestoredSourceError) replacementSkipped = true;
    }
  }

  return {
    ...(ignoredEntries.length ? { ignoredEntries } : {}),
    conversations: replacementSkipped ? 0 : totalConversations,
    ingested: totalChunks,
    totalTokens,
    files: ingestedFiles,
    errors,
    ...(skippedFiles.length ? { skippedFiles } : {}),
    ...(replacementSkipped ? { replacementSkipped: true } : {}),
    ...(replacementBlocked ? { replacementBlocked } : {}),
    providers,
    elapsedMs: Date.now() - startTime,
  };
};
