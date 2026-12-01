import { describe, it } from 'node:test';
import assert from 'node:assert';
import { searchResultComparator } from '../src/services/search.js';

const result = (document, distance) => ({
  id: document,
  document,
  distance,
  metadata: { sourceFile: 'fixture.json', role: 'ai', turnIndex: '0' },
});

describe('cross-collection search ranking', () => {
  it('orders by vector distance when keyword boost is disabled', () => {
    const rows = [result('far result', 0.7), result('near result', 0.1)];
    rows.sort(searchResultComparator('exact phrase', false));
    assert.deepStrictEqual(
      rows.map((row) => row.document),
      ['near result', 'far result'],
    );
  });

  it('favours an exact phrase when semantic distances are close', () => {
    const rows = [
      result('semantically near result', 0.46),
      result('A farther EXACT PHRASE match', 0.5),
    ];
    rows.sort(searchResultComparator('exact phrase', true));
    assert.deepStrictEqual(
      rows.map((row) => row.document),
      ['A farther EXACT PHRASE match', 'semantically near result'],
    );
  });

  it('keeps a stronger semantic answer ahead of a loosely related phrase mention', () => {
    const rows = [result('Excerpt: reset the queue', 0.55), result('Restart pending jobs', 0.12)];
    rows.sort(searchResultComparator('reset the queue', true));
    assert.strictEqual(rows[0].document, 'Restart pending jobs');
  });

  for (const query of [
    'E_JOB_42',
    'getAllCollections',
    'ECONNREFUSED',
    'TypeError: x is not a function',
    'connect ECONNREFUSED 127.0.0.1:5432',
    'npm ERR! code ERESOLVE',
    '"exact log excerpt"',
  ]) {
    it(`retains exact-match priority for ${query}`, () => {
      const rows = [result('relevant context', 0.05), result('Log: ' + query.toLowerCase(), 0.6)];
      rows.sort(searchResultComparator(query, true));
      assert.strictEqual(rows[0].document, 'Log: ' + query.toLowerCase());
    });
  }

  it('does not prioritize an ordinary sentence with punctuation as a code literal', () => {
    const rows = [result('cache settings', 0.1), result('See also Cache: how to refresh?', 0.8)];
    rows.sort(searchResultComparator('Cache: how to refresh?', true));
    assert.strictEqual(rows[0].document, 'cache settings');
  });

  it('uses distance as the tie-breaker between equally boosted results', () => {
    const rows = [result('exact phrase farther', 0.6), result('exact phrase nearer', 0.2)];
    rows.sort(searchResultComparator('exact phrase', true));
    assert.deepStrictEqual(
      rows.map((row) => row.document),
      ['exact phrase nearer', 'exact phrase farther'],
    );
  });
});
