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

// Minimal stored (uncompressed) ZIP writer for synthetic test archives.
function storedZip(files) {
  const { crc32 } = process.getBuiltinModule('node:zlib');
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of files) {
    const nameBytes = Buffer.from(name, 'utf8');
    const data = Buffer.from(text, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

it('keeps Claude project conversations stored as separate JSON files in the ZIP', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shelf-zip-project-'));
  const old = process.env.UPLOADS_DIR;
  try {
    process.env.UPLOADS_DIR = dir;
    const fixture = (name) => readFile(new URL('./fixtures/' + name, import.meta.url), 'utf8');
    const path = join(dir, 'claude-export.zip');
    await writeFile(
      path,
      storedZip([
        ['conversations.json', await fixture('anthropic-polish.json')],
        ['projects/anon-project-1/conversation.json', await fixture('anthropic-project-snapshot.json')],
        ['users.json', JSON.stringify([{ uuid: 'synthetic-user' }])],
      ]),
    );
    const result = await readExportZip(path);
    assert.equal(result.provider, 'anthropic');
    const titles = result.conversations.map((c) => c.title);
    assert.ok(
      titles.includes('Anonimowa rozmowa projektowa'),
      'project conversation missing: ' + JSON.stringify(titles),
    );
    assert.ok(result.skipped.includes('users.json'));
  } finally {
    if (old === undefined) delete process.env.UPLOADS_DIR;
    else process.env.UPLOADS_DIR = old;
    await rm(dir, { recursive: true, force: true });
  }
});
