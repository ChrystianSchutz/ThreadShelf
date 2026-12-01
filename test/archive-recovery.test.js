import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { connect, MergeInsertBuilder } from '@lancedb/lancedb';

const root = await mkdtemp(join(tmpdir(), 'threadshelf-recovery-'));
process.env.LANCEDB_PATH = join(root, 'db');
process.env.COLLECTIONS_PATH = join(root, 'collections.json');
const store = await import('../src/store.ts');
const chats = await import('../src/generation/threads.ts');
const { ingestFiles, ingestFolder } = await import('../src/ingest.ts');
const db = await connect(process.env.LANCEDB_PATH);
after(() => rm(root, { recursive: true, force: true }));

const source = join(root, 'synthetic.json');
const conversation = (text = 'Original archived question', key = 'openai:stable-id') => ({
  key,
  title: 'Synthetic archive',
  turns: [{ user: text }],
});
const file = (conversations = [conversation()]) => ({
  sourceFile: source,
  provider: 'openai',
  conversations,
});
const response = {
  provider: 'llama-cpp',
  model: 'synthetic-model',
  content: 'Locally authored answer to preserve',
};
const rawChunks = async (collection) => {
  if (!(await db.tableNames()).includes(collection)) return [];
  return (await db.openTable(collection)).query().limit(1000).toArray();
};
const rawThreads = async (collection) =>
  (await db.openTable('__threads'))
    .query()
    .where(`collection = '${collection}'`)
    .limit(1000)
    .toArray();

// Fail at the real LanceDB write boundary, after embeddings have succeeded.
const interceptMerge = (t, intercept) => {
  const original = MergeInsertBuilder.prototype.execute;
  t.mock.method(MergeInsertBuilder.prototype, 'execute', function (data, options) {
    return intercept(data, () => original.call(this, data, options));
  });
};

const childRun = (code) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      cwd: process.cwd(),
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

describe('durable archive and index recovery', { concurrency: false, timeout: 60_000 }, () => {
  it('previews restored sources while the first vector table is being published', async () => {
    const collection = 'restored_first_index';
    const portable = 'archive://' + createHash('sha256').update('first import').digest('hex');
    await store.restoreFileRows(collection, portable, 'openai', [conversation()]);
    // LanceDB lists the table directory before its first manifest is published.
    await mkdir(join(process.env.LANCEDB_PATH, collection + '.lance'));
    assert.ok((await db.tableNames()).includes(collection));
    assert.deepEqual(await store.listImportSourceFiles(collection), [portable]);
    const legacy = 'existing-export.json';
    await db.createTable(collection, [{ sourceFile: legacy, vector: [0.1] }]);
    assert.deepEqual((await store.listImportSourceFiles(collection)).sort(), [portable, legacy]);
  });

  it('keeps restored thread links and local continuations across moved and updated reimports', async () => {
    const collection = 'restored_reimport';
    const portable = 'archive://' + createHash('sha256').update('old location').digest('hex');
    const original = conversation();
    const moved = { ...file(), sourceFile: join(root, 'moved', 'export.json') };
    await store.restoreFileRows(collection, portable, moved.provider, [original]);
    const target = await chats.resolveStoredThreadGenerationTarget(
      collection,
      portable,
      original.key,
    );
    await chats.appendStoredThreadExchange(target, 'Locally authored follow-up', response);

    const added = { ai: 'New upstream answer' };
    const appended = { ...original, turns: [...original.turns, added] };
    for (const clearFirst of [false, true]) {
      await store.replaceImportedFiles(collection, [{ ...moved, conversations: [appended] }], {
        clearFirst,
      });
      const rows = await rawThreads(collection);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].sourceFile, portable);
      assert.deepEqual(
        JSON.parse(rows[0].turnsJson).map((t) => t.user || t.ai),
        [original.turns[0].user, added.ai, 'Locally authored follow-up', response.content],
      );
      assert.deepEqual(
        [...new Set((await rawChunks(collection)).map((r) => r.sourceFile))],
        [portable],
      );
    }

    // The local binding survives changes to the previously matched text.
    await store.replaceImportedFiles(collection, [
      { ...moved, conversations: [conversation('Edited upstream question')] },
    ]);
    const [bound] = await rawThreads(collection);
    assert.equal(bound.sourceFile, portable);
    assert.equal(JSON.parse(bound.turnsJson)[0].user, 'Edited upstream question');

    // A different input with the same basename and key must not take over a bound source.
    await store.replaceImportedFiles(collection, [
      { ...moved, sourceFile: join(root, 'other', 'export.json') },
    ]);
    assert.equal((await rawThreads(collection)).length, 2);
  });

  it('prefers the original path hash and leaves ambiguous moved sources independent', async () => {
    const collection = 'restored_ambiguity';
    const first = 'archive://' + createHash('sha256').update(source).digest('hex');
    const second = 'archive://' + createHash('sha256').update('second path').digest('hex');
    for (const id of [first, second])
      await store.restoreFileRows(collection, id, 'openai', [conversation()]);
    const moved = { ...file(), sourceFile: join(root, 'unknown', 'export.json') };
    await assert.rejects(
      store.replaceImportedFiles(collection, [moved], { clearFirst: true }),
      /Multiple restored sources/,
    );
    await store.replaceImportedFiles(collection, [moved]);
    assert.equal((await rawThreads(collection)).length, 3);
    await store.replaceImportedFiles(collection, [
      file([conversation('Rewritten original export')]),
    ]);
    assert.equal((await rawThreads(collection)).length, 3);
    assert.equal(
      JSON.parse((await store.getStoredThreads(collection, first))[0].turnsJson)[0].user,
      'Rewritten original export',
    );
    await store.replaceImportedFiles('other_collection', [file()]);
    assert.equal((await rawThreads('other_collection'))[0].sourceFile, source);
  });
  it('keeps content-only copies and unrelated exports in an additive folder import in either order', async () => {
    const restored = 'archive://' + 'b'.repeat(64);
    const old = { key: 'codex:shared', title: 'First prompt', turns: [{ user: 'First prompt' }] };
    const folder = join(root, 'batch');
    await mkdir(folder);
    const copies = [join(folder, 'older.jsonl'), join(folder, 'newer.jsonl')];
    const extra = join(folder, 'unrelated.jsonl');
    for (const [path, id, prompts] of [
      [copies[0], 'shared', ['First prompt']],
      [copies[1], 'shared', ['First prompt', 'Second prompt']],
      [extra, 'other', ['Unrelated prompt']],
    ]) {
      const records = [
        { type: 'session_meta', payload: { id } },
        ...prompts.map((text) => ({
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
        })),
      ];
      await writeFile(path, records.map((r) => JSON.stringify(r)).join('\n'));
    }
    for (const [i, order] of [copies, [...copies].reverse()].entries()) {
      const collection = 'restored_batch_' + i;
      await store.restoreFileRows(collection, restored, 'codex', [old]);
      const rejected = await ingestFolder(collection, folder, { clearFirst: true });
      assert.match(rejected.errors[0], /Multiple restored sources or input files/);
      assert.equal(rejected.replacementSkipped, true);
      assert.equal(rejected.conversations, 0);
      assert.deepEqual(
        (await rawThreads(collection)).map((r) => r.sourceFile),
        [restored],
      );
      const result = await ingestFiles(collection, [order[0], extra, order[1]]);
      assert.deepEqual(result.errors, []);
      assert.equal(result.files.length, 3);
      const saved = await rawThreads(collection);
      assert.deepEqual(saved.map((r) => r.sourceFile).sort(), [restored, ...copies, extra].sort());
      assert.equal(saved.find((r) => r.sourceFile === restored).reimportSource, '');
    }
  });

  it('prefers the original path over a content copy regardless of batch order', async () => {
    const archive = 'archive://' + createHash('sha256').update(source).digest('hex');
    const original = file([conversation('Original file after an edit')]);
    const copy = { ...file(), sourceFile: join(root, 'copy.json') };
    for (const [i, order] of [
      [original, copy],
      [copy, original],
    ].entries()) {
      const collection = 'restored_authority_' + i;
      await store.restoreFileRows(collection, archive, 'openai', [conversation()]);
      const plan = await store.resolveImportedSources(collection, order);
      assert.deepEqual(
        plan.map((item) => item.sourceFile),
        order.map((f) => (f === original ? archive : copy.sourceFile)),
      );
      await store.replaceImportedFiles(collection, order, { clearFirst: true });
      const rows = await rawThreads(collection);
      assert.deepEqual(rows.map((r) => r.sourceFile).sort(), [archive, copy.sourceFile].sort());
      assert.deepEqual(
        JSON.parse(rows.find((r) => r.sourceFile === archive).turnsJson),
        original.conversations[0].turns,
      );
    }
  });
  it('inspects empty and legacy restored libraries without creating or migrating storage', async () => {
    const path = join(root, 'legacy-source-preview');
    const result = await childRun(`
      import assert from 'node:assert/strict';
      import { existsSync } from 'node:fs';
      import { connect } from '@lancedb/lancedb';
      process.env.LANCEDB_PATH = ${JSON.stringify(path)};
      const { resolveImportedSources, hasRestoredSources } = await import('./src/store.ts');
      const files = ${JSON.stringify([file()])};
      assert.equal(await hasRestoredSources('legacy'), false);
      assert.deepEqual(await resolveImportedSources('legacy', files), files);
      assert.equal(existsSync(process.env.LANCEDB_PATH), false);
      const db = await connect(process.env.LANCEDB_PATH);
      const uri = 'archive://' + 'c'.repeat(64);
      const [c] = files[0].conversations;
      const table = await db.createTable('__threads', [{
        collection: 'legacy', sourceFile: uri, provider: 'openai', title: c.title,
        conversationKey: c.key, turnsJson: JSON.stringify(c.turns),
      }]);
      const before = await table.version();
      assert.equal(await hasRestoredSources('legacy'), true);
      assert.equal((await resolveImportedSources('legacy', files))[0].sourceFile, uri);
      assert.equal(await table.version(), before);
      assert.ok(!(await table.schema()).fields.some((f) => f.name === 'reimportSource'));
    `);
    assert.equal(result.code, 0, result.output);
  });

  it('lets another collection save while import embedding is paused', async () => {
    await store.replaceImportedFiles('unblocked_chat', [file()]);
    const target = await chats.resolveStoredThreadGenerationTarget(
      'unblocked_chat',
      source,
      conversation().key,
    );
    const entered = deferred();
    const gate = deferred();
    const importing = store.replaceImportedFiles('paused_import', [file()], {
      clearFirst: true,
      onEmbeddingProgress: async (done) => {
        if (done === 0) {
          entered.resolve();
          await gate.promise;
        }
      },
    });
    await entered.promise;
    try {
      const saved = await chats.appendStoredThreadExchange(
        target,
        'Independent chat write',
        response,
      );
      assert.equal(saved.saved, true);
    } finally {
      gate.resolve();
    }
    await importing;
  });

  it('rebuilds a stale import snapshot after a same-thread append during embedding', async () => {
    const collection = 'snapshot_retry';
    await store.replaceImportedFiles(collection, [file()]);
    let snapshots = 0;
    await store.replaceImportedFiles(collection, [file()], {
      onEmbeddingProgress: async (done) => {
        if (done !== 0) return;
        snapshots++;
        if (snapshots !== 1) return;
        await store.updateStoredThreadFromCurrent(
          collection,
          source,
          conversation().key,
          (current) => ({
            provider: current.provider,
            conversation: {
              key: current.conversationKey,
              title: current.title,
              turns: [
                ...JSON.parse(current.turnsJson),
                { ai: 'Written during embedding', createdInThreadShelf: true },
              ],
            },
          }),
        );
      },
    });
    assert.equal(snapshots, 2);
    assert.equal(
      (await store.keywordSearchCollection(collection, 'Written during embedding')).length,
      1,
    );
  });

  it('preserves title and turns in both rename/append interleavings', async (t) => {
    const prototype = Object.getPrototypeOf(await db.openTable('__threads'));
    const original = prototype.update;
    for (const renameFirst of [true, false]) {
      const chat = await chats.createThreadShelfChat();
      const entered = deferred();
      const gate = deferred();
      let paused = false;
      const mocked = t.mock.method(prototype, 'update', async function (options) {
        const isRename = options.values?.title === 'Concurrent title' && !options.values?.turnsJson;
        const isAppend = options.values?.turnsJson?.includes('Concurrent response');
        if (!paused && (renameFirst ? isRename : isAppend)) {
          paused = true;
          entered.resolve();
          await gate.promise;
        }
        return original.call(this, options);
      });
      const rename = () => chats.renameThreadShelfChat(chat.id, 'Concurrent title');
      const append = () =>
        chats.appendThreadShelfChatExchange(chat.id, 'Concurrent prompt', {
          ...response,
          content: 'Concurrent response',
        });
      const first = renameFirst ? rename() : append();
      await entered.promise;
      const second = renameFirst ? append() : rename();
      gate.resolve();
      await Promise.all([first, second]);
      mocked.mock.restore();
      const saved = await chats.getThreadShelfChat(chat.id);
      assert.equal(saved.title, 'Concurrent title');
      assert.equal(saved.turns.at(-1).ai, 'Concurrent response');
      assert.equal(saved.turns.length, 2);
      await chats.deleteThreadShelfChat(chat.id);
    }
  });

  it('quarantines unreadable turns after reset without hiding healthy conversations', async () => {
    const collection = 'corrupt_reset';
    await store.replaceImportedFiles(collection, [
      file([
        conversation('Healthy searchable archive', 'good'),
        conversation('Corrupt target', 'bad'),
      ]),
    ]);
    // Warm the ready-filter cache before changing the table through another handle.
    assert.equal((await store.keywordSearchCollection(collection, 'Healthy')).length, 1);
    const tbl = await db.openTable('__threads');
    await tbl.update({ where: `collection = '${collection}'`, values: { indexPending: 'all' } });
    await tbl.update({
      where: `collection = '${collection}' AND conversationKey = 'bad'`,
      values: { turnsJson: '{broken' },
    });
    const [row] = await rawThreads(collection);
    await tbl.add([
      {
        ...row,
        sourceFile: 'threadshelf://collection-reset',
        conversationKey: '__reset',
        turnsJson: '[]',
        indexPending: 'reset',
      },
    ]);
    assert.deepEqual(await store.keywordSearchCollection(collection, 'Healthy'), []);
    await store.recoverPendingIndexes({ collection });
    assert.equal((await store.keywordSearchCollection(collection, 'Healthy')).length, 1);
    const bad = (await rawThreads(collection)).find((row) => row.conversationKey === 'bad');
    assert.equal(bad.turnsJson, '{broken');
    assert.equal(bad.indexPending, 'invalid');
    assert.match(bad.indexError, /original data retained/);
    // A later import also preserves the undecodable source instead of dropping it.
    await store.replaceImportedFiles(collection, [
      file([conversation('Healthy searchable archive', 'good')]),
    ]);
    assert.equal(
      (await rawThreads(collection)).find((row) => row.conversationKey === 'bad').turnsJson,
      '{broken',
    );
  });

  it('backs off persistently, pauses after eight failures and resumes after an edit', async (t) => {
    const collection = 'retry_backoff';
    await store.replaceImportedFiles(collection, [file()]);
    const edit = () =>
      store.updateStoredThreadFromCurrent(collection, source, conversation().key, (current) => ({
        provider: current.provider,
        conversation: {
          key: current.conversationKey,
          title: current.title,
          turns: [{ ai: 'Failure that persists', createdInThreadShelf: true }],
        },
      }));
    await edit();
    let fail = true;
    let calls = 0;
    interceptMerge(t, (data, execute) => {
      if (fail && data.some((row) => row.document === 'Failure that persists')) {
        calls++;
        throw new Error('synthetic offline embedding store');
      }
      return execute();
    });
    await assert.rejects(store.indexStoredFile(collection, source), /synthetic offline/);
    const first = (await rawThreads(collection))[0];
    assert.equal(first.indexAttempts, 1);
    assert.ok(first.indexRetryAt > Date.now());
    assert.match(first.indexError, /synthetic offline/);
    await store.recoverPendingIndexes({ collection });
    assert.equal(calls, 1);
    const tbl = await db.openTable('__threads');
    for (let attempt = 2; attempt <= 8; attempt++) {
      await tbl.update({ where: `collection = '${collection}'`, values: { indexRetryAt: 0 } });
      await store.recoverPendingIndexes({ collection });
    }
    await tbl.update({ where: `collection = '${collection}'`, values: { indexRetryAt: 0 } });
    await store.recoverPendingIndexes({ collection });
    assert.equal(calls, 8);
    fail = false;
    await edit();
    await store.recoverPendingIndexes({ collection });
    assert.equal((await rawThreads(collection))[0].indexPending, '');
    assert.equal((await rawThreads(collection))[0].indexAttempts, 0);
  });

  it('preserves local turns and offsets through repeated import, changed keys and clearFirst', async () => {
    const collection = 'preserved';
    await store.replaceImportedFiles(collection, [file()]);
    const target = await chats.resolveStoredThreadGenerationTarget(
      collection,
      source,
      conversation().key,
    );
    await chats.appendStoredThreadExchange(target, 'Locally authored follow-up', response);
    for (let repeat = 0; repeat < 2; repeat++) {
      await store.replaceImportedFiles(collection, [
        file([
          {
            ...conversation(),
            turns: [{ user: 'Updated imported question' }, { ai: 'New imported answer' }],
          },
        ]),
      ]);
      const [saved] = await store.getStoredThreads(collection, source);
      const turns = JSON.parse(saved.turnsJson);
      assert.equal(turns.length, 4);
      assert.equal(turns[3].ai, response.content);
      const chunks = await rawChunks(collection);
      assert.equal(chunks.filter((row) => row.document === response.content).length, 1);
      assert.equal(chunks.find((row) => row.document === response.content).turnIndex, '3');
    }
    await store.replaceImportedFiles(
      collection,
      [file([conversation('Different imported conversation', 'openai:new-id')])],
      { clearFirst: true },
    );
    assert.equal((await store.getStoredThreads(collection, source)).length, 2);
    assert.equal(
      (await store.keywordSearchCollection(collection, 'Locally authored answer')).length,
      1,
    );
    await store.replaceImportedFiles(collection, [], { clearFirst: true });
    assert.equal((await store.getStoredThreads(collection, source)).length, 1);
    assert.equal(
      (await store.keywordSearchCollection(collection, 'Locally authored answer')).length,
      1,
    );
  });

  it('forks a positional key when the export is a different conversation', async () => {
    const collection = 'positional';
    await store.replaceImportedFiles(collection, [
      file([conversation('First archive question', 'google:0')]),
    ]);
    const target = await chats.resolveStoredThreadGenerationTarget(collection, source, 'google:0');
    await chats.appendStoredThreadExchange(target, 'Local follow-up for first archive', response);
    await store.replaceImportedFiles(collection, [
      file([conversation('Entirely different archive', 'google:0')]),
    ]);
    const rows = await store.getStoredThreads(collection, source);
    assert.equal(rows.length, 2);
    assert.equal(
      JSON.parse(rows.find((row) => row.conversationKey === 'google:0').turnsJson).length,
      1,
    );
    assert.equal(
      JSON.parse(rows.find((row) => row.conversationKey !== 'google:0').turnsJson).at(-1).ai,
      response.content,
    );
  });

  it('leaves the previous archive intact when its atomic merge fails', async (t) => {
    const collection = 'atomic_archive';
    await store.replaceImportedFiles(collection, [file()]);
    interceptMerge(t, (data, execute) => {
      if (data[0]?.collection === collection) throw new Error('synthetic archive write failure');
      return execute();
    });
    await assert.rejects(
      store.replaceImportedFiles(collection, [file([conversation('Replacement text')])]),
      /synthetic archive/,
    );
    assert.equal(
      JSON.parse((await store.getStoredThreads(collection, source))[0].turnsJson)[0].user,
      'Original archived question',
    );
    assert.equal((await rawChunks(collection))[0].document, 'Original archived question');
  });

  it('keeps old chunks on failed replacement and recovers the new archive', async (t) => {
    const collection = 'atomic_vectors';
    await store.replaceImportedFiles(collection, [file()]);
    let fail = true;
    interceptMerge(t, (data, execute) => {
      if (fail && data[0]?.document === 'Replacement vector text')
        throw new Error('synthetic vector failure');
      return execute();
    });
    await assert.rejects(
      store.replaceImportedFiles(collection, [file([conversation('Replacement vector text')])]),
      /synthetic vector/,
    );
    assert.equal((await rawChunks(collection))[0].document, 'Original archived question');
    assert.equal((await rawThreads(collection))[0].indexPending, 'all');
    assert.deepEqual(await store.keywordSearchCollection(collection, 'Original'), []);
    fail = false;
    await store.recoverPendingIndexes();
    assert.equal((await rawChunks(collection))[0].document, 'Replacement vector text');
    assert.equal((await rawThreads(collection))[0].indexPending, '');
  });

  it('does not clear a collection when folder validation or cancellation fails', async () => {
    const collection = 'safe_clear';
    await store.replaceImportedFiles(collection, [file()]);
    const folder = join(root, 'bad-folder');
    await mkdir(folder);
    await writeFile(join(folder, 'broken.json'), '{invalid');
    const result = await ingestFolder(collection, folder, { clearFirst: true });
    assert.equal(result.errors.length, 1);
    assert.equal((await rawChunks(collection))[0].document, 'Original archived question');
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      store.replaceImportedFiles(collection, [], { clearFirst: true, signal: controller.signal }),
      { name: 'AbortError' },
    );
    assert.equal((await rawThreads(collection))[0].indexPending, '');
  });

  it('finishes the second commit when the client aborts after archive publication', async (t) => {
    const collection = 'commit_abort';
    await store.replaceImportedFiles(collection, [file()]);
    const controller = new AbortController();
    interceptMerge(t, async (data, execute) => {
      const result = await execute();
      if (data[0]?.collection === collection) controller.abort();
      return result;
    });
    await store.replaceImportedFiles(
      collection,
      [file([conversation('Committed despite late cancellation')])],
      { signal: controller.signal },
    );
    assert.equal((await rawChunks(collection))[0].document, 'Committed despite late cancellation');
    assert.equal((await rawThreads(collection))[0].indexPending, '');
  });

  it('rejects deletion during generation, including the stored-thread API alias', async () => {
    const chat = await chats.createThreadShelfChat();
    const release = chats.acquireThreadShelfChat(chat.id);
    await assert.rejects(chats.deleteThreadShelfChat(chat.id), chats.ThreadShelfChatBusyError);
    release();
    const target = await chats.resolveStoredThreadGenerationTarget(
      'threadshelf_conversations',
      `threadshelf://chat/${chat.id}`,
      chat.id,
    );
    const releaseAlias = chats.acquireStoredThreadGeneration(target);
    await assert.rejects(chats.deleteThreadShelfChat(chat.id), chats.ThreadShelfChatBusyError);
    releaseAlias();
    // Simulate a crash after copying a legacy chat but before removing its source.
    await store.replaceThreadsForFile(
      '__threadshelf_chats',
      `threadshelf://chat/${chat.id}`,
      'threadshelf',
      [
        {
          key: chat.id,
          title: 'Leftover legacy copy',
          turns: [],
          createdInThreadShelf: true,
        },
      ],
    );
    await chats.deleteThreadShelfChat(chat.id);
    await assert.rejects(chats.getThreadShelfChat(chat.id), chats.ThreadShelfChatNotFoundError);
  });

  it('serializes deletion behind an in-flight index and never recreates deleted chunks', async (t) => {
    const chat = await chats.createThreadShelfChat('Delete race', [
      { user: 'Original locally stored message' },
    ]);
    const sourceFile = `threadshelf://chat/${chat.id}`;
    await store.updateStoredThreadFromCurrent(
      'threadshelf_conversations',
      sourceFile,
      chat.id,
      (current) => ({
        provider: 'threadshelf',
        conversation: {
          key: chat.id,
          title: chat.title,
          createdInThreadShelf: true,
          turns: [
            ...JSON.parse(current.turnsJson),
            { ai: 'Queued answer for deletion', createdInThreadShelf: true },
          ],
        },
      }),
    );
    let entered;
    const barrier = new Promise((resolve) => {
      entered = resolve;
    });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    interceptMerge(t, async (data, execute) => {
      if (data.some((row) => row.document === 'Queued answer for deletion')) {
        entered();
        await gate;
      }
      return execute();
    });
    const indexing = store.indexStoredFile('threadshelf_conversations', sourceFile);
    await barrier;
    const deleting = chats.deleteThreadShelfChat(chat.id);
    release();
    await Promise.all([indexing, deleting]);
    await store.recoverPendingIndexes();
    assert.equal(
      (await rawChunks('threadshelf_conversations')).filter((row) => row.sourceFile === sourceFile)
        .length,
      0,
    );
    assert.equal(
      (await rawThreads('threadshelf_conversations')).filter((row) => row.sourceFile === sourceFile)
        .length,
      0,
    );
  });

  it('retains an empty tombstone if deletion fails, then clears it on recovery', async (t) => {
    const collection = 'delete_retry';
    await store.replaceImportedFiles(collection, [file()]);
    const table = await db.openTable(collection);
    const prototype = Object.getPrototypeOf(table);
    const original = prototype.delete;
    let fail = true;
    t.mock.method(prototype, 'delete', function (where) {
      if (fail && where === `sourceFile = '${source.replaceAll("'", "''")}'`)
        throw new Error('synthetic delete failure');
      return original.call(this, where);
    });
    await assert.rejects(store.deleteStoredFile(collection, source), /synthetic delete/);
    const [tombstone] = await rawThreads(collection);
    assert.equal(tombstone.turnsJson, '[]');
    assert.equal(tombstone.indexPending, 'delete');
    assert.deepEqual(await store.getStoredThreads(collection, source), []);
    fail = false;
    await store.recoverPendingIndexes();
    assert.deepEqual(await rawChunks(collection), []);
    assert.deepEqual(await rawThreads(collection), []);
  });

  it('does not retry a failed local index after the saved chat is deleted', async (t) => {
    const chat = await chats.createThreadShelfChat('Failed local index');
    interceptMerge(t, (data, execute) => {
      if (data.some((row) => row.document === 'Failed answer must stay deleted')) {
        throw new Error('synthetic local index failure');
      }
      return execute();
    });
    const result = await chats.appendThreadShelfChatExchange(chat.id, 'Saved before indexing', {
      ...response,
      content: 'Failed answer must stay deleted',
    });
    assert.equal(result.persistence.saved, true);
    assert.equal(result.persistence.indexed, false);
    await chats.deleteThreadShelfChat(chat.id);
    const recovered = await childRun(`
      import { startIndexRecovery, recoverPendingIndexes } from './src/store.ts';
      const stop = startIndexRecovery();
      await recoverPendingIndexes();
      stop();
    `);
    assert.equal(recovered.code, 0, recovered.output);
    const sourceFile = `threadshelf://chat/${chat.id}`;
    assert.equal(
      (await rawChunks('threadshelf_conversations')).filter((row) => row.sourceFile === sourceFile)
        .length,
      0,
    );
    assert.equal(
      (await rawThreads('threadshelf_conversations')).filter((row) => row.sourceFile === sourceFile)
        .length,
      0,
    );
  });

  it('recovers a full collection replacement after process death between tables', async () => {
    const collection = 'restart_clear';
    await store.replaceImportedFiles(collection, [file()]);
    const crashing = await childRun(`
      import { MergeInsertBuilder } from '@lancedb/lancedb';
      import { replaceImportedFiles } from './src/store.ts';
      const original = MergeInsertBuilder.prototype.execute;
      MergeInsertBuilder.prototype.execute = async function(data, options) {
        const result = await original.call(this, data, options);
        if (data.some(row => row.indexPending === 'reset')) process.exit(73);
        return result;
      };
      await replaceImportedFiles('restart_clear', [{ sourceFile: 'synthetic-new-file', provider: 'openai',
        conversations: [{ key: 'new-id', title: 'Restarted archive', turns: [{ user: 'Durable replacement after restart' }] }]
      }], { clearFirst: true });
    `);
    assert.equal(crashing.code, 73, crashing.output);
    const recovered = await childRun(`
      import { recoverPendingIndexes } from './src/store.ts';
      await recoverPendingIndexes();
    `);
    assert.equal(recovered.code, 0, recovered.output);
    const rows = await rawChunks(collection);
    assert.deepEqual(
      rows.map((row) => row.document),
      ['Durable replacement after restart'],
    );
    assert.equal((await rawThreads(collection)).length, 1);
    assert.equal((await rawThreads(collection))[0].indexPending, '');
  });

  it('indexes saved local turns after restart and reads their latest version', async () => {
    const collection = 'restart_local';
    await store.replaceThreadsForFile(collection, source, 'threadshelf', [
      {
        ...conversation('Outdated saved text'),
        createdInThreadShelf: true,
        turns: [{ user: 'Outdated saved text', createdInThreadShelf: true }],
      },
    ]);
    await store.updateStoredThreadFromCurrent(
      collection,
      source,
      conversation().key,
      (current) => ({
        provider: 'threadshelf',
        conversation: {
          key: current.conversationKey,
          title: current.title,
          createdInThreadShelf: true,
          turns: [{ user: 'Latest saved text for recovery', createdInThreadShelf: true }],
        },
      }),
    );
    const result = await childRun(
      `import { recoverPendingIndexes } from './src/store.ts'; await recoverPendingIndexes();`,
    );
    assert.equal(result.code, 0, result.output);
    assert.deepEqual(
      (await rawChunks(collection)).map((row) => row.document),
      ['Latest saved text for recovery'],
    );
  });

  const openRouterExport = (turns) => JSON.stringify({ platform: 'openrouter', turns });

  it('skips an empty export in watch ingest without deleting its archive', async () => {
    const collection = 'empty_watch';
    const folder = join(root, 'empty-watch');
    await mkdir(folder);
    const exportFile = join(folder, 'conversation.json');
    await writeFile(
      exportFile,
      openRouterExport([{ role: 'user', content: 'Archived before the export emptied' }]),
    );
    const first = await ingestFiles(collection, [exportFile]);
    assert.deepEqual(first.errors, []);
    await writeFile(exportFile, openRouterExport([]));
    const second = await ingestFiles(collection, [exportFile]);
    assert.deepEqual(second.skippedFiles, [exportFile]);
    assert.equal((await store.getStoredThreads(collection, exportFile)).length, 1);
    assert.equal(
      (await store.keywordSearchCollection(collection, 'Archived before the export')).length,
      1,
    );
  });

  it('reports a skipped clearFirst replacement and emits intermediate embedding progress', async () => {
    const collection = 'clear_progress';
    const folder = join(root, 'clear-progress');
    await mkdir(folder);
    const valid = join(folder, 'valid.json');
    await writeFile(
      valid,
      openRouterExport([
        { role: 'user', content: 'Replacement question with enough text' },
        { role: 'assistant', content: 'Replacement answer with enough text' },
      ]),
    );
    const events = [];
    const replaced = await ingestFolder(collection, folder, {
      clearFirst: true,
      onProgress: (event) => events.push(event),
    });
    assert.equal(replaced.replacementSkipped, undefined);
    const embedding = events.filter((event) => event.embeddingTotal !== undefined);
    assert.ok(embedding.some((event) => event.progressPercent > 0 && event.progressPercent < 100));
    assert.equal(embedding.at(-1).embeddingDone, embedding.at(-1).embeddingTotal);

    await writeFile(join(folder, 'empty.json'), openRouterExport([]));
    const skipped = await ingestFolder(collection, folder, { clearFirst: true });
    assert.equal(skipped.replacementSkipped, true);
    assert.equal(skipped.conversations, 0);
    assert.equal((await store.getStoredThreads(collection, valid)).length, 1);
  });
});
