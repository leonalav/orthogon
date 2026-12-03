# `/revert` and `/copy` Commands Design

**Date:** 2026-12-02  
**Status:** Approved (Approach A — Docked Inline RevertBar/CopyBar + Disk-Backed Content-Addressed Checkpoints)

## 1. Intent & Why

When an autonomous coding turn in Orthogonalis goes in the wrong direction, users need a fast, dependable way to step back to an earlier turn—rolling back the conversation, the workspace file edits, or both—and revise their prompt cleanly. Likewise, users frequently want to grab the agent's latest reply or a specific fenced code block onto their clipboard without manually highlighting wrapped terminal text across Ink output.

This design adds two Claude-Code-inspired session commands:
- **`/revert`** (aliases: `/rewind`, `/undo`) for rolling back conversation turns and/or `edit`/`write` file changes via disk-backed per-session checkpoints, pre-filling the reverted prompt into `Composer`.
- **`/copy`** (`[N|full]`, aliases: `/cp`, `/yank`) for copying the latest or `N`th most recent assistant response (or a selected fenced code block) to the system clipboard with a temp-file fallback.

A core requirement alongside parity with Claude Code is **minimal V8 heap and memory overhead** as chat history, checkpoints, and file diffs accumulate across long coding sessions.

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Claude-Code-style `/revert` flow:** Docked 2-step selector showing recent user turns (plus `(current)`), lazy per-turn diff badges (`2 files · +18 -4`), and the action picker (**Restore code and conversation**, **Restore conversation only**, **Restore code only**, **Never mind**) with `/revert [N]` shortcut support (`1` = most recent user turn) and automatic composer prompt restoration.
- **Persistent, low-memory file checkpoints (`src/core/fileHistory.ts`):** Content-addressed disk backups under `~/.orthogonalis/file-history/<sessionId>/` captured lazily before `edit` and `write` mutations, referenced by lightweight metadata in `ChatSessionRecord` (`src/core/sessions.ts`) so `/resume` preserves revert capability.
- **Low-memory diffing & chat history:** Zero full-file strings kept in React state or `sessions/*.json`; streaming SHA-256 hashing and `fs.promises.copyFile` for backups; lazy `Uint32Array` FNV-1a line-hash diffing computed only while `RevertBar` is open; `mtimeMs + size` summary caching in `listSessions()`; scroll-windowed transcript rendering in `SessionScreen.tsx`.
- **Claude-Code-style `/copy [N|full]` (`src/core/clipboard.ts`, `src/ui/components/CopyBar.tsx`):** Immediate full copy when no fenced code blocks exist (or `/copy full`, or `config.copyFullResponse === true`), and an inline picker (`Full response`, individual fenced code blocks, `Always copy full response`, `w` write to temp file) when fenced code blocks exist.
- **Cross-platform clipboard support:** UTF-8-safe native clipboard (`powershell -NoProfile -NonInteractive -Command Set-Clipboard` via stdin with `clip` fallback on Windows when `SSH_CONNECTION` is unset; `pbcopy` on macOS; cached probe `wl-copy` → `xclip` → `xsel` on Linux) + OSC 52 (`tmux load-buffer` + DCS passthrough when `TMUX` is set) + temp-file fallback in `os.tmpdir()/orthogonalis/`.

### Non-Goals
- Tracking arbitrary file modifications caused by `shell` commands or external editors (`RevertBar` explicitly warns: `"⚠ Reverting does not affect files edited manually or via shell."`).
- Partial conversation summarization (`Summarize from here` in Claude Code) — deferred until `/compact` is implemented.
- File checkpointing or code-restore on SSH preview workspaces (`workspace.ssh` disables code-restore; conversation-only revert remains enabled).

### Anti-Goals
- Storing full file contents, full text diffs, or reverse patches in React state, `ChatEntry`, or `sessions/*.json`.
- Loading multi-megabyte files as UTF-8 JS strings just to snapshot or compute diff stats.
- Synchronous full-directory `JSON.parse` scans across all sessions on every `/resume` open.
- Adding any new runtime npm dependencies (`package.json` `dependencies` stays `ink`, `pngjs`, `react`).

## 3. Constraints

- TypeScript (`strict: true`, `"module": "NodeNext"` — every relative import uses `.js`), Node.js 22+, Ink 5 + React 18.
- Zero new runtime npm dependencies (Node built-ins only: `node:fs`, `node:path`, `node:crypto`, `node:os`, `node:child_process`).
- `a:\orthogon` is not a git repository; checkpointing and diffing must never depend on `git`.
- Ink 5 viewport and layout discipline: root `height={Math.max(10, termRows - 1)}`, `flexShrink={0}` on `RevertBar` and `CopyBar` docked above `Composer`, transparent backgrounds using `THEME`, clean fit at 80 columns, plus `--preview revert` and `--preview copy` support in `src/ui/preview.ts` and `src/index.tsx`.
- Hermetic storage in tests: checkpoint and session paths derive from `ORTHOGON_CONFIG_PATH` parent dir when set (falling back to `getOrthogonHome()`).

## 4. Approaches Considered

1. **Approach A — Docked Inline `RevertBar` / `CopyBar` + Disk-Backed Content-Addressed Checkpoints (Selected):** Both controls dock directly above `Composer` inside `SessionScreen` (matching `EffortBar` and `ApprovalBar`) so transcript context remains visible while picking a checkpoint or code block. Pre-edit backups live on disk by content hash rather than in RAM, surviving `/resume` with minimal heap footprint.
2. **Approach B — Full-Screen Modal (`RevertScreen`) + In-Memory Undo Snapshots (Rejected):** Simpler `SessionScreen` props, but hides the conversation while choosing a target turn, loses file checkpoints after `/resume` or exit, and keeps large pre-edit file strings in V8 heap.

## 5. Architecture & Detailed Design

### 5.1 Content-Addressed Disk-Backed File History (`src/core/fileHistory.ts`)

- **Storage Root & Hermeticity:** Resolve storage base as `process.env.ORTHOGON_CONFIG_PATH ? path.dirname(path.resolve(process.env.ORTHOGON_CONFIG_PATH)) : getOrthogonHome()`. Checkpoints live under `<base>/file-history/<safeSessionId>/`.
- **Content-Addressed Backup Naming:** `<pathHash16>@<contentHash16>`, where `pathHash16` is the first 16 hex chars of SHA-256 of the normalized tracking path and `contentHash16` is the first 16 hex chars of the file's SHA-256 content hash.
  - Hashing uses streaming `fs.createReadStream` (64 KiB chunks) so V8 never allocates a full-file string or buffer for large files.
  - Because content-addressed blobs are immutable, creating a backup skips I/O if the target blob already exists on disk; otherwise it copies via kernel-level `fs.promises.copyFile` (with `{ recursive: true }` lazy `mkdir` on `ENOENT`) and preserves file mode (`chmod`).
  - **Size Guard (`MAX_BACKUP_FILE_BYTES = 5 * 1024 * 1024`, 5 MiB):** Files larger than 5 MiB record `{ backupFileName: null, size, mtimeMs, contentHash: null, skippedLarge: true }` and are skipped during backup/restore to prevent unbounded disk or I/O overhead.
- **Data Model (stored in `ChatSessionRecord.fileHistory`):**
  ```ts
  export interface FileHistoryBackup {
    backupFileName: string | null; // null = file did not exist (or skippedLarge)
    size: number;
    mtimeMs: number;
    contentHash: string | null;
    skippedLarge?: boolean;
  }

  export interface FileHistorySnapshot {
    userEntryId: string;
    timestamp: string;
    workspaceCwd: string; // exact local workspace cwd where this snapshot was taken
    backups: Record<string, FileHistoryBackup>; // key = normalized tracking path
  }

  export interface FileHistoryState {
    snapshots: FileHistorySnapshot[];
    trackedFiles: string[];
    sequence: number;
  }
  ```
  - **Workspace Mismatch Safety:** *[Builder call]* Each `FileHistorySnapshot` stores the `workspaceCwd` where it was captured. If `workspace.ssh` is active OR the active `workspace.cwd` differs from `targetSnapshot.workspaceCwd` (e.g., after `/resume` from another directory or a mid-session `/workspace` switch), `RevertBar` disables code-restore with a clear reason (`"Workspace changed since this checkpoint; code restore disabled"`) and offers conversation-only revert—preventing accidental writes or deletions in the wrong directory. Calling `fileHistoryRewind` enforces the same `workspaceCwd` match check.
  - Tracking paths are stored relative to `workspaceCwd` using POSIX slashes when inside the workspace (or normalized absolute paths when outside) to keep session JSON compact.
- **Turn Snapshot & Pre-Mutation Capture:**
  1. **Turn start (`App.tsx` `runModelTurn`):** Before executing the agent loop (only when `!workspace.ssh`), call `fileHistoryMakeTurnSnapshot(sessionId, state, userEntry.id, workspace.cwd)`. For each path in `trackedFiles`, stat the file once:
     - **Fast path:** If `stat.size === prevBackup.size && Math.trunc(stat.mtimeMs) === Math.trunc(prevBackup.mtimeMs)` (sub-ms noise tolerance `Math.abs(stat.mtimeMs - prevBackup.mtimeMs) < 1`), reuse `prevBackup` directly in O(1) with zero file reads and zero copies.
     - Otherwise stream SHA-256; if unchanged from `prevBackup.contentHash`, reuse `prevBackup.backupFileName`; else write new content-addressed blob.
     - If missing (`ENOENT`), record `{ backupFileName: null, size: 0, mtimeMs: 0, contentHash: null }`.
  2. **Pre-edit/write hook (`ToolExecutionContext.onBeforeFileMutate`):** `ToolExecutionContext` (`src/core/tools/types.ts`) gains optional `onBeforeFileMutate?: (absPath: string) => Promise<void>`. Both `edit.ts` and `write.ts` invoke `await ctx.onBeforeFileMutate?.(absPath)` immediately after `checkEditable` passes and right before `fs.writeFileSync`. `fileHistoryTrackEdit` checks whether `trackingPath` already has an entry in `snapshots.at(-1).backups`:
     - If present, do nothing (preserves the pre-turn state of that file even across multiple edits in the same turn).
     - If absent, snapshot the pre-edit file on disk (or `backupFileName: null` when creating a new file), insert into `snapshots.at(-1).backups`, and add to `trackedFiles`. Concurrent calls for the same path serialize through an in-flight `Map<string, Promise<void>>`.
- **Snapshot Cap & Garbage Collection:**
  - Cap `MAX_SNAPSHOTS = 50` (evicting oldest snapshot metadata). *[Builder call: `50` vs Claude Code's `100` to keep `sessions/*.json` compact while covering multi-hour coding sessions.]*
  - Asynchronous `pruneUnreferencedBackups(sessionId, state)` deletes any file inside `<base>/file-history/<safeSessionId>/` whose filename does not appear in any remaining snapshot's `backups` or earliest baseline. Run asynchronously after snapshot eviction, session revert truncation, and inside `deleteSession(id)`.

### 5.2 Low-Memory Change Detection, Lazy Diff Stats & Rewind

- **Fast Change Check (`fileHistoryHasChanges`):** Given target snapshot `targetSnapshot` (before `userEntryId`), resolve each `trackingPath` to `targetSnapshot.backups[trackingPath]` or—if the file was first introduced in a *later* turn—fall back to the earliest backup recorded for `trackingPath` (`findEarliestBackup`, which will be `{ backupFileName: null }` for newly created files). Compare disk `stat(absPath)` vs backup `{ size, mtimeMs, contentHash }`: only stream SHA-256 if `size === backup.size` and `mtimeMs` differs.
- **Lazy `Uint32Array` Line-Hash Diff Stats (`fileHistoryGetDiffStats`):**
  - Computed *only* on demand when `RevertBar` opens (never during chat streaming or saved into `sessions/*.json`).
  - Cached inside a `RevertBar`-local `Map` keyed by `${userEntryId}:${sequence}` and freed immediately when `RevertBar` closes.
  - For each changed file:
    - Skip diffing and record `{ changed: true, insertions: 0, deletions: 0, skippedDiff: true }` if `size > 512 KiB` (`MAX_DIFF_BYTES = 524_288`) or if a 4 KiB header probe contains a `0x00` byte (binary file) or if `skippedLarge` is true.
    - For text files `<= 512 KiB`, convert each file's lines directly into a compact `Uint32Array` of 32-bit FNV-1a hashes so raw UTF-8 strings become GC-eligible immediately. Trim matching prefix/suffix hashes; if remaining changed window `<= 4000` total lines, compute exact LCS-based `+insertions / -deletions`; otherwise approximate via multiset hash difference (`+` / `-` counts) in O(N) time and O(N) typed-array space.
  - Pre-compute per-turn delta badges (`turnStats`) in `RevertBar` comparing consecutive turns (like Claude Code's `computeDiffStatsBetweenMessages`), plus full cumulative `targetSnapshot -> disk` diff stats when the user confirms a turn.
- **Rewind Execution (`fileHistoryRewind`):**
  - When restoring code to `targetSnapshot`:
    - For each `trackingPath` in `trackedFiles`: resolve target backup (falling back to earliest backup).
    - If `skippedLarge`: skip modifying that file and report it in a non-fatal warning note.
    - If `backupFileName === null`: `fs.promises.unlink(absPath)` if present (ignoring `ENOENT`).
    - If `backupFileName !== null`: restore via `fs.promises.copyFile(backupPath, absPath)` when `hasFileChanged` is true, restoring mode cleanly.
  - Clear `fileStateRef.current.clear()` so `read`-before-`edit` and staleness tracking re-sync cleanly, and increment `filesRevision` so `@` file completion updates.

### 5.3 Low-Memory Session Persistence & Transcript Windowing (`src/core/sessions.ts`, `src/ui/screens/SessionScreen.tsx`)

- **`ChatEntry` & `ChatSessionRecord` additions (backward-compatible):**
  - `ChatEntry.createdAt?: string` (ISO timestamp stamped on new entries; `RevertBar` gracefully omits relative age when absent on older sessions).
  - `ChatEntry.turnKind?: 'prompt' | 'command'` (*Builder call:* `runModelTurn` stamps `turnKind: 'prompt'` on its `userEntry`; non-model slash-command echoes like `/help` and `/model` stamp `turnKind: 'command'`; `/copy` confirmations and code-only `/revert` notices append system entries only. `RevertBar` and `/revert [N]` include only `role === 'user'` entries where `turnKind === 'prompt'`, or for legacy sessions without `turnKind`, trimmed text not starting with `'/'`.)
  - `ChatEntry.activeContextTokens?: number` (*Builder call:* stamped on the finalized `assistant` entry from `liveUsage.lastTurnActiveContextTokens` — ~25 bytes per turn — so conversation revert accurately rewinds `ctx %` in `HeaderBar`/`StatusBar`.)
  - `ChatSessionRecord.fileHistory?: FileHistoryState` (defaults to empty `{ snapshots: [], trackedFiles: [], sequence: 0 }` on older sessions via `loadSession`).
- **Cached Session Index in `listSessions()`:** Keep a module-level `Map<string, { mtimeMs: number; size: number; summary: ChatSessionSummary }>` in `sessions.ts` so repeat `/resume` opens only `stat` unchanged files instead of reading and `JSON.parse`ing every session file every time. Update `deleteSession(id)` to also remove `<base>/file-history/<safeSessionId>/`.
- **Reverting Conversation State in `App.tsx`:**
  - Identify target `userEntry` index `idx` in `session.entries`.
  - **Restore conversation (`both` or `conversation`):**
    - `nextEntries = session.entries.slice(0, idx)`.
    - **Usage & Context Rewind:** *[Builder call]* Preserve cumulative billing/token spend (`costUsd`, `totalTokens`, `usage.turns`, `usage.totalCostUsd`, `usage.byModel`) because API calls already occurred, while rewinding `usage.lastTurnActiveContextTokens` to the last surviving assistant entry's `activeContextTokens ?? 0` (and resetting `lastContextBreakdown` to empty when `nextEntries.length === 0`) so `ctx %` matches the rewound transcript.
    - If `option === 'both'`, truncate `fileHistory.snapshots` to snapshots strictly before `userEntry.id`, rebuild `trackedFiles` from surviving snapshots' keys, bump `sequence`, and run `pruneUnreferencedBackups` asynchronously.
    - If `option === 'conversation'`, preserve existing workspace baseline for any files touched in removed turns by keeping `trackedFiles` and merging any first-introduced backups into the latest surviving snapshot (or a synthetic baseline if none remain) so a future `/revert` doesn't lose track of files still on disk! *[Builder call: preserving baselines when reverting conversation-only avoids orphaned un-revertable edits on disk.]*
    - Keep user on `screen === 'session'` (even if `nextEntries.length === 0`, resetting `title: 'New Chat'` and `titleGenerated: false`), seed `userEntry.text` into `Composer` via `seedPrompt`, and persist via `saveSessionAsync` (or `deleteSession(session.id)` if `nextEntries.length === 0` *[Builder call: cleans empty session JSON files just like `saveSession` skips 0-entry saves, while keeping the active in-memory `session` object ready for the resubmitted prompt]*).
  - **Restore code only (`code`):** Leave `session.entries` unchanged, append a concise system notice (`Restored N file(s) (+A -D) to before "<truncated prompt>".`), and keep workspace `FileStateCache` reset.
  - Abort any active stream before executing a revert; `/revert` is blocked cleanly while streaming is active or handled consistently with `/resume`/`/new`.
- **Scroll-Aware Windowing in `SessionScreen.tsx`:**
  - Currently `visibleEntries = entries.slice(-16)`. Extend `SessionScreen` scrollback dynamically so scrolling up with `PgUp`/`Ctrl+U` expands the mounted window slightly when `scrollOffset` nears the top (e.g., slicing based on an adaptive window up to 48 entries only while scrolled up, defaulting to the last 16 entries at `scrollOffset === 0`) so normal steady-state rendering never mounts old `MarkdownText` ASTs.

### 5.4 `/revert` Command & `RevertBar` UI (`src/ui/components/RevertBar.tsx`, `src/core/commands.ts`)

- **Command Registration:** Add `revert` (`category: 'SESSION'`, `argsHint: '[turn]'`, `aliases: ['rewind', 'undo']`, `description: 'Revert messages and/or workspace code edits'`) to `BUILTIN_COMMANDS` in `src/core/commands.ts`.
- **Composer Seeding (`src/ui/components/Composer.tsx`):** Add optional prop `seedPrompt?: { text: string; nonce: number } | null` so `App.tsx` can restore the reverted user prompt directly into the input box (`setEdit({ value: seedPrompt.text, cursor: seedPrompt.text.length })`, resetting `historyIdx` and `dismissedToken`) only when `nonce` increments.
- **`RevertBar` Component (`src/ui/components/RevertBar.tsx`):**
  - Docked inline above `Composer` with `flexShrink={0}` (`EffortBar`/`ApprovalBar` visual grammar: `┌─ ◈ REVERT · ... ─┐`, single-pixel `THEME.inkSubtle` borders, `THEME.accent` selection glyph `▸`, `THEME.ok`/`THEME.err` diff counts, `THEME.warn` shell-edit caveat).
  - Active only when `!effortOpen && !pendingApproval`. Disables `Composer` input while open.
  - **Empty guard:** If the current session has zero revertible prompt turns, append a short system notice (`Nothing to revert yet.`) instead of opening an empty picker.
  - **`/revert [N]` arg parsing:** `N >= 1` (`1` = most recent prompt turn, `2` = second most recent, etc.) preselects that turn and skips straight to Step 2 confirmation (`Esc` closes immediately). Invalid `N` or out-of-range prints clear usage/bounds notice.
  - **Step 1 — Checkpoint List:** Lists chronological prompt turns + `(current)` at bottom in a bounded viewport window (`MAX_VISIBLE_TURNS = 5` to keep transcript visible above within 24-row terminals). Navigation: `↑`/`↓` (or `k`/`j`), `Enter` confirms selection (selecting `(current)` closes `RevertBar`), `Esc` cancels.
  - **Step 2 — Restore Action Picker:**
    - If `!workspace.ssh && !workspaceMismatch && diffStats.filesChanged.length > 0`:
      1. `Restore code and conversation`
      2. `Restore conversation only`
      3. `Restore code only`
      4. `Never mind`
    - Otherwise:
      1. `Restore conversation`
      2. `Never mind`
    - Shows file summary (`Restoring +18 -4 in app.ts and 1 other file` + `⚠ Reverting does not affect files edited manually or via shell.`), or `Workspace changed since this checkpoint; code restore disabled.`, or `No code changes to restore.` Controls: `↑`/`↓`, `1-4` quick select, `Enter` execute, `Esc` go back to Step 1 (or close if entered via `/revert N`).

### 5.5 `/copy` Command, `CopyBar` & Clipboard Utility (`src/core/clipboard.ts`, `src/ui/components/CopyBar.tsx`)

- **Command Registration:** Add `copy` (`category: 'SESSION'`, `argsHint: '[N|full]'`, `aliases: ['cp', 'yank']`, `description: 'Copy latest response or code block to clipboard'`) to `BUILTIN_COMMANDS`.
- **Config Persistence (`src/core/config.ts`):** Add optional `copyFullResponse?: boolean` on `OrthogonalisConfig` (parsed cleanly in `loadConfig`, omitted/false by default), plus helper `setCopyFullResponse(config, enabled)`.
- **Assistant Message & Code Block Extraction:**
  - Walk `session.entries` newest-first up to `MAX_COPY_LOOKBACK = 20`, keeping `role === 'assistant'` entries whose `text.trim()` is non-empty and not synthetic failure/abort placeholders (`(empty response)`, `[Generation stopped by user]`, or `Error: ...` when `activity?.summary === 'Request failed'`).
  - Argument parsing:
    - No arg or `1` → latest (`age = 0`)
    - `full` → latest (`age = 0`) with `forceFull = true`
    - `N` (`2..20`) → `age = N - 1` (supports optional `N full` e.g. `/copy 2 full`)
    - Anything else or `N > available` → clear system usage/bounds message.
  - Lightweight fenced code block scanner (`extractCodeBlocks(markdown)`): Single-pass line scanner supporting backtick (` ``` `) and tilde (`~~~`) fences with `lang` info string (zero AST objects kept). Sanitizes `lang` via `/[^a-zA-Z0-9]/g` to prevent path traversal when choosing fallback extension (`copy.<lang>` or `copy.txt`).
- **Clipboard Backend (`src/core/clipboard.ts`):**
  - Asynchronous `copyToClipboard(text, filename)`:
    1. Emits OSC 52 (`\x1b]52;c;<base64>\x07`, or `tmux` DCS passthrough after `tmux load-buffer [-w] -` when `TMUX` is set).
    2. When `!process.env.SSH_CONNECTION`, runs native OS clipboard writer:
       - `win32`: pipes UTF-8 via stdin to `powershell.exe -NoProfile -NonInteractive -Command "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())"` with fallback to `clip` (`execFile` / `spawn`, 2s timeout) so Unicode/Markdown characters aren't garbled by ANSI codepages! *[Builder call: PowerShell `Set-Clipboard` handles Unicode far more reliably than legacy `clip.exe` on Windows.]*
       - `darwin`: `pbcopy`.
       - `linux`: probes `wl-copy` → `xclip -selection clipboard` → `xsel --clipboard --input`, caching the working binary in memory.
    3. Writes fallback file to `path.join(os.tmpdir(), 'orthogonalis', filename)` (bounded overwrite of `response.md` or `copy.<ext>`, never leaking unbounded temp files).
    4. Returns `{ charCount, lineCount, fallbackPath, nativeOk }` so callers print a crisp 1-line confirmation (`Copied to clipboard (1,240 chars, 38 lines) · <tempPath>`).
- **Immediate Copy vs. `CopyBar` UI (`src/ui/components/CopyBar.tsx`):**
  - If `codeBlocks.length === 0 || config.copyFullResponse || forceFull`: copies full text immediately and appends a system confirmation entry.
  - Otherwise opens `CopyBar` docked above `Composer`:
    - Options: `Full response (X chars, Y lines)`, numbered fenced code blocks (`1st non-empty line truncated…` + `lang · N lines`), and `Always copy full response` (sets `config.copyFullResponse = true` and saves config).
    - Controls: `↑`/`↓` select, `1-9` quick jump, `Enter` copy (+ write temp file), `w` write temp file only without touching clipboard, `Esc` cancel.

### 5.6 Testing & Verification Plan
- **Unit & Integration Tests (`tests/revert-copy.test.ts`):**
  - Hermetic `fileHistory` tests via `ORTHOGON_CONFIG_PATH`: turn snapshot reuse fast path (unchanged `mtimeMs + size` avoids re-copy), pre-edit/write backup capture, new file creation (`null` backup -> deleted on rewind), multi-edit within one turn preserves pre-turn backup, conversation-only revert baseline retention, content-addressed dedup + GC pruning, `> 5 MiB` large-file skip, `<= 512 KiB` `Uint32Array` diff stats vs `> 512 KiB` / binary skip.
  - Clipboard & `/copy` tests: fenced code block extraction & path-traversal sanitization of `lang`, `collectRecentAssistantTexts` lookback skipping errors/empty turns, OSC 52 + `tmux` DCS formatting, temp-file fallback write, `/copy N` & `/copy full` parsing.
  - Session cache & `/revert` turn truncation tests: `listSessions()` mtime cache invalidation, `deleteSession()` pruning `file-history/<id>`.
  - Interactive UI / `--preview` smoke tests (`preview.ts` updated with `revert` and `copy` views verified at `--cols 80` and in `tests/ui-layout.test.ts`).
