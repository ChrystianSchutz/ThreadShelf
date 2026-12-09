import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startApiServer } from './helpers.js';

// Indexing a server-side folder by path reads files from this computer's disk
// (including Codex and Claude Code JSONL sessions), so it must stay local.
it('rejects path imports from other machines and cross-site pages', async () => {
  const ctx = await startApiServer({ portBase: 27100 });
  try {
    const folder = join(ctx.tempRoot, 'private-sessions');
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, 'session.jsonl'),
      JSON.stringify({
        sessionId: 'path-import-guard',
        type: 'user',
        message: { role: 'user', content: 'Synthetic private session text.' },
      }) + '\n',
    );
    const body = JSON.stringify({ folderPath: folder, collection: 'remote_probe' });
    for (const headers of [
      { 'x-forwarded-for': '192.0.2.1' },
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' },
    ]) {
      const res = await fetch(ctx.baseUrl + '/api/ingest-progress', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body,
      });
      assert.equal(res.status, 403, `expected 403 for ${JSON.stringify(headers)}`);
      await res.body?.cancel();
    }
    const collections = await fetch(ctx.baseUrl + '/api/collections').then((r) => r.json());
    assert.ok(!(collections.collections || []).includes('remote_probe'));

    const local = await fetch(ctx.baseUrl + '/api/ingest-progress', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    assert.equal(local.status, 200);
    assert.match(await local.text(), /"status":"completed"/);
  } finally {
    await ctx.stop();
  }
});
