import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { startApiServer } from './helpers.js';
const exec = promisify(execFile);
it('keeps earlier OpenRouter turns when a second capture is incomplete', async () => {
  const server = await startApiServer({ portBase: 22100 });
  try {
    async function capture(turns) {
      const payload = {
        platform: 'openrouter',
        sourceUrl: 'https://openrouter.ai/chat?room=regression',
        turns,
      };
      const form = new FormData();
      form.append('file', new Blob([JSON.stringify(payload)]), 'capture.json');
      return fetch(server.baseUrl + '/api/ingest-capture', { method: 'POST', body: form });
    }
    const turns = [
      { role: 'user', content: 'Bring my notebook.' },
      { role: 'assistant', content: 'The notebook is here.' },
    ];
    assert.equal((await capture(turns)).status, 200);
    assert.equal((await capture(turns.slice(0, 1))).status, 409);
    assert.equal((await capture([...turns, turns[0]])).status, 200);
    const res = await fetch(server.baseUrl + '/api/archive/backup', { method: 'POST' });
    const backup = JSON.parse(gunzipSync(Buffer.from(await res.arrayBuffer())));
    assert.equal(backup.threads.length, 1);
    assert.deepEqual(backup.threads[0].turns, [
      { user: 'Bring my notebook.' },
      { ai: 'The notebook is here.' },
      { user: 'Bring my notebook.' },
    ]);
  } finally {
    await server.stop();
  }
});
it('imports sharded ZIPs, opens linked assets and restores a portable library with its pins', async () => {
  const server = await startApiServer({ portBase: 18000 });
  try {
    const url = server.baseUrl;
    const bytes = Buffer.from(
      await readFile(new URL('../fixtures/synthetic-chatgpt.zip.b64', import.meta.url), 'utf8'),
      'base64',
    );
    const form = new FormData();
    form.append('collectionName', 'sample');
    form.append('sample/archive.zip', new Blob([bytes]), 'archive.zip');
    const upload = await fetch(url + '/api/ingest-upload', { method: 'POST', body: form }).then(
      (r) => r.json(),
    );
    assert.deepEqual(upload.result.errors, []);
    assert.equal(upload.result.conversations, 2);
    assert.deepEqual(upload.result.ignoredEntries, ['account.html']);
    const pin = {
      collection: 'sample',
      sourceFile: upload.result.files[0],
      conversationKey: 'openai:portable',
    };
    async function post(path, body) {
      const response = await fetch(url + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.ok(response.ok);
      return response.json();
    }
    const authored = await post('/api/generation/threads', {
      title: 'Local manuscript',
      turns: [{ user: 'Original local question' }, { ai: 'Original local answer' }],
    });
    const prompts = await post('/api/generation/prompts', {
      name: 'Language',
      text: 'Use plain English.',
      active: true,
    });
    const response = await fetch(url + '/api/archive/backup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pinnedConversations: [pin],
        passages: Array.from({ length: 150 }, (_, i) => ({
          ...pin,
          id: String(i),
          matchIdx: 0,
          text: 'x'.repeat(4000),
        })),
      }),
    });
    assert.equal(response.status, 200);
    const compressed = Buffer.from(await response.arrayBuffer());
    const backup = JSON.parse(gunzipSync(compressed));
    assert.equal(backup.threads.length, 3);
    assert.equal(backup.preferences.passages.length, 150);
    const imported = backup.threads.find((t) => t.key === pin.conversationKey);
    const id = imported.turns[0].archiveAssets[0];
    assert.ok(backup.assets[id]);
    assert.equal((await fetch(url + '/api/archive/attachments/' + id)).status, 200);
    assert.equal(backup.preferences.pinnedConversations[0].sourceFile, imported.source);
    const file = join(server.tempRoot, 'backup.gz'),
      target = join(server.tempRoot, 'restored');
    await writeFile(file, compressed);
    await exec(process.execPath, ['--import', 'tsx', 'src/restore-cli.ts', file, target]);
    await assert.rejects(
      exec(process.execPath, ['--import', 'tsx', 'src/restore-cli.ts', file, target]),
    );
    const restored = await startApiServer({
      portBase: 21000,
      env: {
        LANCEDB_PATH: join(target, 'lancedb'),
        UPLOADS_DIR: join(target, 'uploads'),
        COLLECTIONS_PATH: join(target, 'collections.json'),
        MASTER_PROMPTS_PATH: join(target, 'master-prompts.json'),
      },
    });
    try {
      const thread = await fetch(
        restored.baseUrl +
          '/api/thread?' +
          new URLSearchParams({ ...pin, sourceFile: imported.source }),
      ).then((r) => r.json());
      assert.equal(thread.turns[0].user, 'Keep this annotated diagram.');
      assert.deepEqual(thread.turns[0].archiveAssets, [id]);
      const recoveredChat = await fetch(
        restored.baseUrl + '/api/generation/threads/' + authored.id,
      ).then((r) => r.json());
      assert.deepEqual(recoveredChat.turns, authored.turns);
      const recoveredPrompts = await fetch(restored.baseUrl + '/api/generation/prompts').then((r) =>
        r.json(),
      );
      assert.deepEqual(recoveredPrompts, prompts);
      const prefs = await fetch(restored.baseUrl + '/api/archive/restored-preferences').then((r) =>
        r.json(),
      );
      assert.deepEqual(prefs, backup.preferences);
    } finally {
      await restored.stop();
    }
    await writeFile(file, 'invalid backup');
    const invalid = join(server.tempRoot, 'invalid');
    await assert.rejects(
      exec(process.execPath, ['--import', 'tsx', 'src/restore-cli.ts', file, invalid]),
    );
    await assert.rejects(access(invalid));
  } finally {
    await server.stop();
  }
});
