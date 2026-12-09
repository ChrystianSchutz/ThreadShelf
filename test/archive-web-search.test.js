import { it } from 'node:test';
import assert from 'node:assert/strict';
import { searchWeb } from '../src/routes/archive-research.js';
import { compressBackup } from '../src/archive-backup.js';
it('rejects a backup as soon as its UTF-8 representation exceeds the limit', async () => {
  async function* parts() {
    yield '{}';
    yield 'more';
  }
  await assert.rejects(compressBackup(parts(), undefined, 5), { status: 413 });
});
for (const [provider, key, response] of [
  [
    'exa',
    'EXA_API_KEY',
    { results: [{ url: 'https://example.org', title: 'Sample', highlights: ['One', 'two'] }] },
  ],
  [
    'firecrawl',
    'FIRECRAWL_API_KEY',
    { data: { web: [{ url: 'https://example.org', title: 'Sample', description: 'One two' }] } },
  ],
  [
    'perplexity',
    'PERPLEXITY_API_KEY',
    { results: [{ url: 'https://example.org', title: 'Sample', snippet: 'One two' }] },
  ],
])
  it('sends only the typed query to ' + provider, async () => {
    const previous = process.env[key];
    process.env[key] = 'synthetic';
    try {
      const hits = await searchWeb(
        provider,
        'public query',
        new AbortController().signal,
        async (url, init) => {
          const body = JSON.parse(init.body);
          const endpoints = {
            exa: 'https://api.exa.ai/search',
            firecrawl: 'https://api.firecrawl.dev/v2/search',
            perplexity: 'https://api.perplexity.ai/search',
          };
          assert.equal(url, endpoints[provider]);
          assert.equal(init.headers.Authorization, 'Bearer synthetic');
          assert.equal(body.query, 'public query');
          assert.equal(init.redirect, 'error');
          assert.ok(!('messages' in body));
          return Response.json(response);
        },
      );
      assert.deepEqual(hits, [{ url: 'https://example.org', title: 'Sample', snippet: 'One two' }]);
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });
