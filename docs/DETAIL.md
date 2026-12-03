# How it works

## Injection

`index.js` registers a systemPrompt section (`memory:notes`) whose `text` is a function, not a string. The host calls it on every prompt assembly, so the files on disk are read fresh each turn:

- editing a memory file takes effect on the next turn, no restart;
- a regenerated `sessions.md` is visible on the next turn too.

The rendered block looks like this:

```
## 长期记忆（跨会话，来自本机记忆目录）

存储目录：...
存储说明...

### 固定事实（pinned.md）
### 自动提炼（facts.md）
### 手写近况（notes.md）
### 历史会话（sessions.md，自动）
```

(The headings are the ones this build happens to use; any empty part disappears entirely. With all four files empty the section renders nothing.)

## Budget

`maxBytes` is the total (default 12000, clamped to 40000) and is split by share:

| Part | Share |
| --- | --- |
| pinned.md | 22% |
| facts.md | 24% |
| notes.md | 16% |
| sessions.md | the rest |

Each file is split on `## ` headings into whole entries, filled from the **newest** backwards, and stops when the budget runs out — a headingless fragment is never left behind. A single oversized entry degrades to a line-boundary tail.

## Digest: capture.mjs

- Scans `~/.dsh/sessions/**/session.*.zstd` (multi-frame zstd, one frame per write).
- Decodes only the first 12 and last 120 frames: enough for the opening request, the last few turns and the final answer, without holding a whole session in memory.
- Harness-injected pseudo user messages (system reminders, timestamps) are filtered out by prefix.
- Extracted text is masked for credential shapes before it reaches `sessions.md`.
- Ordered by file mtime; the 5 most recent sessions get the detailed form (opening request / quotes / last request / final answer), older ones collapse to one line.

## Distillation: distill.mjs

- Computes the SHA-256 of `sessions.md` and exits when it matches `distill.state.json`. An idle machine never sends a request.
- Otherwise sends the digest plus existing memory to the chat model and asks for `[{"fact": "...", "score": 1-5}]`.
- Score ≥ 4 goes to `facts.md` (injected), score 3 to `tech.md` (not injected, search only).
- Dedupe: normalised text, then 2-gram Jaccard ≥ 0.62, which also catches paraphrases.
- Both files are capped (facts 60, tech 80); the oldest entries are dropped.

## Scheduling (Windows)

```bat
schtasks /Create /TN "DSH-Memory-Capture" /SC MINUTE /MO 30 ^
  /TR "wscript.exe //nologo \"C:\path\to\capture_hidden.vbs\"" /F
```

`capture_hidden.vbs` starts `capture.cmd` with a hidden console window, so scheduled runs never flash a cmd window on the desktop. Keep the `.vbs` and `capture.cmd` in the same folder; the vbs resolves the cmd relative to its own location. To debug with a visible window, point the task at `capture.cmd` directly instead.

`capture.cmd` sets `ELECTRON_RUN_AS_NODE=1` so the DeepSeek Harness (DSH) executable runs the scripts as Node — no separate Node install needed. Keep the scripts in `%USERPROFILE%\.dsh\memory\tools\`, because the cmd file calls them from that path. After editing a script, copy it back to `tools\`.

On macOS / Linux use `capture.sh` from cron.

## Debugging

```bat
node capture.mjs --limit 40 --recent 5     :: inspect the generated digest
node distill.mjs --debug                   :: print the raw model reply
node distill.mjs --force                   :: ignore the hash guard
node distill.mjs --dedupe                  :: dedupe facts/tech once
```
