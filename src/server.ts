import './env.js';
import express from 'express';
import apiRouter from './routes/index.js';
import { requireLocalOrigin } from './routes/local-origin.js';
import { requireLoopback } from './routes/loopback.js';
import { createLocalApiRouter } from './routes/local-api.js';
import { startLocalApiNetworkListener } from './local-api-network.js';
import { dataDir, packagePath } from './paths.js';
import { startIndexRecovery } from './store.js';
import { agentSources } from './agent-sources.js';
import { spaFallback } from './spa-fallback.js';

const app = express();
// Mounted ahead of the app-wide body parser: inference requests carry whole
// conversations (and base64 images), so /v1 parses JSON with its own limit.
app.use('/v1', createLocalApiRouter('local'));
app.post(
  '/api/archive/backup',
  requireLocalOrigin,
  requireLoopback,
  express.json({ limit: '16mb' }),
);
app.use(express.json({ limit: '512kb' }));

// Package assets resolve against the installed module, never process.cwd():
// `npx threadshelf` runs from whatever directory the user happens to be in.
const PUBLIC = packagePath('public');
app.use(express.static(PUBLIC));
// Serve the browser-console export scripts so the UI can offer a "copy script"
// button (e.g. the OpenRouter exporter). Read-only static files.
app.use('/scripts', express.static(packagePath('scripts')));

app.use('/api', requireLocalOrigin);

app.use(apiRouter);

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.get(/.*/, spaFallback(PUBLIC));

app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('Express error', err);
  if (err.name === 'MulterError') {
    return res.status(400).json({ error: err.message });
  }
  // Body-parser failures (malformed JSON, a body over the limit) are client errors.
  const status = (err as { status?: unknown }).status;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return res.status(status).json({ error: err.message });
  }
  res.status(500).json({ error: err?.message || 'Server error' });
});

const portArg = process.argv[2];
const PORT = Number(portArg ?? process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';

app.listen(PORT, HOST, (error?: Error) => {
  // Express 5 passes listen errors here; without this check a busy port still
  // printed the server address and the process quietly did nothing.
  if (error) {
    const code = (error as NodeJS.ErrnoException).code;
    console.error(
      code === 'EADDRINUSE'
        ? `Port ${PORT} is already in use. Start ThreadShelf on another port, for example: npx threadshelf --port ${PORT + 1}`
        : `Could not start the server on ${HOST}:${PORT}: ${error.message}`,
    );
    process.exit(1);
  }
  startIndexRecovery();
  for (const source of Object.values(agentSources)) source.monitor();
  void startLocalApiNetworkListener(PORT);
  console.log(`Server: http://localhost:${PORT}`);
  console.log('Data directory:', dataDir());
});
