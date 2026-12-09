# Local search-quality benchmark

`npm run bench:search` measures retrieval quality against a small, wholly synthetic
Anthropic-format export corpus in `benchmarks/search/corpus/`. The companion
`queries.json` gives each query's category and expected `conversationKey` values.
The corpus has 40 conversations and 105 indexed chunks, including three longer
conversations and 23 distractors. The distractors use near-duplicate topics,
shared vocabulary, and misleading titles while answering a different question.
It covers English, Polish, exact identifiers, a rare model label,
thinking turns, and assistant summaries of tool use. The parser intentionally
does not index raw tool-call payloads; the tool-use queries target indexed
assistant summaries.

```bash
npm run bench:search
npm run bench:search -- --check
```

The first run may download the existing multilingual embedding model into
`.benchmark-output/model-cache/`. Later runs reuse that cache. The runner uses a
new operating-system temporary directory for `LANCEDB_PATH`, data, uploads,
and the collection registry, then removes it. It never ingests an existing user
collection. The per-run JSON and local HTML heatmap are
`.benchmark-output/search/latest.json` and `latest.html` (ignored by Git).
Ingest time is reported separately from search latency; the query model
is warmed up before timing.

Each mode receives all 20 queries: semantic, exact-substring keyword, and
semantic with the existing keyword boost. The runner requests up to 100 chunk
hits and ranks **distinct conversations** by their first returned chunk. For a
query, Recall@k is the fraction of its expected conversation keys in the first
`k` unique conversations. MRR is the reciprocal rank of its first relevant
conversation, or zero if none was returned. Category and overall scores are
query averages. p50/p95 latency uses the nearest-rank percentile of wall-clock
query times, including embedding for semantic modes. Latency is informational;
it is not a regression gate and varies by machine and cache state.

The checked-in `benchmarks/search/baseline.json` records the current run's
scores. `--check` verifies that the corpus/query hash and query count match the
baseline, then fails if Recall@5 or MRR falls by more than **0.10 absolute
points** in any mode's overall score or any category. Intentional corpus or
query changes require inspecting the full report and refreshing the baseline:

```bash
npm run bench:search -- --write-baseline
```

## Ranking results

On the 40-conversation corpus, keyword boost discounts cosine distance by 10%
for a chunk containing the full query. Exact matches still take priority for a
code-like token (such as a filename, version, camel-case symbol or uppercase error code)
and for quoted queries and diagnostics such as `TypeError:`, `ECONNREFUSED` or `npm ERR!`.
The same ranking applies within one collection and across collections.

| Keyword boost on the same 20 queries | Before | After |
| --- | ---: | ---: |
| Cache invalidation answer rank | 2 | 1 |
| Overall Recall@1 | 0.775 | 0.825 |
| Overall Recall@5 | 0.950 | 0.950 |
| Overall MRR | 0.882 | 0.907 |
| Identifier Recall@5 / MRR | 1.000 / 0.833 | 1.000 / 0.833 |
| Polish Recall@5 / MRR | 1.000 / 1.000 | 1.000 / 1.000 |

The support ticket quotes the full cache query but describes a preview badge.
The answer about invalidating cache entries now ranks first. The other 19
queries retained their expected conversation ranks in the top ten. The
resumable-download answer still ranks seventh. Plain semantic search scores
0.950 Recall@5 and 0.907 MRR; exact substring search scores 0.450 and 0.358.

The benchmark is kept outside `npm run check` because model setup and cache
state can make the first run take longer than a minute.
