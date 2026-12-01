import assert from 'node:assert/strict';
import { it } from 'node:test';
import { writeFile, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { startApiServer, repoRoot } from './helpers.js';

it('previews valid, invalid and already indexed exports without saving files or indexing', async () => {
  const ctx = await startApiServer({ portBase: 26900 });
  const fixture = (name) => readFile(join(repoRoot, 'test', 'fixtures', name), 'utf8');
  try {
    const previewEndpoint = ctx.baseUrl + '/api/ingest-preview';
    for (const headers of [
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' },
      { 'x-forwarded-for': '192.0.2.1' },
    ]) {
      const denied = await fetch(previewEndpoint, { headers });
      assert.equal(denied.status, 403);
    }
    const missing = new URL(previewEndpoint);
    missing.searchParams.set('folderPath', join(ctx.tempRoot, 'missing-personal-directory'));
    const missingResponse = await fetch(missing);
    assert.equal(missingResponse.status, 500);
    assert.deepEqual(await missingResponse.json(), {
      error: 'Could not inspect this folder. Check its location and read permissions.',
    });
    const zip = Buffer.from(await fixture('synthetic-chatgpt.zip.b64'), 'base64');
    const known = await fixture('gemini-polish.json');
    const uploadDir = join(ctx.tempRoot, '.uploads', 'preview');
    async function send(endpoint, entries) {
      const body = new FormData();
      body.append('collectionName', 'preview');
      for (const [name, data] of entries) body.append('selection/' + name, new Blob([data]), name);
      const response = await fetch(ctx.baseUrl + '/api/' + endpoint, { method: 'POST', body });
      assert.equal(response.status, 200);
      return response.json();
    }
    const imported = await send('ingest-upload', [['known.json', known]]);
    assert.equal(imported.result.conversations, 1);
    const files = [
      ['valid.zip', zip],
      ['broken.json', '{'],
      ['known.json', known],
    ];
    const { entries: upload } = await send('ingest-preview-upload', files);
    const results = (entries) =>
      entries
        .map(({ name, provider, conversations, status, reason }) => [
          name.split(/[\\/]/).pop(),
          provider,
          conversations,
          status,
          reason,
        ])
        .sort(([a], [b]) => a.localeCompare(b));
    const expected = [
      ['broken.json', undefined, 0, 'invalid', 'Invalid JSON'],
      ['known.json', 'google-ai-studio', 1, 'reindex', undefined],
      ['valid.zip', 'openai', 2, 'new', undefined],
    ];
    assert.deepEqual(results(upload), expected);
    assert.deepEqual(await readdir(uploadDir), ['known.json']);
    assert.equal((await readdir(join(ctx.tempRoot, '.uploads'))).includes('.assets'), false);

    // From a path, the same source identity must produce the same result.
    await writeFile(join(uploadDir, 'valid.zip'), zip);
    await writeFile(join(uploadDir, 'broken.json'), '{');
    await writeFile(join(uploadDir, 'users.json'), '{}');
    const url = new URL('/api/ingest-preview', ctx.baseUrl);
    url.searchParams.set('folderPath', uploadDir);
    url.searchParams.set('collection', 'preview');
    const folder = await fetch(url).then((r) => r.json());
    assert.deepEqual(results(folder.entries.filter((e) => e.name !== 'users.json')), expected);
    assert.match(folder.entries.find((e) => e.name === 'users.json').reason, /metadata/);
    assert.deepEqual(
      folder.duplicates.map((d) => d.name),
      ['known.json'],
    );
    assert.equal(folder.files.length, 3);
    assert.equal((await readdir(join(ctx.tempRoot, '.uploads'))).includes('.assets'), false);
    const stats = await fetch(ctx.baseUrl + '/api/collections/preview/stats').then((r) => r.json());
    assert.equal(stats.conversations, 1);
  } finally {
    await ctx.stop();
  }
});
