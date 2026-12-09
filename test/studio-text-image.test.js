import { it } from 'node:test';
import assert from 'node:assert/strict';
import { attachImportedAssets } from '../src/imported-assets.js';
import { parseConversationGroups } from '../src/parser.js';

it('keeps an attached image on a Google AI Studio turn that also has text', () => {
  const chunk = { role: 'user', text: 'Describe this synthetic chart.', driveImage: { id: 'drive-1' } };
  const asset = 'a'.repeat(64) + '.png';
  attachImportedAssets(chunk, [asset]);
  const data = {
    runSettings: { model: 'models/synthetic' },
    chunkedPrompt: { chunks: [chunk, { role: 'model', text: 'A synthetic answer.' }] },
  };
  const parsed = parseConversationGroups(data);
  assert.equal(parsed.error, undefined);
  const [turn] = parsed.conversations[0].turns;
  assert.equal(turn.user, 'Describe this synthetic chart.');
  assert.deepEqual(turn.archiveAssets, [asset]);
});
