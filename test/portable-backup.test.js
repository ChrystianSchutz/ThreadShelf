import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validatePortableBackup } from '../src/portable-backup.js';

const bytes = Buffer.from('synthetic image payload');
const id = createHash('sha256').update(bytes).digest('hex') + '.png';
const empty = () => ({
  format: 'threadshelf-library',
  version: 1,
  collections: [],
  threads: [],
  assets: {},
  prompts: { activeId: '', prompts: [] },
  preferences: { pinnedConversations: [], passages: [], savedSearches: [] },
});
const backup = () => ({
  ...empty(),
  collections: ['sample'],
  threads: [
    {
      collection: 'sample',
      source: 'archive://' + 'a'.repeat(64),
      key: 'example',
      provider: 'openai',
      title: 'Example',
      turns: [{ user: 'Describe the image.', archiveAssets: [id] }],
    },
  ],
  assets: { [id]: bytes.toString('base64') },
});

describe('portable backup verification', () => {
  it('counts valid records, including empty libraries', () => {
    assert.deepEqual(validatePortableBackup(empty()).counts, {
      collections: 0,
      conversations: 0,
      attachments: 0,
    });
    assert.deepEqual(validatePortableBackup(backup()).counts, {
      collections: 1,
      conversations: 1,
      attachments: 1,
    });
  });
  for (const [label, change, error] of [
    [
      'wrong format',
      (a) => {
        a.format = 'other';
      },
      /Unsupported/,
    ],
    [
      'duplicate collection',
      (a) => {
        a.collections.push('sample');
      },
      /Duplicate collection/,
    ],
    [
      'duplicate thread',
      (a) => {
        a.threads.push(a.threads[0]);
      },
      /Duplicate thread/,
    ],
    [
      'unknown collection',
      (a) => {
        a.threads[0].collection = 'other';
      },
      /thread identity/,
    ],
    [
      'local source identifier',
      (a) => {
        a.threads[0].source = 'relative/file.json';
      },
      /thread identity/,
    ],
    [
      'missing attachment',
      (a) => {
        a.assets = {};
      },
      /Missing attachment/,
    ],
    [
      'corrupt attachment',
      (a) => {
        a.assets[id] = Buffer.from('different').toString('base64');
      },
      /integrity/,
    ],
    [
      'invalid base64',
      (a) => {
        a.assets[id] += '!';
      },
      /encoding/,
    ],
    [
      'invalid attachment reference',
      (a) => {
        a.threads[0].turns[0].archiveAssets = id;
      },
      /attachment references/,
    ],
  ])
    it('rejects ' + label, () => {
      const data = backup();
      change(data);
      assert.throws(() => validatePortableBackup(data), error);
    });

  it('verifies a gzip from the CLI without creating any library data and fails on damaged files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'threadshelf-verify-backup-'));
    const path = join(dir, 'backup with spaces.gz');
    const cli = fileURLToPath(new URL('../src/backup-cli.ts', import.meta.url));
    const exec = promisify(execFile);
    const run = () =>
      exec(process.execPath, ['--import', 'tsx', cli, 'verify', path], {
        env: {
          ...process.env,
          THREADSHELF_DATA_DIR: join(dir, 'data'),
          LANCEDB_PATH: join(dir, 'db'),
          UPLOADS_DIR: join(dir, 'uploads'),
        },
      });
    try {
      await writeFile(path, gzipSync(JSON.stringify(backup())));
      const { stdout } = await run();
      assert.match(stdout, /Collections: 1\r?\nConversations: 1\r?\nAttachments: 1/);
      const corrupted = backup();
      corrupted.assets[id] = Buffer.from('wrong').toString('base64');
      await writeFile(path, gzipSync(JSON.stringify(corrupted)));
      await assert.rejects(run(), (err) => err.code === 1 && /integrity/.test(err.stderr));
      await writeFile(path, 'invalid gzip');
      await assert.rejects(
        run(),
        (err) => err.code === 1 && /Backup verification failed/.test(err.stderr),
      );
      assert.deepEqual(await readdir(dir), ['backup with spaces.gz']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
