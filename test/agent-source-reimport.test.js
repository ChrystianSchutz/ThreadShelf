import { it } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

it('keeps competing session copies independent and checkpoints only indexed files', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'threadshelf-session-batch-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.LANCEDB_PATH = join(root, 'db');
  process.env.COLLECTIONS_PATH = join(root, 'collections.json');
  process.env.THREADSHELF_AGENT_SOURCES_DIR = join(root, 'subscriptions');
  process.env.CODEX_HOME = join(root, 'codex');
  const { AgentSource } = await import('../src/agent-sources.ts');
  const { listImportSourceFiles, restoreFileRows } = await import('../src/store.ts');
  const archive = 'archive://' + 'b'.repeat(64);
  await restoreFileRows('codex', archive, 'codex', [
    {
      key: 'codex:sample-session',
      title: 'Find the sample parser.',
      turns: [{ user: 'Find the sample parser.' }],
    },
  ]);

  const dir = join(process.env.CODEX_HOME, 'sessions');
  await mkdir(dir, { recursive: true });
  const copies = ['first.jsonl', 'second.jsonl'];
  for (const name of copies)
    await copyFile(new URL('./fixtures/codex-session.jsonl', import.meta.url), join(dir, name));
  await copyFile(
    new URL('./fixtures/claude-code-session.jsonl', import.meta.url),
    join(dir, 'other.jsonl'),
  );
  await writeFile(join(dir, 'broken.jsonl'), '{');

  const source = new AgentSource('codex');
  try {
    await source.connect(true);
    for (let n = 0; n < 300 && (await source.status()).busy; n++) await delay(100);
    assert.equal(
      (await source.status()).message,
      'Conversations updated: 2. Files that could not be indexed: 1.',
    );
    assert.deepEqual(
      (await listImportSourceFiles('codex')).sort(),
      [archive, ...copies.map((name) => join(dir, name))].sort(),
    );
    const checkpoint = join(process.env.THREADSHELF_AGENT_SOURCES_DIR, 'codex.json.checkpoint');
    assert.deepEqual(
      Object.keys(JSON.parse(await readFile(checkpoint, 'utf8')).stamps).sort(),
      copies,
    );
  } finally {
    await source.stop();
  }
});
