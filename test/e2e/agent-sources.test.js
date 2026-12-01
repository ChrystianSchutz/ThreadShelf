import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, appendFile, stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startApiServer } from './helpers.js';

it(
  'previews local sessions and follows changes across server restarts only after opting in',
  { timeout: 180_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'threadshelf-session-e2e-'));
    const config = join(root, 'subscriptions');
    const codex = join(root, 'codex-home');
    const claude = join(root, 'claude-home');
    const cdir = join(codex, 'sessions', '2026', '12', '01');
    const pdir = join(claude, 'projects', 'demo');
    const codexMessage = (text) =>
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
      }) + '\n';
    const claudeMessage =
      JSON.stringify({
        type: 'user',
        sessionId: 'demo-claude',
        message: { role: 'user', content: 'Synthetic Claude prompt.' },
      }) + '\n';
    const session = join(cdir, 'sample.jsonl');
    const env = {
      CODEX_HOME: codex,
      CLAUDE_CONFIG_DIR: claude,
      THREADSHELF_AGENT_SOURCES_DIR: config,
      LANCEDB_PATH: join(root, 'db'),
      COLLECTIONS_PATH: join(root, 'collections.json'),
    };
    let server;
    let standby;
    const start = () => startApiServer({ env, portBase: 27000 });
    const request = async (path, body) => {
      const res = await fetch(
        server.baseUrl + '/api/' + path,
        body === undefined
          ? undefined
          : {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            },
      );
      assert.equal(res.status, 200);
      return res.json();
    };
    async function waitForTitleTurns(collection, expected, title) {
      for (let n = 0; n < 150; n++) {
        const res = await fetch(server.baseUrl + '/api/files?collection=' + collection);
        if (res.ok) {
          const { files } = await res.json();
          if (files?.some((f) => f.turnCount === expected && (!title || f.title === title))) return;
        }
        await delay(250);
      }
      assert.fail('Timed out waiting for ' + collection + ' to contain ' + expected + ' turns');
    }
    try {
      await mkdir(cdir, { recursive: true });
      await mkdir(pdir, { recursive: true });
      await writeFile(
        session,
        JSON.stringify({ type: 'session_meta', payload: { id: 'demo-codex' } }) +
          '\n' +
          codexMessage('Original synthetic Codex prompt.'),
      );
      await writeFile(join(pdir, 'sample.jsonl'), claudeMessage);
      await writeFile(join(pdir, 'ignored.json'), '{}');
      await mkdir(join(pdir, 'subagents'));
      await writeFile(join(pdir, 'subagents', 'worker.jsonl'), claudeMessage);
      server = await start();
      standby = await startApiServer({ env, portBase: 29000 });
      assert.ok((await request('agent-sources')).every((s) => s.available && !s.enabled));
      for (const id of ['codex', 'claude-code'])
        assert.deepEqual(await request('agent-sources/' + id + '/preview', {}), {
          files: 1,
          conversations: 1,
          skipped: 0,
        });
      await assert.rejects(stat(config), { code: 'ENOENT' });
      await request('agent-sources/claude-code/connect', { watch: false });
      await waitForTitleTurns('claude_code', 1);
      await assert.rejects(stat(join(config, 'claude-code.json')), { code: 'ENOENT' });
      await request('agent-sources/codex/connect', { watch: true });
      await waitForTitleTurns('codex', 1);
      const state = async (ctx) =>
        (await fetch(ctx.baseUrl + '/api/agent-sources').then((r) => r.json())).find(
          (s) => s.id === 'codex',
        );
      assert.equal((await state(server)).watching, true);
      for (let n = 0; n < 40 && !(await state(standby)).enabled; n++) await delay(250);
      assert.equal((await state(standby)).watching, false);
      assert.equal((await state(standby)).enabled, true);
      for (const [route, method] of [
        ['collections/codex/clear', 'POST'],
        ['collections/codex', 'DELETE'],
      ]) {
        const res = await fetch(standby.baseUrl + '/api/' + route, { method });
        assert.equal(res.status, 409);
        assert.match((await res.json()).error, /source is in use/);
      }
      const replace = await fetch(standby.baseUrl + '/api/ingest-progress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderPath: cdir, collection: 'codex', clearFirst: true }),
      });
      const result = JSON.parse((await replace.text()).trim().split('\n').at(-1)).result;
      assert.ok(result.errors.some((e) => e.includes('source is in use')));
      assert.equal(result.replacementSkipped, true);
      assert.equal(result.conversations, 0);
      assert.match(result.replacementBlocked, /Stop its automatic updates/);
      await assert.rejects(
        promisify(execFile)(
          process.execPath,
          ['--import', 'tsx', 'src/ingest-cli.ts', cdir, 'codex', '--', '--clear'],
          {
            env: { ...process.env, ...env },
          },
        ),
        (e) => e.code === 2 && /source is in use/.test(e.stdout),
      );
      await appendFile(session, codexMessage('Added while watching.'));
      await waitForTitleTurns('codex', 2);
      const later = join(cdir, 'new-day');
      await mkdir(later);
      await writeFile(
        join(later, 'second.jsonl'),
        JSON.stringify({ type: 'session_meta', payload: { id: 'later' } }) +
          '\n' +
          codexMessage('New synthetic session.'),
      );
      await waitForTitleTurns('codex', 1, 'New synthetic session.');
      await server.stop();
      server = undefined;
      await appendFile(session, codexMessage('Added offline.'));
      server = standby;
      standby = undefined;
      await waitForTitleTurns('codex', 3);
      assert.equal((await state(server)).watching, true);
      standby = await startApiServer({ env, portBase: 27000 });
      const stopped = await fetch(standby.baseUrl + '/api/agent-sources/codex/stop', {
        method: 'POST',
      });
      assert.equal(stopped.status, 200);
      for (let n = 0; n < 40 && (await state(server)).watching; n++) await delay(250);
      assert.equal((await state(server)).watching, false);
      await assert.rejects(stat(join(config, 'codex.json')), { code: 'ENOENT' });
      await appendFile(session, codexMessage('After disconnect.'));
      await server.stop();
      server = undefined;
      server = await start();
      assert.ok((await request('agent-sources')).every((s) => !s.enabled && !s.watching));
      await waitForTitleTurns('codex', 3);
      assert.equal(
        (await fetch(server.baseUrl + '/api/collections/codex', { method: 'DELETE' })).status,
        200,
      );
    } finally {
      await server?.stop();
      await standby?.stop();
      await rm(root, { recursive: true, force: true });
    }
  },
);
