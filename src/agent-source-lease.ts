import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dataPath } from './paths.js';
import { acquireVaultLock } from './obsidian/vault.js';

export const agentSourceIds = ['codex', 'claude-code'] as const;
export type AgentSourceId = (typeof agentSourceIds)[number];
export const configPath = (id: AgentSourceId) =>
  join(process.env.THREADSHELF_AGENT_SOURCES_DIR || dataPath('agentSources'), id + '.json');
const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT';
const busy = () =>
  Object.assign(
    new Error(
      'This source is in use. Stop its automatic updates or wait for the import before replacing the collection.',
    ),
    { status: 409 },
  );

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

// The existing short-lived cross-process lock arbitrates transfers of the longer-lived
// PID lease. A stopped process releases its lease; a crashed process can be replaced.
export async function claimAgentSource(id: AgentSourceId, operation: 'watch' | 'import' | 'reset') {
  const dir = configPath(id) + '.control';
  const file = join(dir, 'lease.json');
  const readOwner = () =>
    readFile(file, 'utf8').then(
      (text) => JSON.parse(text) as { pid: number; token: string },
      (e) => {
        if (missing(e)) return undefined;
        throw e;
      },
    );
  const current = await readOwner();
  if (current && alive(current.pid)) throw busy();
  const token = randomUUID();
  await mkdir(dir, { recursive: true });
  const lock = await acquireVaultLock(dir);
  try {
    const owner = await readOwner();
    if (owner && alive(owner.pid)) throw busy();
    if (
      operation !== 'watch' &&
      (await stat(configPath(id)).then(
        () => true,
        (e) => {
          if (missing(e)) return false;
          throw e;
        },
      ))
    )
      throw busy();
    const temporary = join(dir, token + '.tmp');
    try {
      await writeFile(temporary, JSON.stringify({ pid: process.pid, token }), { mode: 0o600 });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
  } finally {
    await lock();
  }
  return async () => {
    const release = await acquireVaultLock(dir);
    try {
      if ((await readOwner())?.token === token) await rm(file, { force: true });
    } finally {
      await release();
    }
  };
}

export async function withAgentCollectionReset<T>(collection: string, fn: () => Promise<T>) {
  const id =
    collection === 'codex' ? 'codex' : collection === 'claude_code' ? 'claude-code' : undefined;
  if (!id) return fn();
  const release = await claimAgentSource(id, 'reset');
  try {
    return await fn();
  } finally {
    await release();
  }
}
