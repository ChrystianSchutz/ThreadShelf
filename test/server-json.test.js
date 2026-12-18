import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

test('server.json matches package.json for the MCP Registry', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const server = JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8'));
  assert.equal(pkg.mcpName, server.name);
  assert.ok(pkg.files.includes('server.json'));
  execFileSync(process.execPath, ['scripts/sync-server-json.js', '--check'], {
    cwd: new URL('..', import.meta.url),
  });
});
