import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, expect } from './fixtures.js';

test('previews a local session and opens the indexed collection from Add data', async ({
  appPage,
  serverContext,
}) => {
  const folder = join(serverContext.tempRoot, 'claude-home', 'projects', 'sample');
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, 'sample.jsonl'),
    JSON.stringify({
      sessionId: 'example-session',
      type: 'user',
      message: { role: 'user', content: 'A synthetic project update.' },
    }) + '\n',
  );
  await appPage.locator('#indexingNavBtn').click();
  await appPage.getByText('Connect Codex or Claude Code sessions').click();
  const source = appPage.getByRole('region', { name: 'Claude Code sessions' });
  await source.getByRole('button', { name: 'Preview sessions' }).click();
  await expect(source.getByText('Conversations: 1 · JSONL files: 1 · Skipped: 0')).toBeVisible();
  await source.getByRole('button', { name: 'Import into claude_code' }).click();
  await expect(appPage.locator('#collection-claude_code')).toBeVisible({ timeout: 30000 });
  await expect(source.getByText('Conversations updated: 1.')).toBeVisible();
  await appPage.locator('#collection-claude_code').click();
  await expect(
    appPage.getByText('A synthetic project update.', { exact: true }).first(),
  ).toBeVisible();
});
