import { spawn } from 'child_process';
import { createServer } from 'net';
import { mkdtemp, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  createMixedFixtureFolder,
  ingestViaNdjson,
  repoRoot,
  stopChildProcess,
  waitForHealth,
} from '../shared/helpers.js';

export { createMixedFixtureFolder, ingestViaNdjson, repoRoot, stopChildProcess, waitForHealth };

// Ask the OS for a free port. Random ports from fixed ranges collided between
// test files running in parallel.
const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

// Callers may still pass portBase; the port now comes from the OS.
export const startApiServer = async ({ prefix = 'threadshelf-e2e-', env = {} } = {}) => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await startApiServerOnce({ prefix, env });
    } catch (error) {
      if (attempt >= 3 || !/already in use/.test(String(error?.message))) throw error;
    }
  }
};

const startApiServerOnce = async ({ prefix, env }) => {
  const tempRoot = await mkdtemp(join(tmpdir(), prefix));
  const port = String(await freePort());
  const baseUrl = `http://127.0.0.1:${port}`;
  const output = [];
  const server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PORT: port,
      HOST: '127.0.0.1',
      LANCEDB_PATH: join(tempRoot, '.lancedb'),
      UPLOADS_DIR: join(tempRoot, '.uploads'),
      COLLECTIONS_PATH: join(tempRoot, '.collections.json'),
      GENERATION_CONFIG_PATH: join(tempRoot, 'generation.json'),
      MASTER_PROMPTS_PATH: join(tempRoot, 'master-prompts.json'),
      OBSIDIAN_CONFIG_PATH: join(tempRoot, 'obsidian.json'),
      THREADSHELF_AGENT_SOURCES_DIR: join(tempRoot, 'agent-sources'),
      CODEX_HOME: join(tempRoot, 'codex-home'),
      CLAUDE_CONFIG_DIR: join(tempRoot, 'claude-home'),
      THREADSHELF_DISABLE_DEFAULT_MODEL_PATHS: '1',
      THREADSHELF_TOOLS_PATH: join(tempRoot, 'tools'),
      // The download directory is always scanned, so a developer's models would leak in.
      THREADSHELF_MODELS_PATH: join(tempRoot, 'models'),
      // Never let a developer's private .env key affect isolated tests.
      OPENROUTER_API_KEY: '',
      // A developer's local API key would lock /v1 in every test.
      THREADSHELF_API_KEY: '',
      // A developer's Strata server must never answer isolated tests.
      STRATA_BASE_URL: 'http://127.0.0.1:9',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  server.stdout.on('data', (chunk) => output.push(String(chunk)));
  server.stderr.on('data', (chunk) => output.push(String(chunk)));

  let exited;
  try {
    // Fail at once when the server exits (for example on a busy port) instead
    // of polling a dead address until the health timeout.
    await Promise.race([
      waitForHealth(baseUrl),
      new Promise((_, reject) => {
        exited = () => reject(new Error(`Server exited before it became healthy (port ${port})`));
        server.once('exit', exited);
      }),
    ]);
    server.off('exit', exited);
  } catch (error) {
    server.off('exit', exited);
    await stopChildProcess(server);
    await rm(tempRoot, { recursive: true, force: true });
    const detail = output.join('');
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}${detail ? `\nServer output:\n${detail}` : ''}`,
    );
  }

  const stop = async () => {
    await stopChildProcess(server);
    await rm(tempRoot, { recursive: true, force: true });
  };

  return { baseUrl, output, server, stop, tempRoot };
};
