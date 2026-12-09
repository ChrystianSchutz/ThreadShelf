import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32, gunzipSync } from 'node:zlib';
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
// Smallest valid one-page PDF, with a correct xref table.
function syntheticPdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const offset = body.length;
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += String(offset).padStart(10, '0') + ' 00000 n \n';
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

// Minimal stored (uncompressed) ZIP writer, enough for an export fixture.
function storedZip(files) {
  const locals = [],
    centrals = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const fileName = Buffer.from(name);
    const fields = (header) => {
      header.writeUInt16LE(20, 4);
      return header;
    };
    const local = fields(Buffer.alloc(30));
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(33, 12); // 1980-01-01
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(fileName.length, 26);
    const central = fields(Buffer.alloc(46));
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(33, 14);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(fileName.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, fileName, data);
    centrals.push(central, fileName);
    offset += local.length + fileName.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

it('downloads an imported PDF attachment instead of opening it in a sandboxed tab', async () => {
  const server = await startApiServer({ portBase: 23500 });
  try {
    const pdf = syntheticPdf();
    const conversations = [
      {
        uuid: 'synthetic-pdf-brief',
        name: 'Synthetic PDF brief',
        chat_messages: [
          {
            sender: 'human',
            text: 'Summarize the attached brief.',
            files: [{ file_name: 'brief.pdf' }],
          },
          { sender: 'assistant', text: 'It is a blank one-page synthetic brief.' },
        ],
      },
    ];
    const zip = storedZip({
      'conversations.json': Buffer.from(JSON.stringify(conversations)),
      'brief.pdf': pdf,
    });
    const form = new FormData();
    form.append('collectionName', 'pdfs');
    form.append('pdfs/export.zip', new Blob([zip]), 'export.zip');
    const upload = await fetch(server.baseUrl + '/api/ingest-upload', {
      method: 'POST',
      body: form,
    }).then((r) => r.json());
    assert.deepEqual(upload.result.errors, []);
    assert.equal(upload.result.conversations, 1);
    const res = await fetch(server.baseUrl + '/api/archive/backup', { method: 'POST' });
    const backup = JSON.parse(gunzipSync(Buffer.from(await res.arrayBuffer())));
    const thread = backup.threads.find((t) => t.key === 'anthropic:synthetic-pdf-brief');
    const [id] = thread.turns[0].archiveAssets;
    assert.match(id, /^[a-f0-9]{64}\.pdf$/);
    const attachment = await fetch(server.baseUrl + '/api/archive/attachments/' + id);
    assert.equal(attachment.status, 200);
    assert.equal(attachment.headers.get('content-disposition'), `attachment; filename="${id}"`);
    assert.match(attachment.headers.get('content-type'), /^application\/pdf/);
    assert.match(attachment.headers.get('content-security-policy'), /sandbox/);
    assert.equal(attachment.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await attachment.arrayBuffer()), pdf);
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
    // The ChatGPT fixture carries a PNG: it opens inline, sandboxed, with no download header.
    assert.match(id, /\.png$/);
    const attachment = await fetch(url + '/api/archive/attachments/' + id);
    assert.equal(attachment.status, 200);
    assert.match(attachment.headers.get('content-security-policy'), /sandbox/);
    assert.equal(attachment.headers.get('content-disposition'), null);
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
      // The upload root on this machine differs from the original path hashed in the v1 backup.
      const reimport = new FormData();
      reimport.append('collectionName', 'sample');
      reimport.append('sample/archive.zip', new Blob([bytes]), 'archive.zip');
      const importedAgain = await fetch(restored.baseUrl + '/api/ingest-upload', {
        method: 'POST',
        body: reimport,
      }).then((r) => r.json());
      assert.deepEqual(importedAgain.result.errors, []);
      const afterImport = await fetch(restored.baseUrl + '/api/archive/backup', { method: 'POST' });
      assert.equal(afterImport.status, 200);
      const repeated = JSON.parse(gunzipSync(Buffer.from(await afterImport.arrayBuffer())));
      assert.deepEqual(
        repeated.threads.filter((t) => t.collection === 'sample'),
        backup.threads.filter((t) => t.collection === 'sample'),
      );
      const pinned = await fetch(
        restored.baseUrl + '/api/thread?' + new URLSearchParams(prefs.pinnedConversations[0]),
      ).then((r) => r.json());
      assert.deepEqual(pinned.turns, thread.turns);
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
