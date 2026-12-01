import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { agentProvider, decodeTranscript } from './agent-transcript.js';
import { ingestFiles } from './ingest.js';
import { parseConversationGroups } from './parser.js';
import { dataPath } from './paths.js';
import { createChangeBatcher, type ChangeBatcher } from './watch.js';

export const agentSourceIds = ['codex', 'claude-code'] as const;
export type AgentSourceId = (typeof agentSourceIds)[number];

const sourceFolder = (id: AgentSourceId) =>
  id === 'codex'
    ? resolve(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions')
    : resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');

const configPath = (id: AgentSourceId) =>
  join(process.env.THREADSHELF_AGENT_SOURCES_DIR || dataPath('agentSources'), id + '.json');

const excluded = (name: string) =>
  name.startsWith('.') || name === 'subagents' || name === 'tool-results';
const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT';

async function sessionFiles(root: string, dir = root): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (excluded(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await sessionFiles(root, path)));
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(path);
  }
  return files;
}

async function sourceRoot(id: AgentSourceId) {
  const root = await realpath(sourceFolder(id));
  if (!(await stat(root)).isDirectory()) throw new Error('Session folder is unavailable.');
  return root;
}

// Watch notifications can refer to removed files and links. Resolve again before reading.
async function fileStamp(root: string, file: string) {
  const rel = relative(root, file);
  if (!rel || rel.split(sep).some(excluded) || !file.endsWith('.jsonl')) return;
  if ((await realpath(file)) !== file) return;
  const info = await stat(file);
  if (info.isFile()) return String(info.size) + '/' + info.mtimeMs;
}

export async function previewAgentSource(id: AgentSourceId) {
  const root = await sourceRoot(id);
  const files = await sessionFiles(root);
  let conversations = 0;
  let skipped = 0;
  for (const file of files) {
    try {
      if (!(await fileStamp(root, file))) {
        skipped++;
        continue;
      }
      const data = decodeTranscript(await readFile(file, 'utf8'));
      const count =
        agentProvider(data) === id ? parseConversationGroups(data).conversations.length : 0;
      if (count) conversations += count;
      else skipped++;
    } catch {
      skipped++;
    }
  }
  return { files: files.length, conversations, skipped };
}

interface Subscription {
  root: string;
  token: string;
}
interface Job {
  readonly root: string;
  readonly abort: AbortController;
  readonly stamps: Map<string, string>;
  readonly token: string;
  watching: boolean;
  watcher?: FSWatcher;
  batcher?: ChangeBatcher;
  work: Promise<void>;
}
export class AgentSource {
  private job?: Job;
  private lifecycle: Promise<void> = Promise.resolve();
  private enabled = false;
  private busy = false;
  private message = '';

  constructor(readonly id: AgentSourceId) {}

  async status() {
    const folder = sourceFolder(this.id);
    const available = await stat(folder).then(
      (s) => s.isDirectory(),
      () => false,
    );
    return {
      id: this.id,
      folder,
      available,
      enabled: this.enabled,
      watching: !!this.job?.watcher,
      busy: this.busy,
      message: this.message,
      collection: this.id === 'codex' ? 'codex' : 'claude_code',
    };
  }

  private exclusive(fn: () => Promise<void>) {
    const next = this.lifecycle.then(fn);
    this.lifecycle = next.catch(() => {});
    return next;
  }

  private async save(path: string, value: unknown) {
    await mkdir(dirname(path), { recursive: true });
    const temp = path + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
  }

  private async sync(job: Job, changed?: string[]) {
    const signal = job.abort.signal;
    if (signal.aborted) return;
    this.busy = true;
    try {
      const files = changed ?? (await sessionFiles(job.root));
      let imported = 0;
      let failed = 0;
      for (const file of files) {
        signal.throwIfAborted();
        if (job.watching) {
          // A second server using this library may have disconnected or replaced this source.
          const current = await readFile(configPath(this.id), 'utf8').then(
            (v) => JSON.parse(v) as Subscription,
            (e) => {
              if (missing(e)) return undefined;
              throw e;
            },
          );
          if (current?.token !== job.token) {
            job.watcher?.close();
            job.watcher = undefined;
            job.batcher?.close();
            job.abort.abort();
            this.enabled = false;
            this.message = 'This source was disconnected or reconnected in another server.';
            return;
          }
        }
        const key = relative(job.root, file);
        try {
          const stamp = await fileStamp(job.root, file);
          if (!stamp || job.stamps.get(key) === stamp) continue;
          const result = await ingestFiles(this.id === 'codex' ? 'codex' : 'claude_code', [file], {
            expectedProvider: this.id,
            signal,
          });
          if (result.errors.length) {
            failed++;
            continue;
          }
          job.stamps.set(key, stamp);
          imported += result.conversations;
        } catch (e) {
          signal.throwIfAborted();
          if (!missing(e)) failed++;
        }
      }
      if (job.watching)
        await this.save(configPath(this.id) + '.checkpoint', {
          token: job.token,
          stamps: Object.fromEntries(job.stamps),
        });
      this.message =
        'Conversations updated: ' +
        imported +
        '.' +
        (failed ? ' Files that could not be indexed: ' + failed + '.' : '');
    } catch {
      if (!signal.aborted)
        this.message = 'Could not complete the session import. Check the source folder and retry.';
    } finally {
      this.busy = false;
    }
  }

  private enqueue(job: Job, changed?: string[]) {
    job.work = job.work.then(() => this.sync(job, changed));
    return job.work;
  }

  private async begin(root: string, watching: boolean, restored?: Subscription) {
    let stamps: Record<string, string> = {};
    if (restored) {
      try {
        const checkpoint = JSON.parse(await readFile(configPath(this.id) + '.checkpoint', 'utf8'));
        if (checkpoint?.token === restored.token) stamps = checkpoint.stamps ?? {};
      } catch {
        /* Missing or incomplete progress can be rebuilt from the source. */
      }
    }
    const job: Job = {
      root,
      watching,
      token: restored?.token ?? randomUUID(),
      abort: new AbortController(),
      stamps: new Map(Object.entries(stamps)),
      work: Promise.resolve(),
    };
    this.job = job;
    try {
      if (watching) {
        job.batcher = createChangeBatcher({
          debounceMs: 1000,
          onFlush: (paths) => this.enqueue(job, paths.includes(root) ? undefined : paths),
        });
        job.watcher = watch(root, { recursive: true }, (event, name) => {
          if (!name || (event === 'rename' && !basename(name).includes('.')))
            job.batcher?.add(root);
          else if (name.endsWith('.jsonl') && !name.split(sep).some(excluded))
            job.batcher?.add(join(root, name));
        });
        job.watcher.on('error', () => {
          job.watcher?.close();
          job.watcher = undefined;
          this.message = 'Automatic updates stopped. Reconnect the source to resume.';
        });
        if (!restored) await this.save(configPath(this.id), { root, token: job.token });
        this.enabled = true;
      }
      // Listen first, then reconcile files created while the server was offline.
      void this.enqueue(job);
    } catch (e) {
      await this.endJob();
      throw e;
    }
  }

  private async endJob() {
    const job = this.job;
    if (!job) return;
    job.watcher?.close();
    job.batcher?.close();
    job.abort.abort();
    await job.work;
    this.job = undefined;
  }

  restore() {
    return this.exclusive(async () => {
      try {
        const saved: Subscription = JSON.parse(await readFile(configPath(this.id), 'utf8'));
        this.enabled = true;
        const root = await sourceRoot(this.id);
        if (saved.root !== root || !saved.token) throw new Error('Source changed');
        await this.begin(root, true, saved);
      } catch (e) {
        if (this.enabled || !missing(e))
          this.message = 'Automatic updates could not resume. Reconnect the source.';
      }
    });
  }

  connect(watching: boolean) {
    return this.exclusive(async () => {
      if (this.busy || this.job?.watcher)
        throw Object.assign(new Error('This source is already updating.'), { status: 409 });
      if (this.enabled && !watching)
        throw Object.assign(new Error('Stop automatic updates first.'), { status: 409 });
      const root = await sourceRoot(this.id);
      await this.endJob();
      await this.begin(root, watching);
    });
  }

  stop() {
    return this.exclusive(async () => {
      await rm(configPath(this.id), { force: true });
      await this.endJob();
      await rm(configPath(this.id) + '.checkpoint', { force: true });
      this.enabled = false;
      this.message = 'Updates stopped. Imported conversations are available in Search.';
    });
  }
}

export const agentSources = {
  codex: new AgentSource('codex'),
  'claude-code': new AgentSource('claude-code'),
};
