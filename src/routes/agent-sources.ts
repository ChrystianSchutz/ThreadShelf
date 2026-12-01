import { Router } from 'express';
import {
  agentSourceIds,
  agentSources,
  previewAgentSource,
  type AgentSourceId,
} from '../agent-sources.js';
import { requireLoopback } from './loopback.js';

const router = Router();
router.use('/api/agent-sources', requireLoopback);
router.get('/api/agent-sources', async (_req, res) => {
  res.json(await Promise.all(agentSourceIds.map((id) => agentSources[id].status())));
});
router.post('/api/agent-sources/:id/:action', async (req, res) => {
  const id = req.params.id as AgentSourceId;
  if (!agentSourceIds.includes(id)) return res.status(404).json({ error: 'Unknown source.' });
  const source = agentSources[id];
  switch (req.params.action) {
    case 'preview':
      return res.json(await previewAgentSource(id));
    case 'connect':
      if (typeof req.body?.watch !== 'boolean')
        return res.status(400).json({ error: 'Choose whether to watch for changes.' });
      await source.connect(req.body.watch);
      break;
    case 'stop':
      await source.stop();
      break;
    default:
      return res.status(404).json({ error: 'Unknown action.' });
  }
  return res.json(await source.status());
});
export default router;
