import { useState, useRef, useMemo, useCallback, useEffect } from 'react';
import type { FilePreview, IngestProgress, IngestStreamEvent, StatusMessage } from '../types';
import { Icons } from '../icons';
import { api } from '../api';
import { collLabel, fmtTime, isPotentialExport } from '../utils';
import { NewCollectionModal } from './NewCollectionModal';
import { CaptureBookmark } from './CaptureBookmark';
import { AgentSourcesPanel } from './AgentSourcesPanel';

function formatProgressStep(event: IngestStreamEvent): string {
  const total = event.totalFiles || 1;
  const done = event.processedFiles || 0;
  const phase = (event.phase || '').toLowerCase();

  if (phase === 'uploading') return `Uploading ${done} / ${total} files`;
  if (phase === 'reading') return `Reading ${done} / ${total} files`;
  if (phase === 'embedding')
    return event.embeddingTotal !== undefined
      ? `Embedding ${event.embeddingDone ?? 0} / ${event.embeddingTotal} chunks`
      : `Embedding ${done} / ${total} files`;
  if (event.status === 'starting') return `Starting 0 / ${total} files`;
  return `${done} / ${total} files`;
}

function progressFromEvent(event: IngestStreamEvent): IngestProgress {
  const total = event.totalFiles || 1;
  const done = event.processedFiles || 0;

  return {
    pct: Math.round(event.progressPercent ?? (done / total) * 100),
    step: formatProgressStep(event),
    chunks: event.totalChunks,
    time: event.elapsedMs,
    file: event.currentFile,
  };
}

function formatCompletedMessage(event: IngestStreamEvent): string {
  const result = event.result;
  if (result?.replacementBlocked) return result.replacementBlocked;
  if (result?.replacementSkipped && result.errors?.length)
    return 'Nothing was saved. The existing collection was kept. ' + result.errors[0];
  if (result?.replacementSkipped)
    return 'Nothing was saved. The existing collection was kept because the folder contains empty or invalid exports, or no conversations. Fix the exports and retry.';
  const fileCount = result?.files?.length ?? 0;
  const conversations = result?.conversations ?? fileCount;
  const errorCount = result?.errors?.length ?? 0;

  const summary = `Indexed ${conversations} conversations as ${result?.ingested ?? 0} chunks from ${fileCount} files in ${fmtTime(result?.elapsedMs ?? 0)}.`;
  return errorCount
    ? `${summary} ${errorCount} file${errorCount === 1 ? '' : 's'} failed.`
    : summary +
        (result?.ignoredEntries?.length
          ? ` Skipped ${result.ignoredEntries.length} unrelated ZIP entries: ${result.ignoredEntries.slice(0, 6).join(', ')}.`
          : '');
}

interface IndexingViewProps {
  readonly collections: readonly string[];
  readonly onRefresh: () => Promise<void>;
}

type RelativeFile = File & { readonly webkitRelativePath?: string };
type DragFileSystemEntry =
  | {
      readonly isFile: true;
      readonly isDirectory: false;
      readonly name: string;
      file: (success: (file: File) => void, failure: (error: DOMException) => void) => void;
    }
  | {
      readonly isFile: false;
      readonly isDirectory: true;
      readonly name: string;
      createReader: () => {
        readEntries: (
          success: (entries: DragFileSystemEntry[]) => void,
          failure: (error: DOMException) => void,
        ) => void;
      };
    };
type DataTransferItemWithEntry = DataTransferItem & {
  readonly webkitGetAsEntry?: () => unknown;
};

const relativePathOf = (file: RelativeFile): string => file.webkitRelativePath || file.name;

const withRelativePath = (file: File, relativePath: string): RelativeFile => {
  if ((file as RelativeFile).webkitRelativePath) return file as RelativeFile;
  try {
    Object.defineProperty(file, 'webkitRelativePath', {
      configurable: true,
      value: relativePath,
    });
  } catch {
    // Some browsers expose immutable File objects; the filename fallback still works.
  }
  return file as RelativeFile;
};

const readAllEntries = async (entry: Extract<DragFileSystemEntry, { isDirectory: true }>) => {
  const reader = entry.createReader();
  const all: DragFileSystemEntry[] = [];
  while (true) {
    const batch = await new Promise<DragFileSystemEntry[]>((resolve, reject) => {
      reader.readEntries(resolve, reject);
    });
    if (!batch.length) break;
    all.push(...batch);
  }
  return all;
};

const filesFromEntry = async (entry: DragFileSystemEntry, prefix = ''): Promise<RelativeFile[]> => {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => entry.file(resolve, reject));
    return [withRelativePath(file, `${prefix}${file.name}`)];
  }
  const children = await readAllEntries(entry);
  const nested = await Promise.all(
    children.map((child) => filesFromEntry(child, `${prefix}${entry.name}/`)),
  );
  return nested.flat();
};

export function IndexingView({ collections, onRefresh }: IndexingViewProps) {
  const [dragging, setDragging] = useState(false);
  const [path, setPath] = useState('');
  const [uploadFiles, setUploadFiles] = useState<RelativeFile[] | null>(null);
  const [pickedLabel, setPickedLabel] = useState('');
  const [visibleRows, setVisibleRows] = useState(60);
  const [previewPath, setPreviewPath] = useState('');
  const [previewRevision, setPreviewRevision] = useState(0);
  const [clearFirst, setClearFirst] = useState(false);
  const [targetColl, setTargetColl] = useState(collections.find((c) => c !== 'all') ?? 'chunks');
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<IngestProgress | null>(null);
  const [statusMsg, setStatusMsg] = useState<StatusMessage | null>(null);
  const [preview, setPreview] = useState<FilePreview[] | null>(null);
  const [newCollOpen, setNewCollOpen] = useState(false);
  const [copied, setCopied] = useState('');
  const pickerRef = useRef<HTMLInputElement>(null);
  const indexingController = useRef<AbortController | null>(null);

  const copyScript = useCallback(async (file: string) => {
    try {
      const res = await fetch(`/scripts/${file}`);
      if (!res.ok) throw new Error('not found');
      await navigator.clipboard.writeText(await res.text());
      setCopied(file);
      setTimeout(() => setCopied(''), 2500);
    } catch {
      setStatusMsg({ type: 'err', text: `Could not copy script — open scripts/${file} manually.` });
    }
  }, []);

  const supported = useMemo(
    () => (uploadFiles ? uploadFiles.filter((f) => isPotentialExport(relativePathOf(f))) : []),
    [uploadFiles],
  );

  const applyPickedFiles = useCallback((files: readonly RelativeFile[]) => {
    if (!files.length) return;

    setPath('');
    setPreviewPath('');
    setPreview(null);
    setUploadFiles([...files]);
  }, []);

  const onPickFolder = useCallback(() => {
    const files = pickerRef.current?.files;
    if (!files?.length) return;
    applyPickedFiles(Array.from(files) as RelativeFile[]);
  }, [applyPickedFiles]);

  const onDropFiles = useCallback(
    async (dataTransfer: DataTransfer) => {
      try {
        const entries = Array.from(dataTransfer.items)
          .map(
            (item) =>
              (item as DataTransferItemWithEntry).webkitGetAsEntry?.() as
                DragFileSystemEntry | null | undefined,
          )
          .filter((entry): entry is DragFileSystemEntry => !!entry);
        const files = entries.length
          ? (await Promise.all(entries.map((entry) => filesFromEntry(entry)))).flat()
          : (Array.from(dataTransfer.files) as RelativeFile[]);
        if (!files.length) {
          setPickedLabel('Drop did not include readable files. Use Choose folder instead.');
          return;
        }
        applyPickedFiles(files);
      } catch (e) {
        setPickedLabel(`Drop failed: ${e instanceof Error ? e.message : 'Unknown error'}`);
      }
    },
    [applyPickedFiles],
  );

  const firstPath = uploadFiles?.length ? relativePathOf(uploadFiles[0]!).replace(/\\/g, '/') : '';
  const uploadCollection =
    targetColl === 'chunks' && firstPath.includes('/') ? firstPath.split('/')[0]! : targetColl;
  useEffect(() => {
    if (!uploadFiles && !previewPath) return;
    const controller = new AbortController();
    async function inspect() {
      setVisibleRows(60);
      setPickedLabel('Checking exports…');
      setPreview(null);
      try {
        const skipped = (uploadFiles ?? [])
          .filter((file) => !isPotentialExport(relativePathOf(file)))
          .map((file) => ({
            name: relativePathOf(file),
            status: 'skipped' as const,
            conversations: 0,
            reason: 'Unsupported file or account metadata.',
          }));
        const entries = uploadFiles
          ? supported.length
            ? (await api.previewUpload(supported, uploadCollection, controller.signal, clearFirst))
                .entries
            : []
          : (await api.ingestPreview(previewPath, targetColl, controller.signal, clearFirst))
              .entries;
        if (controller.signal.aborted) return;
        setPreview([...entries, ...skipped]);
        const total = entries.length + skipped.length;
        setPickedLabel(`${total} file${total === 1 ? '' : 's'} checked`);
      } catch (e) {
        if (!controller.signal.aborted)
          setPickedLabel(`Preview failed: ${e instanceof Error ? e.message : 'Unknown error'}`);
      }
    }
    void inspect();
    return () => controller.abort();
  }, [
    uploadFiles,
    supported,
    previewPath,
    previewRevision,
    targetColl,
    uploadCollection,
    clearFirst,
  ]);

  const onUsePath = () => {
    setUploadFiles(null);
    setPreviewPath(path.trim());
    setPreviewRevision((n) => n + 1);
  };

  const doIndex = useCallback(async () => {
    const useUpload = uploadFiles && supported.length > 0;
    const coll = useUpload ? uploadCollection : targetColl;
    if (!useUpload && !path.trim()) {
      setStatusMsg({ type: 'err', text: 'Choose a folder or enter a path.' });
      return;
    }

    setRunning(true);
    setProgress({ pct: 0, step: 'Starting…' });
    setStatusMsg(null);
    const controller = new AbortController();
    indexingController.current = controller;

    const onProgress = (event: IngestStreamEvent) => {
      if (event.status === 'completed') {
        setPreviewRevision((n) => n + 1);
        setStatusMsg({
          type: event.result?.errors?.length || event.result?.replacementSkipped ? 'err' : 'info',
          text: formatCompletedMessage(event),
        });
        return;
      }
      if (event.status === 'error') {
        setStatusMsg({ type: 'err', text: `Error: ${event.error ?? 'Unknown'}` });
        return;
      }

      setProgress(progressFromEvent(event));
    };

    try {
      if (useUpload) {
        await api.ingestUploadProgress(supported, coll, clearFirst, onProgress, controller.signal);
      } else {
        await api.ingestPathProgress(path, coll, clearFirst, onProgress, controller.signal);
      }
    } catch (e) {
      if (controller.signal.aborted) {
        setStatusMsg({ type: 'info', text: 'Indexing stopped. Completed files remain indexed.' });
      } else {
        setStatusMsg({ type: 'err', text: `Error: ${e instanceof Error ? e.message : 'Unknown'}` });
      }
    } finally {
      if (indexingController.current === controller) indexingController.current = null;
      setRunning(false);
      setProgress(null);
      void onRefresh();
    }
  }, [uploadFiles, supported, targetColl, uploadCollection, path, clearFirst, onRefresh]);

  const realCollections = collections.filter((c) => c !== 'all');

  return (
    <div className="view">
      <div className="section-h">
        <h2>Index a folder</h2>
        <span className="desc">
          Local parse → chunk → embed → write to LanceDB. Your chat data stays on this machine.
        </span>
      </div>

      <AgentSourcesPanel onRefresh={onRefresh} />
      <details className="panel" style={{ marginBottom: 16 }}>
        <summary
          style={{ cursor: 'pointer', padding: '12px 14px', fontWeight: 500, listStyle: 'revert' }}
        >
          {Icons.info} Where to get your data (export guides)
        </summary>
        <div
          style={{
            padding: '4px 14px 16px',
            fontSize: 13,
            color: 'var(--text-2)',
            display: 'grid',
            gap: 16,
          }}
        >
          <div>
            <b style={{ color: 'var(--text-1)' }}>OpenRouter</b> — no built-in export. Run a
            browser-console script for a batch export, or save individual chats with the bookmark:
            <CaptureBookmark />
            <ol style={{ margin: '6px 0', paddingLeft: 20, lineHeight: 1.7 }}>
              <li>Open openrouter.ai signed in, with your chat list visible.</li>
              <li>
                Open DevTools → Console (<kbd>F12</kbd>).
              </li>
              <li>Copy a script below, paste into the console, press Enter.</li>
              <li>Allow “multiple downloads” if asked; then index the folder here.</li>
            </ol>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                className="btn sm"
                onClick={() => void copyScript('openrouter-export-all.js')}
              >
                {Icons.copy}{' '}
                {copied === 'openrouter-export-all.js'
                  ? 'Copied!'
                  : 'Copy “export all chats” script'}
              </button>
              <button
                className="btn sm"
                onClick={() => void copyScript('openrouter-export-browser.js')}
              >
                {Icons.copy}{' '}
                {copied === 'openrouter-export-browser.js'
                  ? 'Copied!'
                  : 'Copy “single chat” script'}
              </button>
            </div>
          </div>

          <div>
            <b style={{ color: 'var(--text-1)' }}>LM Studio</b> — point at its local conversation
            folder (paste into “paste path” below):
            <ul style={{ margin: '6px 0', paddingLeft: 20, lineHeight: 1.8 }}>
              <li>
                Windows: <code>%USERPROFILE%\.lmstudio\conversations\</code>
              </li>
              <li>
                macOS / Linux: <code>~/.lmstudio/conversations/</code>
              </li>
              <li>
                Older builds: <code>~/.cache/lm-studio/conversations/</code>
              </li>
            </ul>
          </div>

          <div>
            <b style={{ color: 'var(--text-1)' }}>Google AI Studio</b> — download your Google Drive
            “Google AI Studio” folder, unzip it, and index that folder (files may have no extension
            — that’s fine). Text chats and Imagen prompt histories are supported.
          </div>

          <div>
            <b style={{ color: 'var(--text-1)' }}>ChatGPT / Claude</b> — use the app’s official data
            export, then index the <code>conversations.json</code> it produces.
          </div>
        </div>
      </details>

      <div
        className="drop-zone"
        data-dragging={dragging}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void onDropFiles(e.dataTransfer);
        }}
      >
        <div className="ico-big">{Icons.folder}</div>
        <h3>Drop a folder of exports here</h3>
        <p>
          Supported: Google AI Studio, OpenRouter, ChatGPT/OpenAI, Claude/Anthropic, LM Studio, and
          Grok JSON exports, ChatGPT and Claude ZIPs, and Codex and Claude Code JSONL sessions.
          Subfolders are recursed; account metadata files are skipped automatically.
        </p>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <input
            id="folderFileInput"
            ref={pickerRef}
            type="file"
            style={{ display: 'none' }}
            {...({
              webkitdirectory: '',
              directory: '',
            } as React.InputHTMLAttributes<HTMLInputElement>)}
            multiple
            onChange={onPickFolder}
          />
          <button className="btn primary" onClick={() => pickerRef.current?.click()}>
            {Icons.folder} Choose folder
          </button>
          <label className="btn">
            Choose exports
            <input
              aria-label="Choose export files"
              type="file"
              accept=".zip,.json,.jsonl"
              multiple
              hidden
              onChange={(e) => {
                applyPickedFiles(Array.from(e.target.files ?? []));
                e.target.value = '';
              }}
            />
          </label>
          {pickedLabel && (
            <span
              id="folderChosenLabel"
              className="mono"
              style={{ fontSize: 12, color: 'var(--text-2)' }}
            >
              {pickedLabel}
            </span>
          )}
        </div>
        <div style={{ fontSize: 11, color: 'var(--text-3)', margin: '4px 0' }}>or paste path</div>
        <div className="path-input">
          <input
            type="text"
            value={path}
            onChange={(e) => {
              setPath(e.target.value);
              setPreviewPath('');
              setUploadFiles(null);
              setPreview(null);
              setPickedLabel('');
            }}
            placeholder="/absolute/path/to/exports"
          />
          <button className="btn" onClick={onUsePath} disabled={!path}>
            {Icons.arrowRight} Use path
          </button>
        </div>
      </div>

      <div className="ingest-options">
        <label style={{ color: 'var(--text-3)' }}>Target collection</label>
        <select
          id="targetCollectionSelect"
          value={targetColl}
          onChange={(e) => setTargetColl(e.target.value)}
          className="btn sm"
          style={{ padding: '0 8px', background: 'var(--bg-2)' }}
        >
          {realCollections.map((c) => (
            <option key={c} value={c}>
              {collLabel(c)}
            </option>
          ))}
        </select>
        <button
          id="newCollectionBtnIndexing"
          className="btn sm"
          onClick={() => setNewCollOpen(true)}
          title="Create a new collection"
        >
          {Icons.plus} New
        </button>
        <label>
          <input
            type="checkbox"
            checked={clearFirst}
            onChange={(e) => setClearFirst(e.target.checked)}
          />{' '}
          Clear collection first
        </label>
        <button id="ingestBtn" className="btn primary" onClick={doIndex} disabled={running}>
          {Icons.zap} {running ? 'Indexing…' : 'Index folder'}
        </button>
        {running && (
          <button
            id="stopIngestBtn"
            className="btn danger"
            onClick={() => indexingController.current?.abort()}
          >
            Stop indexing
          </button>
        )}
      </div>

      {preview && preview.length > 0 && (
        <div className="panel">
          <div className="panel-head">
            <h3>Ingest preview</h3>
            <span className="sub">
              {preview.reduce((sum, f) => sum + f.conversations, 0)} conversations ·{' '}
              {preview.filter((f) => f.status === 'new').length} new files ·{' '}
              {preview.filter((f) => f.status === 'reindex').length} to re-index
            </span>
          </div>
          <div style={{ maxHeight: 260, overflow: 'auto' }}>
            {preview.slice(0, visibleRows).map((f, i) => (
              <div
                key={i}
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
                  alignItems: 'center',
                  gap: 8,
                  padding: '6px 14px',
                  borderBottom: '1px solid var(--border-0)',
                  fontSize: 12,
                }}
              >
                <span title={f.name} style={{ overflowWrap: 'anywhere' }}>
                  {f.name}
                </span>
                <span style={{ overflowWrap: 'anywhere', fontSize: 'var(--fs-meta)' }}>
                  {f.status === 'new'
                    ? 'New'
                    : f.status === 'reindex'
                      ? 'Re-index'
                      : f.status === 'invalid'
                        ? 'Invalid'
                        : 'Skipped'}
                  {f.provider && f.provider !== 'unknown' && ` · ${f.provider}`}
                  {(f.status === 'new' || f.status === 'reindex') &&
                    ` · ${f.conversations} conversation${f.conversations === 1 ? '' : 's'}`}
                  {f.reason && ` · ${f.reason}`}
                  {!!f.skippedEntries && ` · ${f.skippedEntries} ZIP entries skipped`}
                </span>
              </div>
            ))}
            {preview.length > visibleRows && (
              <button className="btn sm" onClick={() => setVisibleRows((n) => n + 60)}>
                Show more files ({preview.length - visibleRows} remaining)
              </button>
            )}
          </div>
        </div>
      )}

      {progress && (
        <div className="progress-panel">
          <div className="progress-head">
            <span className="step">
              <b>{progress.step}</b>
            </span>
            <span className="pct">{progress.pct}%</span>
          </div>
          <div className="progress-bar-new">
            <i style={{ width: `${progress.pct}%` }} />
          </div>
          {progress.chunks != null && (
            <div className="progress-details-new">
              Chunks: <strong>{progress.chunks.toLocaleString()}</strong>
              <span style={{ color: 'var(--text-4)' }}>·</span>
              Time: <strong>{fmtTime(progress.time ?? 0)}</strong>
            </div>
          )}
          {progress.file && (
            <div className="progress-file">{progress.file.replace(/^.*[\\/]/, '')}</div>
          )}
        </div>
      )}

      {statusMsg && (
        <div id="ingestStatus" className={`banner ${statusMsg.type}`}>
          <span className="ico">{statusMsg.type === 'err' ? Icons.warn : Icons.check}</span>
          <div className="grow">{statusMsg.text}</div>
        </div>
      )}

      {newCollOpen && (
        <NewCollectionModal
          open
          onClose={() => setNewCollOpen(false)}
          onCreated={(name) => {
            setTargetColl(name);
            void onRefresh();
          }}
        />
      )}
    </div>
  );
}
