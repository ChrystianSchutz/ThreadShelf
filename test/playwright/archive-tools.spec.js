import { test, expect } from './fixtures.js';

test('restoring bookmarks in the original browser uses the migrated conversation link', async ({
  appPage: page,
  serverContext,
}) => {
  const bookmark = {
    id: 'saved',
    sourceFile: 'original.json',
    collection: 'sample',
    conversationKey: 'openai:sample',
    matchIdx: 0,
    text: 'Saved text',
    tag: '',
  };
  await page.evaluate((passage) => {
    localStorage.setItem(
      'threadshelf:ui',
      JSON.stringify({ state: { passages: [passage] }, version: 0 }),
    );
  }, bookmark);
  const restored = { ...bookmark, sourceFile: 'archive://' + 'a'.repeat(64) };
  await page.route('**/api/archive/restored-preferences', (route) =>
    route.fulfill({ json: { passages: [restored], pinnedConversations: [], savedSearches: [] } }),
  );
  await page.goto(serverContext.baseUrl + '/settings');
  await page.getByText('Restore on another computer', { exact: true }).click();
  await page.getByRole('button', { name: 'Restore browser bookmarks' }).click();
  await expect
    .poll(() =>
      page.evaluate(() => JSON.parse(localStorage.getItem('threadshelf:ui')).state.passages),
    )
    .toEqual([restored]);
  await page.route('**/api/thread?**', (route) =>
    route.fulfill({ json: { turns: [{ user: 'New upstream message' }, { ai: 'Saved text' }] } }),
  );
  await page.goto(serverContext.baseUrl + '/search/all');
  await page.locator('.archive-tools summary').click();
  await page.getByRole('link', { name: 'Saved text' }).click();
  await expect(page.locator('.turn[data-matched="true"]')).toContainText('Saved text');
  expect(new URL(page.url()).searchParams.get('passageId')).toBe('saved');
});

test('asks the local model with real citations, bookmarks a turn and issues an independent web query', async ({
  appPage: page,
}) => {
  await page.route('**/api/generation/models?provider=llama-cpp', (route) =>
    route.fulfill({
      json: { models: [{ id: 'fixture', name: 'Fixture', provider: 'llama-cpp' }] },
    }),
  );
  await page.route('**/api/generation/chat', async (route) => {
    const input = route.request().postDataJSON();
    expect(input.provider).toBe('llama-cpp');
    expect(input.ephemeral).toBe(true);
    expect(input.prompt).toContain('[1]');
    await route.fulfill({ json: { content: 'See the saved exchange [1].' } });
  });
  const panel = page.locator('.archive-tools');
  await panel.locator('summary').click();
  await panel.getByLabel('Question about this collection').fill('sample parser');
  await panel.getByRole('button', { name: 'Ask locally' }).click();
  await panel.getByRole('link', { name: '[1]', exact: true }).click();
  const matched = page.locator('.turn[data-matched="true"]');
  await expect(matched).toBeVisible();
  page.once('dialog', (dialog) => dialog.accept('decision'));
  await matched.getByRole('button', { name: 'bookmark', exact: true }).click();
  await page.goBack();
  await panel.locator('summary').click();
  await expect(panel.getByRole('link', { name: /decision/ })).toBeVisible();
  await panel.getByLabel('Search source').selectOption('perplexity');
  await panel.getByLabel('Web query').fill('public documentation');
  await page.route('**/api/research/web', async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      provider: 'perplexity',
      query: 'public documentation',
    });
    await route.fulfill({
      json: {
        results: [{ url: 'https://example.org', title: 'Documentation', snippet: 'Example.' }],
      },
    });
  });
  await panel.getByRole('button', { name: 'Search perplexity' }).click();
  await expect(panel.getByRole('link', { name: 'Documentation' })).toHaveAttribute(
    'href',
    'https://example.org',
  );
});

test('OpenRouter bookmark saves the rendered chat to the local archive', async ({
  appPage: page,
  serverContext,
  context,
}) => {
  await page.goto(serverContext.baseUrl + '/indexing');
  const setup = page.getByRole('button', { name: 'Set up one-click capture' });
  if (!(await setup.isVisible()))
    await page.locator('summary').filter({ hasText: 'Where to get your data' }).click();
  await setup.click();
  const link = page.getByText('Save to ThreadShelf', { exact: true });
  await expect(link).toHaveAttribute('href', /^javascript:/);
  const href = await link.getAttribute('href');
  await context.route('https://openrouter.ai/chat?room=fixture', (r) =>
    r.fulfill({
      contentType: 'text/html',
      body: '<title>Capture fixture</title><article data-testid="user-message"><p>Preserve this message.</p></article>',
    }),
  );
  await page.goto('https://openrouter.ai/chat?room=fixture');
  const popupPromise = page.waitForEvent('popup');
  await page.evaluate((code) => {
    const a = document.createElement('a');
    a.href = code;
    document.body.append(a);
    a.click();
  }, href);
  const popup = await popupPromise;
  await expect(popup.locator('#status')).toHaveText('Saved to the OpenRouter collection.', {
    timeout: 60000,
  });
});
