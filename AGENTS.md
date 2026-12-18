# AGENTS.md

Guidance for AI coding agents (Claude Code, Codex, Cursor, etc.) working in this
repository. Humans should read this too — it is the short, accurate map of the
project. `CLAUDE.md` simply points here so Claude Code picks up the same rules.

## What this project is

**ThreadShelf** — a local, offline semantic-search and backup tool for AI chat
exports (Google AI Studio, OpenRouter, OpenAI/ChatGPT, Anthropic/Claude, LM Studio,
Grok/xAI). It
parses exported JSON into normalized turns, chunks and embeds them locally
(Xenova/Transformers.js), stores vectors in LanceDB, and exposes search through a
React web UI, an HTTP API, and an MCP stdio server.

Parsing, embeddings, storage, and search run on the user's machine. **By default,
no chat data leaves the device.** The embedding model may be downloaded on first use.
Treat all real chat exports as private.

The optional conversation-generation layer's primary `llama.cpp` engine is
local and loopback-only. OpenRouter is an explicit,
opt-in external exception: picking the OpenRouter provider tab sends selected
user/assistant thread content, the optional master prompt, and the new prompt
off-device; archived thinking is excluded. There is no longer a per-send consent
checkbox — the `off-device` chip on the model button and the composer hint carry
that signal. New chats are saved locally by default in the protected
`threadshelf_conversations` collection and semantic index. The explicit
ghost-icon private mode is tab-scoped and never persisted.

The **master prompt** is a small collection of user-written system prompts. They
are hand-written and expected to last, so they are stored server-side in
`.threadshelf/master-prompts.json` (`src/generation/master-prompts.ts`, atomic
write, mode 0600, `MASTER_PROMPTS_PATH` override) and served by the loopback-only
`/api/generation/prompts` CRUD routes. The client holds no copy beyond the
react-query cache (`['master-prompts']`). The active prompt is sent as
`systemPrompt` on every generation request and prepended as a leading `system`
message; it is never persisted into a stored thread, so re-reading a chat never
replays a prompt the user has since changed.

## Repository layout

```
src/                Server + core logic (TypeScript, ESM, run via tsx)
  server.ts         Express app entrypoint
  env.ts            Startup loader for the optional, gitignored root `.env`
  load-env.ts       Testable `.env` loading helper (explicit process env wins)
  local-api-network.ts  Optional all-interfaces listener serving only `/v1`
  cli.ts            `npm run parse` CLI
  parser.ts         Provider detection + export -> normalized turns
  chunking.ts       Turn -> embeddable chunks
  embedding.ts      Local Xenova embeddings
  model-label.ts    Portable model labels (strip private local filesystem prefixes)
  ingest.ts         Parse -> chunk -> embed -> store pipeline
  watch.ts          Watch-folder mode (fs.watch + debounced re-ingest)
  agent-sources.ts  Opt-in Codex/Claude source discovery, import and durable subscriptions
  store.ts          LanceDB access
  validation.ts     Turn/types + input validation
  routes/           HTTP routes (health, search, thread, collections, files, ingest, insights)
    local-api.ts           OpenAI/Anthropic-compatible `/v1` router (key, on/off, unload, relay)
    local-origin.ts        Host/Origin guards: `/api` + loopback `/v1`, and the network listener
    stream-abort.ts        Shared "client went away" AbortController for streamed routes
  services/         search, thread, collections, insights business logic
  obsidian/         Local vault config, safe Markdown operations, scoped tools and browser deletion approvals
  generation/       Generation provider plugins, config, model discovery, llama wrapper
    downloader.ts          Shared resumable, hash-verifying downloader (runtime + models)
    model-catalog.ts       Read-only Hugging Face GGUF browser (public API, no token)
    model-download.ts      Plans and fetches catalog models into the download directory
    hardware.ts            Accelerator/RAM detection and the model "will it fit" verdict
    quick-setup.ts         One-screen setup plan (runtime + model), fingerprint, runner
    master-prompts.ts      User system prompts on disk (.threadshelf/master-prompts.json)
    local-api.ts           Public model ids for `/v1` and on-demand loading under the model lease
    error-log.ts           Optional rotating generation errors (.threadshelf/generation-errors.log)
    filesystem-browser.ts  Loopback-only, directory-only model-root browser
    providers/strata.ts    Separately started Strata server (`STRATA_BASE_URL`, default `http://127.0.0.1:8080`, loopback-only)
client/             React + Vite + TypeScript web UI (npm workspace)
  src/              Components, pages, store (zustand), queries (react-query)
    components/ModelCombobox.tsx  Searchable generation models + local favorites
    components/ModelCatalogModal.tsx  Hugging Face model browser (search, gating, VRAM fit)
    components/QuickSetupPanel.tsx    One-confirmation llama.cpp + model install
    components/NumberCombobox.tsx Typeable token-budget dropdown (presets + free entry)
    components/MasterPromptMenu.tsx  Master-prompt editor (server-stored, sent with every request)
    components/ObsidianPanel.tsx    Vault settings/search/create, chat write toggle and deletion confirmation
    components/LocalApiPanel.tsx  Settings panel: `/v1` URLs, model ids, examples, key + network access
    components/LocalApiGuide.tsx  Guide modal: live status, Claude Code/Codex/DeepSeek setup, settings help
    components/NotFound.tsx       Router `defaultNotFoundComponent` for unknown URLs
mcp/server.ts       MCP stdio server exposing local search
test/               Node test runner unit tests + fixtures/
  e2e/              API + MCP end-to-end tests (boot a real server)
  playwright/       Browser E2E (see "Known gaps")
docs/               Architecture, getting started, MCP, etc.
public/             Built UI output — GENERATED, do not edit by hand
```

The repo is an **npm workspaces** monorepo: the root and `client/` share a single
`package-lock.json` and a hoisted `node_modules/`. A plain `npm install` at the
root installs both.

## Commands

| Command                                              | Use                                                                                     |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `npm install`                                        | Install server + client deps (workspaces).                                              |
| `npm start`                                          | Run server on :3000 (`npm start -- 3001` for another port).                             |
| `npm run dev`                                        | Server with watch mode.                                                                 |
| `npm run dev:client`                                 | Vite dev server (UI hot reload on :5173, API proxied to :3000).                         |
| `npm run build:client`                               | Build the UI into `public/`.                                                            |
| `npm run docs:screenshots`                           | Generate README screenshots from repo-safe mock data into `docs/assets/`.               |
| `npm test`                                           | Fast unit/regression tests (node test runner via tsx).                                  |
| `npm run test:e2e`                                   | API + MCP E2E (spawns a temp server + temp LanceDB).                                    |
| `npm run test:playwright`                            | Browser E2E (needs Playwright browsers).                                                |
| `npm run check:repo`                                 | Reject private artifacts, secrets, and user-specific home paths from commit candidates. |
| `npm run lint`                                       | ESLint over `src/` and `mcp/`.                                                          |
| `npm run check`                                      | repo hygiene + lint + tsc + unit + API/MCP E2E + client build + Playwright. Full gate.  |
| `npm run parse -- <file> -- [flags]`                 | Parse one export to normalized JSON; the second `--` is required before flags.          |
| `npm run ingest -- <folder> [collection] -- [flags]` | Ingest a folder (`--clear`; `--watch`; `--debounce`).                                   |
| `npm run search -- "<query>" -- [flags]`             | Search from the CLI (`--mode keyword`, `--collection`, `--n`, `--json`).                |
| `npm run bench:search -- --check`                     | Run the isolated synthetic search-quality benchmark against its baseline.             |
| `npm run setup:llama`                                | Local discovery only; `-- -- --check` reads metadata; install needs explicit consent.   |
| `npm run build:package`                              | Build the publishable package: client UI into `public/`, server + MCP into `dist/`.     |
| `npm pack --dry-run`                                 | Inspect exactly what would be published (runs `prepack`).                               |
| `npm run pack:verify`                                | Pack, install into a temp dir, boot the CLI from an unrelated cwd, assert data landing. |

**Before opening a PR / finishing a task, run `npm run check`.** If you only
touched the parser/ingest/search, `npm test && npm run test:e2e` is the minimum.

## Conventions

- **Language/runtime:** TypeScript, ESM (`"type": "module"`), Node 20.19+. In
  development the server runs directly through `tsx`; for distribution it is
  compiled to plain JavaScript in `dist/` (`tsconfig.build.json`), because the
  published package must not need `tsx` or `typescript` at runtime.
- **Imports:** use `.js` extensions in relative imports (ESM + tsx requirement),
  e.g. `import { Turn } from './validation.js'`.
- **Style:** Prettier + ESLint are the source of truth. Run `npm run format`
  rather than hand-formatting. Match the surrounding functional style in `src/`
  (small pure functions, `readonly` types, no classes for parsing logic).
- **UI type scale:** small labels use the `--fs-micro` (11px) / `--fs-meta`
  (11.5px) tokens from `_tokens.scss` — do not hand-pick sizes below them. The
  UI is dense with mono metadata, and anything smaller stops being readable.
  Titles wrap and also carry the full value in a `title` attribute; only
  secondary metadata may ellipsise, and it must keep the `title` attribute too.
- **Narrow-screen text:** wrapping text that can contain unbreakable tokens
  (URLs, long file names) uses `overflow-wrap: anywhere`, **not** `break-word` —
  only `anywhere` lowers the intrinsic min-content width, so `break-word` still
  lets one long token widen its container. Grid rows that hold such text use
  `minmax(0, 1fr)` tracks; a bare `1fr` cannot shrink below min-content and the
  content escapes the card. `test/playwright/result-title.spec.js` guards both.
- **Paths: never `process.cwd()`.** `src/paths.ts` is the single source of
  truth. Package assets (built UI, browser export scripts) resolve from
  `packagePath()`, which is anchored to `import.meta.url` — `npx threadshelf`
  runs with the user's shell directory as cwd, so cwd says nothing about where
  the code lives. Persistent user data resolves from `dataPath(key)`, which
  never points inside the package: an npm/npx install directory is disposable.
  A repository checkout keeps the historical repo-local dotfile layout; an
  installed package uses `%LOCALAPPDATA%\ThreadShelf` or `~/.threadshelf`.
  Explicit overrides (`LANCEDB_PATH`, `UPLOADS_DIR`, `THREADSHELF_DATA_DIR`, …)
  always win. Serve package files with `res.sendFile(name, { root })`: the package may
  live under a dot directory (`~/.npm/_npx`), which `send` otherwise refuses. `test/packaging.test.js` fails the build if `process.cwd()`
  reappears in `src/` or `mcp/`.
- **No new runtime dependencies** without a clear reason — a goal of the project
  is to stay light and fully local. Never add anything that phones home.

## Data model (mental model)

```
JSON export -> parser (detectProvider) -> normalized Turn[]
            -> chunking -> local embeddings -> LanceDB collection
            -> UI / HTTP API / MCP search

stored thread -> generation registry -> llama.cpp (local) OR Strata (local, external process) OR OpenRouter (external, explicit consent)
                                      -> provider SSE -> NDJSON progress/token stream -> UI
```

- A **Turn** is one of `{ user }`, `{ thinking }`, or `{ ai }` (+ optional
  `model`, `createdAt`). See `src/validation.ts`.
- A **collection** is a LanceDB table (think folder/project: `chatgpt`,
  `work_2026`). Table names starting with `__` are internal — `__threads`
  stores normalized turns per `(collection, sourceFile, conversationKey)` so
  thread view and `/api/files` survive moved/rewritten/deleted source files.
- A **thread** is the full source conversation reconstructed around a search
  hit — served from `__threads` first, falling back to re-parsing the source
  file for collections indexed before threads storage existed.
- llama.cpp performance tuning (`src/generation/llama-profile.ts`) maps the KV cache,
  MTP and reasoning settings to flags only when `llama-server --help` and the GGUF
  header (`gguf-metadata.ts`, e.g. `<arch>.nextn_predict_layers`) support them;
  otherwise the option is logged as skipped. Never gate on model-name strings, never
  emit asymmetric KV cache pairs, and never change sampling in a performance preset.
  llama.cpp is not pinned: `setup:llama --check` compares against the latest stable release.
- A **ThreadShelf-created chat** is also normalized into turns, but is stored in
  the protected `threadshelf_conversations` collection with
  `createdInThreadShelf: true`. It has no fake export file. Completed exchanges
  and imported-thread continuations are persisted by `src/generation/threads.ts`
  and only their ThreadShelf-authored chunks are refreshed in semantic search.
- Archive replacements use a single LanceDB merge commit. `__threads.indexPending`
  is a durable index job, committed with the turns (`local`, `all`, `delete`, or
  collection-wide `reset`; empty means indexed; `invalid` marks an undecodable
  row whose raw data is retained). The HTTP server, MCP server and `ingest`/`search`
  CLIs all run recovery against current stored turns; failures persist
  `indexAttempts`/`indexRetryAt`/`indexError` with 15 s–1 h backoff and pause
  after 8 attempts until the thread changes. Deletion tombstones and reset
  markers are hidden from thread lists; pending full replacements are hidden from
  search until their matching vectors are published. Embedding never runs under
  the global `__threads` lock: read a snapshot, embed, then re-check the snapshot
  before committing (retry on change). Keep collection then thread-table lock
  ordering; never queue saved turn snapshots for a later retry. LanceDB is opened
  with `readConsistencyInterval: 0` so processes see each other's commits.
- Rename updates only the title column; appends build turns from the current row
  inside the thread-table lock.
- Local API model ids use file names, folder prefixes for duplicate names, and
  stable hash suffixes when those prefixes still collide. Never silently drop a
  discovered model or expose its path. Idle unload and targeted API unload hold
  runtime control through process exit; model checks for unload happen inside
  that control. Access-only UI saves omit unchanged llama.cpp settings so key
  changes and disabling network access remain possible during generation.
- Reimport preserves ThreadShelf-authored continuations, including branches whose
  conversation keys disappear. A rewritten positional key preserves the old
  branch separately. Exports that parse to zero conversations are skipped and
  never delete archived rows. `clearFirst` stages the entire folder and its
  embeddings before committing; invalid, empty or failed files and pre-commit
  cancellation leave the old collection intact and return
  `replacementSkipped: true`. This staging uses memory proportional to the folder.
- Supported providers live in `src/parser.ts` (`detectProvider`): `google-ai-studio`,
  `anthropic`, `openai`, `openrouter`, `lm-studio`, `grok`, `codex` and `claude-code`. Adding a provider = add a detector + a
  `build…Conversations` function + a fixture + tests.

## Privacy & git hygiene (important)

- **Never commit real chat exports, `.lancedb/`, `.uploads/`, `.collections.json`,
  `.threadshelf/`, logs, or anything under `DO_NOT_COMMIT/`, `private/`, `exports/`.** These are
  already in `.gitignore` — do not weaken those rules.
- `.gitignore` ignores `*.json` by default and re-allows specific files
  (`package.json`, fixtures, configs). When you add a JSON file that _should_ be
  tracked, add a matching `!` allow-rule.
- Test fixtures in `test/fixtures/` are **synthetic and anonymized**. If a real
  export breaks parsing, reproduce it with a tiny anonymized fixture of the same
  shape — never paste real content.
- Before a public push, verify the intended release branch contains only public
  files and run `npm run check:repo`; never assume `.gitignore` can protect data
  that was already added to a commit.

## Testing

Three layers, all runnable offline:

1. **Unit / logic** — `test/*.test.js` (node:test via tsx). Fast, deterministic,
   no server. Parser, chunking, validation, etc. Run with `npm test`.
2. **API + MCP E2E** — `test/e2e/*.test.js`. `startApiServer` (in
   `test/e2e/helpers.js`) spawns a real `src/server.ts` on a random port with an
   **isolated temp LanceDB + uploads dir**, then drives it over HTTP
   (`ingestViaNdjson`, `/api/search`, …). The MCP test spawns the stdio server.
   Run with `npm run test:e2e`.
3. **Browser E2E** — `test/playwright/*.spec.js` + `test/playwright/fixtures.js`.
   Each worker boots a server (serving the built UI from `public/`) with isolated
   storage, ingests the bundled fixtures into a `pw_fixture` collection, then
   tests the real UI (search, thread reader, role filters). Run with
   `npm run test:playwright`. **Requires** `npm run build:client` first and
   `npx playwright install chromium`.

Test commands must be shell-independent on Windows and Linux and work on the
minimum supported Node.js version. Do not rely on shell glob expansion in npm
scripts; enumerate matching files in JavaScript and pass them as explicit
arguments. Tests for `Intl` date/time output must not assume a locale-specific
field order, punctuation, prefix relationship, or time zone. Compare against an
equivalently configured formatter or inspect `formatToParts()`; set an explicit
locale or time zone only when that behavior is what the test is meant to verify.

### Rules for E2E

- Never point E2E at a user's real LanceDB/uploads — always use the temp dirs the
  helpers create. They are removed on teardown. Any script that spawns
  `src/server.ts` must also set `COLLECTIONS_PATH` (the manual-collections
  registry defaults to `.collections.json` in the cwd and would otherwise be
  shared across servers and polluted with test collections).
- `test/shared/helpers.js` builds the "mixed folder" from `test/fixtures/*.json`
  (one subfolder per provider). E2E and Playwright import that helper, so add new
  provider fixtures there once.
- UI selectors are stable IDs/classes (`#searchInput`, `#collection-<name>`,
  `.result`, `#threadOverlay`, `#threadContent`). Prefer those over text matches.
- llama.cpp process tests use `test/shared/fake-llama.js`, a stand-in `llama-server`
  that records argv and serves `/health` plus a chat stream (a `sh` script on
  Linux/macOS; on Windows a tiny launcher compiled with the .NET Framework `csc.exe`,
  skipped when absent). Synthetic GGUF headers come from `test/shared/gguf.js`.
- Embeddings run locally; the first E2E run downloads the model and is slow.
  Subsequent runs are cached.

### Adding a provider (checklist)

1. Detector + `build…Conversations` in `src/parser.ts` (+ `parse<Provider>` export
   and a `Provider` union entry).
2. Anonymized snapshot fixture in `test/fixtures/`.
3. Case in `test/fixtures.test.js` and a `detectProvider` assertion in
   `test/parser-more.test.js`.
4. Add the fixture to the mixed folder provider list in `test/shared/helpers.js`.
5. Add UI provider metadata in `client/src/constants.ts`, provider color tokens
   in `client/src/styles/_tokens.scss`, and IndexingView support copy.
6. Document it in `README.md` and `docs/ARCHITECTURE.md` (incl. a "tested on version X, format not
   guaranteed" note for undocumented formats — AI Studio, OpenRouter, LM Studio).

## External network surfaces

Obsidian vault access is optional, configured in `.threadshelf/obsidian.json`
(`OBSIDIAN_CONFIG_PATH` override), and uses live local keyword search of ordinary
Markdown files. The native chat tool loop is `src/generation/obsidian-agent.ts`;
enable it explicitly with `useObsidian`. OpenRouter receives retrieved note text
when enabled. Writes default to false (read-only) for a new or newly switched vault; the
Settings/composer toggle enforces the policy across native chat and MCP, and an
existing config keeps its explicit value. Writers take the in-vault
`.threadshelf-write-lock` (owner token file; stale locks are reclaimed only via a
per-instance marker + rename-to-tombstone identity check, never a blind rmdir).
Edits preserve the note's POSIX mode. Search reports unsafe/unreadable `.md`
files as `skipped`. Raw filesystem errors (absolute paths) are mapped by
`vaultErrorMessage` before reaching a model, MCP client or browser. Unit tests get an isolated vault and config from
`useTempVault()` in `test/shared/vault-env.js`; POSIX-only checks (modes, `:` in names)
skip on Windows. Relative `.md` paths only; no hidden
paths, traversal, symlinks/junctions or hard links. Creation never overwrites;
editing requires a revision. Delete requests pause the stream for a browser-only
capability plus explicit checkbox/decision, recheck revisions/policy, and move
notes to vault `.trash`. Never expose an approval tool/capability to a model or
MCP; MCP exposes only search/read/create/edit. Root changes invalidate pending
operations. All server test helpers must set `OBSIDIAN_CONFIG_PATH` to isolated
temp storage; tests must never connect to the developer's real vault. See
`docs/OBSIDIAN.md` for bounds and limitations.

External services and their data boundaries:

1. **OpenRouter** — the only surface that sends conversation text off-device.
2. **GitHub Releases** (`ggml-org/llama.cpp`) — release metadata; archives only
   after explicit `--install`/`--url` consent or the setup screen's confirmation.
   Upstream's `/releases/latest` points at a semver release with no binaries, so
   `resolveLlamaRelease` follows the `nightly-tag.txt` pointer to the real
   `bNNNNN` build. `GITHUB_TOKEN` raises the anonymous rate limit.
3. **Exa, Firecrawl and Perplexity** receive only an explicitly submitted web search query. The archive question workflow always uses local llama.cpp.
4. **Hugging Face Hub** — catalog metadata and GGUF downloads. The public API
   needs no token; `HF_TOKEN` is only required for *gated* repositories, which
   are detected up front and marked in the UI. Every file is verified against the
   LFS `oid` (its SHA-256) before it is moved into place.

Model downloads land in `downloadDirectory` (default `.threadshelf/models`,
override `THREADSHELF_MODELS_PATH`), which is always part of
`effectiveModelDirectories` so discovery finds them without extra configuration.

Two rules hold for every route that streams a long download:

- Wrap it in `abortOnDisconnect` (`src/routes/stream-abort.ts`). Listening only
  to `req`'s `aborted` is not enough — a browser cancelling a `fetch` fires
  `res`'s `close`, and missing it leaves the server downloading gigabytes after
  the user pressed Cancel. A cancelled transfer keeps its `.part` file so the
  next attempt resumes; any other failure deletes it.
- The one-click setup re-resolves its plan server-side (a client must never hand
  the server a URL to fetch and execute), then compares `quickSetupFingerprint`
  against the value the client approved. A mismatch returns 409 with the new plan
  rather than downloading something the user never agreed to.

## Publishing (npm)

The package is published to npm as unscoped `threadshelf`, so `npx threadshelf`
starts it with no clone and no build.

- `bin/threadshelf.js` (web UI + API, plus `search`/`ingest`/`parse`
  subcommands) and `bin/threadshelf-mcp.js` (MCP stdio) are plain JavaScript on
  purpose and import from `dist/`, never from `src/`. Adding a CLI under `src/`
  means adding a subcommand here too, otherwise it ships but is unreachable —
  `test/packaging.test.js` guards the existing three.
- `prepack` runs `build:package`, so `npm pack` / `npm publish` can never ship a
  stale `dist/` or `public/`.
- `files` in `package.json` is an allow-list. Anything not listed is not
  published — keep `src/`, `test/`, `client/`, `docs/` (screenshots), `.env`,
  `.lancedb/` and other user data out of it.
- Releases run through `.github/workflows/publish.yml` on a `v*` tag, using npm
  Trusted Publishing (OIDC). There is deliberately **no `NPM_TOKEN` secret**;
  the workflow needs `id-token: write` and the npm side must list this repo and
  `publish.yml` as a trusted publisher.
- Release ritual: `npm version patch` then `git push --follow-tags`. The
  workflow refuses to publish if the tag does not match `package.json`.
  `npm version` also copies the version into `server.json`
  (`scripts/sync-server-json.js`).
- After npm, `publish.yml` calls `.github/workflows/mcp-registry.yml`, which
  publishes `server.json` to the official MCP Registry through GitHub Actions
  OIDC (`mcp-publisher login github-oidc`); no registry token is stored. To
  list a version that is already on npm, run that workflow by hand with the
  tag (for example `gh workflow run mcp-registry.yml -f ref=v1.5.0`).

## Known gaps (as of this writing)

- Real-data, per-provider validation is still being built out (see
  `docs/REAL_DATA_TESTING.md`). Fixtures are synthetic snapshots, not full
  coverage of every export quirk.
- Undocumented formats (Google AI Studio, OpenRouter, LM Studio) have no schema
  contract; a vendor update can break parsing. Keep version notes in README.

When you finish a task, update this file if you changed commands, layout, or
conventions.

## Archive workflows

`npx threadshelf backup verify <file>` checks portable library backups locally using the same validation as restore. Both commands read at most 512 MiB of uncompressed JSON. Verification only reads the backup.

See `docs/ARCHIVE_WORKFLOWS.md` for the ZIP/JSONL intake, browser capture, portable backup/restore and opt-in web research. Only explicitly typed web queries go to Exa, Firecrawl or Perplexity. `npx threadshelf restore <backup> <new-directory>` rebuilds an isolated library. Keep capture, backup, attachment and web-search tests synthetic.

## Vision runtime

`src/generation/vision.ts` resolves a unique sibling projector or the explicit
`llamaCpp.projectorPaths` mapping, checks canonical paths against model roots,
and validates inline images at `/v1`. Never infer vision from a model name or
auto-pick an ambiguous projector. See `docs/VISION.md`; chat UI is text-only.
