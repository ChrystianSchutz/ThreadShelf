import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readExportZip, assetRoot } from '../src/archive-zip.js';

for (const [kind, provider] of [
  ['studio', 'google-ai-studio'],
  ['claude', 'anthropic'],
]) {
  it('associates included attachments with their ' + provider + ' turn', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'shelf-zip-'));
    const old = process.env.UPLOADS_DIR;
    try {
      process.env.UPLOADS_DIR = dir;
      const bytes = Buffer.from(
        await readFile(
          new URL('./fixtures/synthetic-' + kind + '.zip.b64', import.meta.url),
          'utf8',
        ),
        'base64',
      );
      const path = join(dir, 'export.zip');
      await writeFile(path, bytes);
      const result = await readExportZip(path);
      assert.equal(result.provider, provider);
      if (kind === 'studio') assert.ok(result.skipped.includes('Google AI Studio/Readme'));
      const [id] = result.conversations[0].turns[0].archiveAssets;
      assert.match(id, /^[a-f0-9]{64}\.pdf$/);
      assert.match(await readFile(join(assetRoot(), id), 'utf8'), /synthetic fixture/);
    } finally {
      if (old === undefined) delete process.env.UPLOADS_DIR;
      else process.env.UPLOADS_DIR = old;
      await rm(dir, { recursive: true, force: true });
    }
  });
}
