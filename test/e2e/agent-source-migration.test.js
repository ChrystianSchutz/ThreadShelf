import { it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFile, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { dataPath } from '../../src/paths.ts';
import { startApiServer } from './helpers.js';

const exec = promisify(execFile);

async function post(base, route, body = {}) {
  const res = await fetch(base + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200, route);
  return res;
}

async function waitForPassage(base, query) {
  const url = new URL('/api/search', base);
  url.search = new URLSearchParams({ collection: 'codex', q: query, keywordBoost: '1' });
  const deadline = Date.now() + 60_000;
  let lastSearch;
  while (Date.now() < deadline) {
    const res = await fetch(url);
    if (res.ok) {
      const { results } = await res.json();
      lastSearch = results.map((item) => item.document);
      const hit = results.find((result) => result.document.includes(query));
      if (hit) return hit.metadata;
    }
    await delay(250);
  }
  const status = await (await fetch(base + '/api/agent-sources')).json();
  assert.fail(JSON.stringify({ query, lastSearch, status }));
}

it('keeps a bookmarked agent conversation searchable across backup, restore and reimport', async () => {
  const root = await mkdtemp(join(tmpdir(), 'threadshelf-source-migration-'));
  const home = join(root, 'codex-home');
  const sessions = join(home, 'sessions', '2026', '12');
  const file = join(sessions, 'example.jsonl');
  const archive = join(root, 'library.gz');
  const restored = join(root, 'restored');
  const env = {
    CODEX_HOME: home,
    CLAUDE_CONFIG_DIR: join(root, 'claude-home'),
    THREADSHELF_MODEL_CACHE: process.env.THREADSHELF_MODEL_CACHE || dataPath('modelCache'),
  };
  let server;
  try {
    await mkdir(sessions, { recursive: true });
    await copyFile(new URL('../fixtures/codex-session.jsonl', import.meta.url), file);
    server = await startApiServer({ env });
    const preview = await (await post(server.baseUrl, '/api/agent-sources/codex/preview')).json();
    assert.equal(preview.conversations, 1);
    await post(server.baseUrl, '/api/agent-sources/codex/connect', { watch: false });
    const original = await waitForPassage(server.baseUrl, 'Find the sample parser.');
    const pin = {
      collection: 'codex',
      sourceFile: original.sourceFile,
      conversationKey: original.conversationKey,
    };
    const backup = await post(server.baseUrl, '/api/archive/backup', {
      pinnedConversations: [pin],
    });
    await writeFile(archive, Buffer.from(await backup.arrayBuffer()));
    await server.stop();
    server = undefined;

    const verification = await exec(process.execPath, [
      '--import',
      'tsx',
      'src/backup-cli.ts',
      'verify',
      archive,
    ]);
    assert.match(verification.stdout, /Conversations: 1\b/);
    await exec(process.execPath, ['--import', 'tsx', 'src/restore-cli.ts', archive, restored]);
    const movedHome = join(root, 'new-computer');
    const movedSessions = join(movedHome, 'sessions', '2026', '12');
    await mkdir(movedSessions, { recursive: true });
    const movedFile = join(movedSessions, 'renamed.jsonl');
    await copyFile(file, movedFile);
    server = await startApiServer({
      env: {
        ...env,
        CODEX_HOME: movedHome,
        THREADSHELF_DATA_DIR: restored,
        LANCEDB_PATH: join(restored, 'lancedb'),
        COLLECTIONS_PATH: join(restored, 'collections.json'),
        MASTER_PROMPTS_PATH: join(restored, 'master-prompts.json'),
        UPLOADS_DIR: join(restored, 'uploads'),
      },
    });
    const prefs = await (await fetch(server.baseUrl + '/api/archive/restored-preferences')).json();
    const [restoredPin] = prefs.pinnedConversations;
    assert.match(restoredPin.sourceFile, /^archive:\/\//);
    const updatedPrompt = 'Run the migration acceptance suite.';
    await appendFile(
      movedFile,
      '\n' +
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: updatedPrompt }],
          },
        }) +
        '\n',
    );
    const folderPreview = new URL('/api/ingest-preview', server.baseUrl);
    folderPreview.search = new URLSearchParams({ collection: 'codex', folderPath: movedSessions });
    const previewResponse = await fetch(folderPreview);
    assert.equal(previewResponse.status, 200);
    const { entries } = await previewResponse.json();
    assert.deepEqual(
      entries.map((entry) => [entry.provider, entry.conversations, entry.status]),
      [['codex', 1, 'reindex']],
    );
    const duplicate = join(movedSessions, 'second-copy.jsonl');
    await copyFile(movedFile, duplicate);
    const additive = await fetch(folderPreview);
    assert.equal(additive.status, 200);
    assert.deepEqual(
      (await additive.json()).entries.map((entry) => entry.status),
      ['new', 'new'],
    );
    folderPreview.searchParams.set('clearFirst', 'true');
    const destructive = await fetch(folderPreview);
    assert.equal(destructive.status, 409);
    assert.match((await destructive.json()).error, /multiple restored sources or input files/i);
    await rm(duplicate);
    await post(server.baseUrl, '/api/agent-sources/codex/connect', { watch: false });
    const updated = await waitForPassage(server.baseUrl, updatedPrompt);
    assert.equal(updated.sourceFile, restoredPin.sourceFile);
    assert.equal(updated.conversationKey, restoredPin.conversationKey);
    const pointer = new URLSearchParams({
      collection: 'codex',
      sourceFile: restoredPin.sourceFile,
      conversationKey: restoredPin.conversationKey,
    });
    const thread = await (await fetch(server.baseUrl + '/api/thread?' + pointer)).json();
    assert.deepEqual(
      thread.turns.map((t) => t.user || t.ai),
      ['Find the sample parser.', 'The sample parser is local.', updatedPrompt],
    );
  } finally {
    await server?.stop();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
