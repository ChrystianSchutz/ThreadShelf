import {
  searchCollection,
  keywordSearchCollection,
  keywordResultComparator,
  searchResultComparator,
  type SearchResult,
  type SearchOptions,
} from '../store.js';
import { embedOne } from '../embedding.js';
import { getAllCollections } from './collections.js';
import type { SearchMode } from '../validation.js';

export interface MultiSearchOptions extends SearchOptions {
  readonly model?: string;
  readonly mode?: SearchMode;
}

export const searchAcrossCollections = async (
  query: string,
  collection: string,
  opts: MultiSearchOptions = {},
): Promise<SearchResult[]> => {
  const n = opts.n ?? 15;

  if (opts.mode === 'keyword') {
    return keywordSearchAcrossCollections(query, collection, { ...opts, n });
  }

  // Generate the query vector once. "All collections" used to repeat the
  // exact same model inference for every collection, multiplying latency as a
  // user's archive grew.
  const queryEmbedding = await embedOne(query);

  if (collection === 'all') {
    const collections = await getAllCollections();
    const merged = await Promise.all(
      collections.map(async (name) => {
        const rows = await searchCollection(name, query, { ...opts, n }, queryEmbedding);
        return rows.map((row) => ({
          ...row,
          metadata: { ...row.metadata, collection: name },
        }));
      }),
    );

    // Each collection already applied the exact role/model/date filters.
    const results: SearchResult[] = merged.flat();
    results.sort(searchResultComparator(query, opts.keywordBoost === true));
    return results.slice(0, n);
  }

  const rawResults = await searchCollection(collection, query, { ...opts, n }, queryEmbedding);
  return rawResults.slice(0, n);
};

// Exact substring search. Model/date/role filtering happens inside
// keywordSearchCollection; here we only fan out and merge-rank.
const keywordSearchAcrossCollections = async (
  query: string,
  collection: string,
  opts: MultiSearchOptions,
): Promise<SearchResult[]> => {
  const n = opts.n ?? 15;

  if (collection !== 'all') {
    return keywordSearchCollection(collection, query, opts);
  }

  const collections = await getAllCollections();
  const merged = await Promise.all(
    collections.map(async (name) => {
      const rows = await keywordSearchCollection(name, query, opts);
      return rows.map((row) => ({
        ...row,
        metadata: { ...row.metadata, collection: name },
      }));
    }),
  );

  const results: SearchResult[] = merged.flat();
  results.sort(keywordResultComparator(query));
  return results.slice(0, n);
};

export { searchResultComparator };
