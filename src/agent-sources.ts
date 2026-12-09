import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { agentProvider, decodeTranscript } from './agent-transcript.js';
import { ingestFiles } from './ingest.js';
import { parseConversationGroups } from './parser.js';
import { configPath, claimAgentSource, type AgentSourceId } from './agent-source-lease.js';
import { createChangeBatcher, type ChangeBatcher } from './watch.js';
export { agentSourceIds, type AgentSourceId } from './agent-source-lease.js';

const sourceFolder = (id: AgentSourceId) =>
  id === 'codex'
    ? resolve(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions')
    : resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');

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
  release?: () => Promise<void>;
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
      const pending = new Map<string, string>();
      let failed = 0;
      for (const file of files) {
        signal.throwIfAborted();
        try {
          const stamp = await fileStamp(job.root, file);
          if (stamp && job.stamps.get(relative(job.root, file)) !== stamp) pending.set(file, stamp);
        } catch (e) {
          if (!missing(e)) failed++;
        }
      }

      // Resolve restored identities for the whole batch. Recheck the source at the
      // actual read/write boundary because other files in the batch can take time.
      const validateFile = async (file: string) => {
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
            signal.throwIfAborted();
          }
        }
        if ((await fileStamp(job.root, file)) !== pending.get(file))
          throw new Error('Session file changed during import.');
      };
      const result = await ingestFiles(
        this.id === 'codex' ? 'codex' : 'claude_code',
        [...pending.keys()],
        {
          expectedProvider: this.id,
          signal,
          validateFile,
        },
      );
      signal.throwIfAborted();
      for (const file of result.files) job.stamps.set(relative(job.root, file), pending.get(file)!);
      failed += result.errors.length;
      // Local server log only: says which session file failed and why.
      for (const error of result.errors) console.warn(`[agent-sources:${this.id}] ${error}`);
      if (job.watching)
        await this.save(configPath(this.id) + '.checkpoint', {
          token: job.token,
          stamps: Object.fromEntries(job.stamps),
        });
      this.message =
        'Conversations updated: ' +
        result.conversations +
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
    const job: Job = {
      root,
      watching,
      token: restored?.token ?? randomUUID(),
      abort: new AbortController(),
      stamps: new Map(),
      work: Promise.resolve(),
    };
    job.release = await claimAgentSource(this.id, watching ? 'watch' : 'import');
    this.job = job;
    try {
      if (restored) {
        try {
          const checkpoint = JSON.parse(
            await readFile(configPath(this.id) + '.checkpoint', 'utf8'),
          );
          if (checkpoint?.token === restored.token)
            for (const [file, stamp] of Object.entries(checkpoint.stamps)) {
              if (typeof stamp === 'string') job.stamps.set(file, stamp);
            }
        } catch {
          /* Missing or incomplete progress can be rebuilt from the source. */
        }
      }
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
      this.enqueue(job);
      if (!watching)
        job.work = job.work
          .then(() => this.releaseJob(job))
          .catch(() => {
            this.message = 'Could not release the session import. Stop the import and retry.';
          });
    } catch (e) {
      await this.endJob();
      throw e;
    }
  }

  private async releaseJob(job: Job) {
    if (job.release) {
      await job.release();
      job.release = undefined;
    }
  }

  // Follow consent in the shared library even if the other server connects after we start.
  monitor() {
    const tick = async () => {
      try {
        await this.restore();
      } finally {
        setTimeout(() => void tick(), 2500).unref();
      }
    };
    void tick();
  }

  private async endJob() {
    const job = this.job;
    if (!job) return;
    job.watcher?.close();
    job.batcher?.close();
    job.abort.abort();
    await job.work;
    await this.releaseJob(job);
    this.job = undefined;
  }

  private restore() {
    return this.exclusive(async () => {
      try {
        const saved = await readFile(configPath(this.id), 'utf8').then(
          (text) => JSON.parse(text) as Subscription,
          (e) => {
            if (missing(e)) return undefined;
            throw e;
          },
        );
        if (!saved) {
          if (this.job?.watching) await this.endJob();
          this.enabled = false;
          return;
        }
        this.enabled = true;
        if (this.job?.watcher && this.job.token === saved.token) return;
        await this.endJob();
        const root = await sourceRoot(this.id);
        if (saved.root !== root || !saved.token) throw new Error('Source changed');
        await this.begin(root, true, saved);
      } catch (e) {
        this.message =
          (e as { status?: number }).status === 409
            ? 'Another ThreadShelf server is updating this source.'
            : 'Automatic updates could not resume. Reconnect the source.';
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
