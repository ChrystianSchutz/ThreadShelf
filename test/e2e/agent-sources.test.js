import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, appendFile, stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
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
      server = await start();
      await waitForTitleTurns('codex', 3);
      await request('agent-sources/codex/stop', {});
      await assert.rejects(stat(join(config, 'codex.json')), { code: 'ENOENT' });
      await appendFile(session, codexMessage('After disconnect.'));
      await server.stop();
      server = undefined;
      server = await start();
      assert.ok((await request('agent-sources')).every((s) => !s.enabled && !s.watching));
      await waitForTitleTurns('codex', 3);
    } finally {
      await server?.stop();
      await rm(root, { recursive: true, force: true });
    }
  },
);
