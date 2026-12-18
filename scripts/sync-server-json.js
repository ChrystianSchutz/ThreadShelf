#!/usr/bin/env node
// Copies the package.json version into server.json (the MCP Registry entry).
// Runs from the npm `version` lifecycle script, so `npm version patch` keeps
// both files in the same release commit. `--check` only reports a mismatch.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(root + 'package.json', 'utf8'));
const serverPath = root + 'server.json';
const server = JSON.parse(readFileSync(serverPath, 'utf8'));

const stale = [];
if (server.version !== pkg.version) stale.push('version');
for (const entry of server.packages ?? []) {
  if (entry.identifier === pkg.name && entry.version !== pkg.version) stale.push('packages[].version');
}

if (process.argv.includes('--check')) {
  if (stale.length) {
    console.error(`server.json is not at ${pkg.version}: ${stale.join(', ')}`);
    process.exit(1);
  }
  process.exit(0);
}

server.version = pkg.version;
for (const entry of server.packages ?? []) {
  if (entry.identifier === pkg.name) entry.version = pkg.version;
}
writeFileSync(serverPath, JSON.stringify(server, null, 2) + '\n');
console.log(`server.json set to ${pkg.version}`);
