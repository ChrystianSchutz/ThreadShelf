# Archive workflows

## Bring your history

Drop an official ChatGPT or Claude ZIP on **Add data**, including ChatGPT exports split into numbered conversation files. The import lists unrelated ZIP entries it skipped. Google AI Studio Drive ZIPs containing a `Google AI Studio/` folder also support local attachment references. Linked PNG, JPEG, GIF, WebP and PDF files in supported ZIP messages open beside the archived turn. Limits per ZIP are 20,000 entries and 512 MiB of expanded content, with 256 MiB per conversation file and 32 MiB per attachment.

Before indexing, choose or drop files or select **Use path**. The preview parses the exports locally and shows their provider, conversation count and whether each source is new or will be re-indexed in the target collection. Invalid and skipped files include a reason. ZIPs receive the same size and integrity checks as an import. Previewing a selection uses temporary files that are removed after the request. Conversations and attachments are saved only when you start indexing.

Choose a folder of Codex or Claude Code JSONL sessions to index user prompts and assistant text. The folder watcher supports JSONL. Codex stores sessions under `~/.codex/sessions` and Claude Code under `~/.claude/projects`. Tool arguments and tool results are excluded. These parsers follow undocumented transcript formats tested against the repository's synthetic fixtures.

In **Add data → Connect Codex or Claude Code sessions**, choose **Preview sessions** to count readable conversations. Import into the dedicated `codex` or `claude_code` collection. The preview reads local transcripts without indexing them. ThreadShelf uses `CODEX_HOME` and `CLAUDE_CONFIG_DIR` when you have configured a different home for either agent. Hidden directories, subagent transcripts and tool-result directories are skipped.

Select **Keep this collection updated** before importing to pick up new sessions and appended turns while the HTTP server is running. On restart, ThreadShelf catches up with new and changed files in the folder you connected. **Stop automatic updates** disconnects the folder and keeps the conversations already archived.

If two servers share a library, one watches the source and the other can take over when it exits. Stop automatic updates and let any running import finish before deleting, clearing, or replacing the source collection.

For OpenRouter, open **Add data → Set up one-click capture**. Drag the link to the bookmarks bar, open a chat and click **Save to ThreadShelf**. Keep the local server running on the same origin. Allow its popup. The bookmark reads the conversation rendered by OpenRouter and saves it to the local OpenRouter collection. Check that earlier messages have loaded when saving long threads.

## Use past work

Choose **Ask the archive** on Search, select a local llama.cpp model and ask a question. The model uses up to six retrieved passages from the selected collection. Click a numbered reference to open its turn. A model can misinterpret a passage, so the source list remains available.

Use **bookmark** beside a turn to save its text or a selection with a tag. Reopen or filter saved passages from the Search page. Bookmarks are stored in this browser.

## Search public sources

Select **Exa**, **Firecrawl** or **Perplexity** in the Search source menu. Each sends the separately entered web query to the selected provider after you click Search. These services require your own server-side `EXA_API_KEY`, `FIRECRAWL_API_KEY` or `PERPLEXITY_API_KEY`. Restart ThreadShelf after configuring a key. Web search results link to the original pages. No archive passages are attached to a web search.

For a local search gateway, set the matching `EXA_PROXY_URL`, `FIRECRAWL_PROXY_URL` or `PERPLEXITY_PROXY_URL` to its loopback base URL, including the path prefix. Set the provider key to the gateway-issued key. With no proxy configured, requests go to the official endpoint.

## Move your library

Open **Settings → Library backup → Download backup**. Store the downloaded file privately. It contains normalized conversations and continuations, collections, linked attachments, master prompts, and this browser's pins, passage bookmarks and saved searches. Downloaded models, API keys, original export files and external Obsidian vaults are outside the portable archive. Re-index older collections that predate stored conversations before backing them up.

On the destination computer, restore into a new directory and run ThreadShelf with that data directory. For a source checkout, use `npx tsx src/restore-cli.ts <file> <new-directory>`.

Check a downloaded copy before moving it with `npx threadshelf backup verify threadshelf-library.json.gz`. The command validates the archive structure, thread and attachment references, and the SHA-256 digest of every attachment. It prints collection, conversation and attachment counts. Verification runs locally, leaves the library untouched and exits with a nonzero status if the check fails.

```sh
npx threadshelf restore threadshelf-library.json.gz restored-library
npx threadshelf --data-dir restored-library
```

Open **Settings → Library backup → Restore on another computer → Restore browser bookmarks** in the restored library. Search vectors rebuild locally. A backup supports up to 512 MiB of uncompressed portable JSON.

Re-import the original export into the same collection to update the restored threads and keep their links, bookmarks and local continuations. This works with existing version 1 backups. At the original path, ThreadShelf recognizes the path hash. At a new path, the export must match a single restored source by provider, conversation keys and the complete imported turn histories. It may add messages or conversations. Once matched, further updates from that path use a local binding. A different or ambiguous export gets its own source. If several files in one import match by content alone, each keeps its own source and the restored history stays in place. An original path or an existing local binding takes precedence over a content match. Replacing a collection stops on an unresolved match before it changes the library.
