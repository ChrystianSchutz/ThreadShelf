import { Router } from 'express';
import { requireLoopback } from './loopback.js';
import { assetId, assetRoot } from '../archive-zip.js';
import { abortOnDisconnect } from './stream-abort.js';

import { createArchiveBackup, restoredPreferencesPath } from '../archive-backup.js';
import { readFile } from 'node:fs/promises';

const router = Router();
router.post('/api/archive/backup', requireLoopback, async (req, res) => {
  const compressed = await createArchiveBackup(req.body, abortOnDisconnect(req, res).signal);
  res.attachment('threadshelf-library.json.gz').send(compressed);
});
router.get('/api/archive/restored-preferences', requireLoopback, async (_req, res) => {
  try {
    res.json(JSON.parse(await readFile(restoredPreferencesPath(), 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    res.json(null);
  }
});
const services = {
  exa: { url: 'https://api.exa.ai/search', key: 'EXA_API_KEY' },
  firecrawl: { url: 'https://api.firecrawl.dev/v2/search', key: 'FIRECRAWL_API_KEY' },
  perplexity: { url: 'https://api.perplexity.ai/search', key: 'PERPLEXITY_API_KEY' },
};
export type WebProvider = keyof typeof services;
export async function searchWeb(
  provider: WebProvider,
  query: string,
  signal: AbortSignal,
  send: typeof fetch = fetch,
) {
  const service = services[provider];
  const key = process.env[service.key];
  if (!key) throw new Error('Set ' + service.key + ' on the server and restart ThreadShelf.');
  const body =
    provider === 'exa'
      ? { query, contents: { highlights: true } }
      : provider === 'firecrawl'
        ? { query, limit: 8 }
        : { query, max_results: 8 };
  const proxy = process.env[service.key.replace('_API_KEY', '_PROXY_URL')]?.trim();
  let endpoint = service.url;
  if (proxy) {
    const url = new URL(proxy);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error('Search proxy must be a loopback HTTP(S) URL.');
    }
    endpoint = url.href.replace(/\/$/, '') + new URL(service.url).pathname;
  }
  const response = await send(endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) throw new Error(provider + ' search returned HTTP ' + response.status);
  const data = await response.json();
  const rows = provider === 'firecrawl' ? data.data?.web : data.results;
  if (!Array.isArray(rows)) throw new Error('Unexpected search response from ' + provider);
  return rows
    .flatMap((r) => {
      if (!r || typeof r.url !== 'string' || !/^https?:\/\//i.test(r.url)) return [];
      const snippet = Array.isArray(r.highlights)
        ? r.highlights.join(' ')
        : (r.snippet ?? r.description ?? '');
      return [
        {
          url: r.url,
          title: String(r.title || r.url).slice(0, 300),
          snippet: String(snippet).slice(0, 1500),
        },
      ];
    })
    .slice(0, 10);
}
router.post('/api/research/web', requireLoopback, async (req, res) => {
  const { provider, query } = req.body ?? {};
  if (
    typeof provider !== 'string' ||
    !Object.hasOwn(services, provider) ||
    typeof query !== 'string' ||
    !query.trim() ||
    query.length > 2000
  )
    return res
      .status(400)
      .json({ error: 'Choose a search provider and enter a query of 1–2000 characters.' });
  const controller = abortOnDisconnect(req, res);
  try {
    res.json({
      results: await searchWeb(
        provider as WebProvider,
        query.trim(),
        AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
      ),
    });
  } catch (error) {
    if (!res.destroyed) res.status(502).json({ error: (error as Error).message });
  }
});
router.get('/api/archive/attachments/:id', requireLoopback, (req, res) => {
  if (typeof req.params.id !== 'string' || !assetId.test(req.params.id)) return res.sendStatus(404);
  res.set({
    'Content-Security-Policy': "sandbox; default-src 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  });
  // A sandboxed document cannot load Chromium's built-in PDF viewer, so PDFs would open
  // as a blank tab. Download them instead of relaxing the sandbox for imported files.
  if (req.params.id.endsWith('.pdf')) res.attachment(req.params.id);
  res.sendFile(req.params.id, { root: assetRoot(), dotfiles: 'allow' });
});
export default router;
