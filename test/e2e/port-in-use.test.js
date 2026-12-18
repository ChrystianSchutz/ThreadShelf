import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { repoRoot, stopChildProcess } from './helpers.js';

describe('server start on a busy port', () => {
  it('exits with a clear error instead of reporting a server that does not listen', async () => {
    const blocker = createServer();
    await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const port = String(blocker.address().port);
    const tempRoot = await mkdtemp(join(tmpdir(), 'threadshelf-port-'));
    const output = [];
    const server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      cwd: repoRoot,
      env: {
        ...process.env,
        PORT: port,
        HOST: '127.0.0.1',
        THREADSHELF_DATA_DIR: tempRoot,
        THREADSHELF_AGENT_SOURCES_DIR: join(tempRoot, 'agent-sources'),
        CODEX_HOME: join(tempRoot, 'codex-home'),
        CLAUDE_CONFIG_DIR: join(tempRoot, 'claude-home'),
        THREADSHELF_DISABLE_DEFAULT_MODEL_PATHS: '1',
        OPENROUTER_API_KEY: '',
        THREADSHELF_API_KEY: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout.on('data', (chunk) => output.push(String(chunk)));
    server.stderr.on('data', (chunk) => output.push(String(chunk)));
    let timer;
    try {
      const code = await Promise.race([
        new Promise((resolve) => server.once('exit', resolve)),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve('still running'), 60_000);
        }),
      ]);
      clearTimeout(timer);
      const text = output.join('');
      assert.notEqual(code, 'still running', `server kept running on a busy port:\n${text}`);
      assert.notEqual(code, 0);
      assert.match(text, new RegExp(`Port ${port} is already in use`));
      assert.doesNotMatch(text, /Server: http:/);
    } finally {
      await stopChildProcess(server);
      await new Promise((resolve) => blocker.close(resolve));
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
