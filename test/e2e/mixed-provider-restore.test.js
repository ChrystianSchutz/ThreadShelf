import assert from 'node:assert/strict';
import { it } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gzipSync, gunzipSync } from 'node:zlib';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApiServer } from './helpers.js';

const exec = promisify(execFile);

// A same-path reimport can keep an older conversation from another provider
// in the source when it has turns written in ThreadShelf. The backup of such a
// library must verify, restore and back up again with each provider intact.
it('restores one source holding conversations from two providers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'threadshelf-mixed-restore-'));
  const source = 'archive://' + 'b'.repeat(64);
  const backup = {
    format: 'threadshelf-library',
    version: 1,
    collections: ['mixed'],
    threads: [
      {
        collection: 'mixed',
        source,
        key: 'chatgpt-thread',
        provider: 'openai',
        title: 'Synthetic ChatGPT thread',
        turns: [
          { user: 'Original synthetic question.' },
          { ai: 'Original synthetic answer.' },
          { user: 'Follow-up written locally.', createdInThreadShelf: true },
          { ai: 'Local reply.', createdInThreadShelf: true },
        ],
      },
      {
        collection: 'mixed',
        source,
        key: 'claude-thread',
        provider: 'anthropic',
        title: 'Synthetic Claude thread',
        turns: [{ user: 'Synthetic Claude question.' }, { ai: 'Synthetic Claude answer.' }],
      },
    ],
    assets: {},
    prompts: { activeId: '', prompts: [] },
    preferences: { pinnedConversations: [], passages: [], savedSearches: [] },
  };
  const file = join(dir, 'mixed.json.gz');
  const target = join(dir, 'restored');
  const env = { ...process.env, THREADSHELF_DATA_DIR: join(dir, 'unused') };
  try {
    await writeFile(file, gzipSync(JSON.stringify(backup)));
    const verified = await exec(
      process.execPath,
      ['--import', 'tsx', 'src/backup-cli.ts', 'verify', file],
      { env },
    );
    assert.match(verified.stdout, /Conversations: 2/);
    await exec(process.execPath, ['--import', 'tsx', 'src/restore-cli.ts', file, target], { env });
    const restored = await startApiServer({
      portBase: 27300,
      env: {
        LANCEDB_PATH: join(target, 'lancedb'),
        UPLOADS_DIR: join(target, 'uploads'),
        COLLECTIONS_PATH: join(target, 'collections.json'),
        MASTER_PROMPTS_PATH: join(target, 'master-prompts.json'),
      },
    });
    try {
      for (const [key, user] of [
        ['chatgpt-thread', 'Follow-up written locally.'],
        ['claude-thread', 'Synthetic Claude question.'],
      ]) {
        const thread = await fetch(
          restored.baseUrl +
            '/api/thread?' +
            new URLSearchParams({ collection: 'mixed', sourceFile: source, conversationKey: key }),
        ).then((r) => r.json());
        assert.ok(thread.turns.some((t) => t.user === user), key);
      }
      const again = await fetch(restored.baseUrl + '/api/archive/backup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preferences: {} }),
      });
      assert.equal(again.status, 200);
      const copy = JSON.parse(gunzipSync(Buffer.from(await again.arrayBuffer())).toString('utf8'));
      assert.deepEqual(
        copy.threads.map((t) => [t.key, t.provider]).sort(),
        [
          ['chatgpt-thread', 'openai'],
          ['claude-thread', 'anthropic'],
        ],
      );
    } finally {
      await restored.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
