# dsh-memory-notes

**This plugin was written by my DeepSeek Harness (DSH), for DeepSeek Harness.**

Every conversation starts from zero: the model does not remember the last one, so the facts you already explained and the conclusions you already reached have to be repeated. This plugin keeps that memory in plain Markdown files on the local disk and injects them into the system prompt of every session, so a new conversation starts with what the last one knew.

No database, no vector store, no third-party dependencies.

## What it does

Four files, each with one job:

| File | Contents | Injected |
| --- | --- | --- |
| `pinned.md` | Stable facts: identity, preferences, red lines, agreements | whole file |
| `facts.md` | Facts distilled from past sessions | whole file (capped) |
| `notes.md` | Running notes: project state, conclusions, dead ends | newest part |
| `sessions.md` | Session digests: opening request, quotes, last request, final answer | newest part |

`maxBytes` caps the total (default 12000). When it overflows, each file is truncated from its newest entries.

## Where the memory comes from

The package ships no persona, no sample memory, no preset facts. `pinned.md` and `notes.md` are written by the person using it; `facts.md` and `sessions.md` are generated from that person's own conversations on that machine. Two installs grow two unrelated memories.

## Install

1. Add this package to your profile dependencies (a local `link:` or a plain folder under `node_modules`).
2. Point your profile patch layer at its `cordis.patch.yml`, or write the entry yourself:

```yaml
- insert:
    - id: memory-notes
      name: 'dsh-memory-notes'
      config:
        dir: '~/.dsh/memory'   # omitted: defaults to ~/.dsh/memory
        maxBytes: 12000
```

3. Restart the client. Files are re-read on every prompt assembly after that, so edits apply next turn without another restart.

## Automatic digest (optional)

Without these scripts the plugin still works; `sessions.md` and `facts.md` simply never grow.

```bat
:: copy capture.mjs / distill.mjs into %USERPROFILE%\.dsh\memory\tools\
:: then set DSH_EXE to your DeepSeek Harness executable and run capture.cmd
```

- `capture.mjs` scans `~/.dsh/sessions/**/session.*.zstd`, decodes only the head and tail frames, and writes `sessions.md` (5 most recent sessions in detail, older ones as a single line). Credential-shaped strings and harness-injected messages are filtered out.
- `distill.mjs` hashes `sessions.md` first and skips the request when nothing changed, so an idle machine costs nothing. When it does run, it asks a chat model for scored facts: score ≥ 4 goes to `facts.md` (in context), score 3 goes to `tech.md` (out of context, search only). Near-duplicates are dropped by 2-gram similarity.
- Schedule it, for example every 30 minutes with Task Scheduler on Windows or `cron` elsewhere. On Windows, register `capture_hidden.vbs` instead of `capture.cmd` so the run stays silent (no cmd window pops up every half hour); see `docs/DETAIL.md`.

API key comes from `DEEPSEEK_API_KEY` or `tools/.deepseek_key`. Without a key, `distill.mjs` exits quietly.

## Search

```bat
node search.mjs keyword1 keyword2
```

Searches the memory files and the raw session logs. Results are printed only; nothing is added to the context.

## Compatibility

| | |
| --- | --- |
| Windows 10 / 11 | Works. Scripts need **Node ≥ 22.15** for `zlib.zstdDecompressSync`, or reuse the DeepSeek Harness (DSH) executable as Node (`ELECTRON_RUN_AS_NODE=1`). |
| macOS / Linux | Works if a DeepSeek Harness (DSH) desktop build exists for the platform and **Node ≥ 22.15** is installed. Use `capture.sh` instead of `capture.cmd`. |
| iOS / Android | Not possible. The DeepSeek Harness (DSH) desktop app is an Electron host; there is no host process on mobile for the plugin to load into. |
| Other harnesses | Not supported. `index.js` is bound to DeepSeek Harness (DSH)'s `ctx.systemPrompt.section` API and `capture.mjs` to DeepSeek Harness (DSH)'s session file layout. |

## If your environment does not match

- **Node is too old (no zstd):** install Node 22+ (`nvm`, `brew install node`, or the official installer). On Windows you can skip Node entirely: `ELECTRON_RUN_AS_NODE=1 "DeepSeek Harness.exe" capture.mjs`.
- **Not on Windows:** use `capture.sh`; the scripts themselves have no platform-specific code.
- **DeepSeek Harness (DSH) has no build for your OS:** the plugin has nothing to attach to. The scripts still work standalone if you only want the digest (`capture.mjs` needs session logs from somewhere).
- **Different harness:** port only the injection layer — read four Markdown files and add them to the system prompt of your host. `capture.mjs`, `distill.mjs` and `search.mjs` are independent of the host.
- **Model is not DeepSeek:** point `DEEPSEEK_BASE_URL` at any OpenAI-compatible `/chat/completions` endpoint and set `DEEPSEEK_MODEL` accordingly.

## Known limitations

- No vector retrieval and no relevance ranking: the newest slice of each file is injected, nothing else.
- Injection is byte-truncated, so as `sessions.md` grows the oldest sessions eventually fall out.
- Contradictory entries in `pinned.md` are not detected; only a human reading it will notice.
- Session format assumptions: multi-frame zstd, one JSON event per line under `~/.dsh/sessions`. A DeepSeek Harness (DSH) storage change breaks `capture.mjs` and `search.mjs` until updated.

## Privacy

- Everything stays on the local disk.
- Only `distill.mjs` makes a network request, and only with the session digest.
- The repository contains no real memory content, credentials or conversation logs.
