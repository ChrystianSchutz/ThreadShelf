# Backlog

Open findings that did not block a release. Newest first.

| Added | Source | Severity | Finding | Where |
|---|---|---|---|---|
| 2026-12-09 | gpt-6.2-astra release review 1.5.0 | P2 | An attachment stays readable at its local URL after the last collection that referenced it is deleted (the file stays in the shared `.assets` folder). Check live references on download and remove the file when the last reference goes, safely against a parallel import. The route is loopback-only. | `src/archive-zip.ts`, `src/routes/archive-research.ts` |
| 2026-12-09 | gpt-6.2-astra release review 1.5.0 | P2 | The 512 MiB backup limit is checked only after all conversations are loaded into memory; a multi-GB library can exhaust memory before HTTP 413. Read rows of one table version in batches and count bytes while serializing. | `src/archive-backup.ts`, `src/store.ts` |
