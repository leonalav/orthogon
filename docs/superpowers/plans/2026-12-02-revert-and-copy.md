# `/revert` and `/copy` Commands Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Equip Orthogonalis with Claude-Code-style `/revert` (per-turn conversation + disk-backed file checkpoint rollback) and `/copy` (latest/Nth response + fenced code block clipboard picker) with minimal V8 memory overhead.

**Architecture:** Pre-edit and pre-write file snapshots are stored content-addressed on disk (`~/.orthogonalis/file-history/<sessionId>/<pathHash16>@<contentHash16>`) using streaming SHA-256 and `fs.promises.copyFile`, with only lightweight metadata saved in `ChatSessionRecord`. Lazy `Uint32Array` FNV-1a line-hash diffing runs only while `RevertBar` is open, while both `RevertBar` and `CopyBar` dock cleanly above `Composer` inside `SessionScreen`.

**Tech Stack:** TypeScript (`strict: true`, `"module": "NodeNext"`), Node.js 22+ built-ins (`node:fs`, `node:path`, `node:crypto`, `node:os`, `node:child_process`), React 18, Ink 5, Node `node:test` + `tsx`.

**Spec:** [2026-12-02-revert-and-copy-design.md](file:///a:/orthogon/docs/superpowers/specs/2026-12-02-revert-and-copy-design.md)

## Global Constraints

- Zero new runtime npm dependencies (`package.json` `dependencies` stays `ink`, `pngjs`, `react`).
- TypeScript `strict: true` with `"module": "NodeNext"` — every relative import in `src/` and `tests/` must use `.js`.
- `a:\orthogon` is not a git repository; never invoke `git` commands or depend on git state.
- Hermetic storage in tests: checkpoint and session paths honor `ORTHOGON_CONFIG_PATH` parent dir (falling back to `getOrthogonHome()`).
- Ink 5 viewport rules: root `height={Math.max(10, termRows - 1)}`, `flexShrink={0}` on docked bars (`RevertBar`, `CopyBar`), transparent backgrounds (`THEME`), clean fit at `80` columns.

## Review Focus

1. Multi-edit within one turn preserves the pre-turn backup (`v0`), and consecutive turns with unchanged `mtimeMs + size` reuse backup refs in `O(1)` without hashing or copying.
2. Conversation-only revert all the way back to Turn 0 retains `baselineBackups` so a subsequent turn still knows newly created files did not exist originally.
3. Windows path casing (`C:\Dir` vs `c:\dir`) passes workspace matching on `win32`, while real cross-directory mismatches or `isSshWorkspace` block code restore safely without touching disk.
4. Nested/tilde code fences (e.g., ```` ````md ```` wrapping ```` ```ts ````) and malicious `lang` strings (`../../etc/passwd`) extract and sanitize cleanly in `/copy`.
5. Non-model slash commands (`/help`, `/model`, `/copy`) tagged `turnKind: 'command'` are omitted from `/revert` turns, `/revert [N]` indexing, and LLM `reconstructHistoryMessages`.

---

### Task 1: Content-Addressed Low-Memory File History (`src/core/fileHistory.ts`)

**Files:**
- Create: `src/core/fileHistory.ts`
- Test: `tests/revert-copy.test.ts`

**Interfaces:**
- Produces:
  - `FileHistoryBackup`, `FileHistorySnapshot`, `FileHistoryState`, `SnapshotDiffStats`
  - `createEmptyFileHistoryState(): FileHistoryState`
  - `normalizeFileHistoryState(raw: unknown): FileHistoryState`
  - `sameWorkspacePath(a: string, b: string): boolean`
  - `toTrackingPath(absPath: string, workspaceCwd: string): string`
  - `fromTrackingPath(trackingPath: string, workspaceCwd: string): string`
  - `fileHistoryMakeTurnSnapshot(params): Promise<FileHistoryState>`
  - `createTurnMutationTracker(params): (absPath: string) => Promise<void>`
  - `fileHistoryCheckWorkspace(state, userEntryId, currentWorkspaceCwd, isSshWorkspace): { ok: boolean; reason?: string }`
  - `fileHistoryGetDiffStats(params): Promise<SnapshotDiffStats>`
  - `fileHistoryGetTurnDeltaStats(params): Promise<SnapshotDiffStats>`
  - `fileHistoryRewind(params): Promise<{ filesChanged: string[]; skippedLarge: string[] }>`
  - `truncateFileHistoryAfterRevert(state, userEntryId, codeRestored): FileHistoryState`
  - `pruneUnreferencedBackups(sessionId: string, state: FileHistoryState): Promise<void>`
  - `deleteSessionFileHistory(sessionId: string): void`

- [ ] **Step 1: Write failing tests in `tests/revert-copy.test.ts`** covering pre-turn backup preservation across multi-edits, new-file deletion on rewind, unchanged `mtimeMs+size` fast path, `baselineBackups` preservation across conversation-only revert to turn 0, blob pruning on code+conversation revert, Windows case-insensitive vs mismatched workspace checks, and `> maxBackupBytes` / binary `0x00` guards.
- [ ] **Step 2: Run test to verify it fails:** `npx tsx --test tests/revert-copy.test.ts` -> fails with missing `fileHistory.js`.
- [ ] **Step 3: Implement `src/core/fileHistory.ts`** using streaming SHA-256 (`64 KiB` chunks), `fs.promises.copyFile`, `MAX_SNAPSHOTS = 50`, `MAX_BACKUP_FILE_BYTES = 5 MiB`, `MAX_DIFF_BYTES = 512 KiB`, and `Uint32Array` FNV-1a line hashing with bounded O(min(N, M)) LCS diff (`<= 4000` lines).
- [ ] **Step 4: Run tests to verify green:** `npx tsx --test tests/revert-copy.test.ts`.

---

### Task 2: Clipboard, `/copy` Parser, Config & Session Summary Cache

**Files:**
- Create: `src/core/clipboard.ts`
- Modify: `src/core/config.ts`
- Modify: `src/core/sessions.ts`
- Modify: `src/core/commands.ts`
- Test: `tests/revert-copy.test.ts`

**Interfaces:**
- Consumes: `deleteSessionFileHistory`, `FileHistoryState`, `createEmptyFileHistoryState`, `normalizeFileHistoryState` from `src/core/fileHistory.js`
- Produces:
  - `clipboard.ts`: `CodeBlockItem`, `extractCodeBlocks(markdown)`, `sanitizeLangExtension(lang)`, `collectRecentAssistantReplies(entries, maxLookback?)`, `parseCopyArgs(rawArg, availableCount)`, `buildOsc52Sequence(text, env?)`, `copyTextToClipboard(text, filename, options?)`
  - `config.ts`: `copyFullResponse?: boolean` on `OrthogonalisConfig`, `setCopyFullResponse(config, enabled)`
  - `sessions.ts`: `createdAt?`, `turnKind?`, `activeContextTokens?` on `ChatEntry`; `fileHistory?` on `ChatSessionRecord`; `isRevertibleUserEntry(entry)`; cached `listSessions()`; `deleteSessionFileHistory` cleanup in `deleteSession`
  - `commands.ts`: `/revert` (`rewind`, `undo`) and `/copy` (`cp`, `yank`) entries in `BUILTIN_COMMANDS`

- [ ] **Step 1: Append failing tests to `tests/revert-copy.test.ts`** covering nested/tilde fenced block extraction, path-traversal `lang` sanitization, `collectRecentAssistantReplies` error skipping, `parseCopyArgs`, OSC 52 + tmux DCS passthrough formatting, temp-file write, `setCopyFullResponse`, `isRevertibleUserEntry`, `listSessions()` cache invalidation, `deleteSession()` file-history cleanup, and slash command matching.
- [ ] **Step 2: Run test to verify failure:** `npx tsx --test tests/revert-copy.test.ts`.
- [ ] **Step 3: Implement `clipboard.ts` and update `config.ts`, `sessions.ts`, `commands.ts`.**
- [ ] **Step 4: Run test to verify pass:** `npx tsx --test tests/revert-copy.test.ts`.

---

### Task 3: Pre-Mutation Tool Hooks & Agent History Filtering

**Files:**
- Modify: `src/core/tools/types.ts`
- Modify: `src/core/tools/builtin/edit.ts`
- Modify: `src/core/tools/builtin/write.ts`
- Modify: `src/core/agent.ts`
- Test: `tests/revert-copy.test.ts`

**Interfaces:**
- Consumes: `createTurnMutationTracker`, `fileHistoryMakeTurnSnapshot`, `fileHistoryRewind`
- Produces: `onBeforeFileMutate?: (absPath: string) => Promise<void>` on `ToolExecutionContext` and `RunAgentTurnParams`; command-entry filtering in `reconstructHistoryMessages`

- [ ] **Step 1: Append integration tests to `tests/revert-copy.test.ts`** verifying `runAgentTurn` captures pre-edit/pre-write checkpoints via `onBeforeFileMutate`, skips backup when `edit` fails `old_string` match, and excludes `turnKind: 'command'` user entries from `reconstructHistoryMessages`.
- [ ] **Step 2: Run test to verify failure.**
- [ ] **Step 3: Update `types.ts`, `edit.ts`, `write.ts`, `agent.ts`.**
- [ ] **Step 4: Run test to verify green:** `npx tsx --test tests/revert-copy.test.ts`.

---

### Task 4: `RevertBar`, `CopyBar`, `Composer` Seed, `SessionScreen`, `App.tsx` & `--preview`

**Files:**
- Create: `src/ui/components/RevertBar.tsx`
- Create: `src/ui/components/CopyBar.tsx`
- Modify: `src/ui/components/Composer.tsx`
- Modify: `src/ui/screens/SessionScreen.tsx`
- Modify: `src/App.tsx`
- Modify: `src/ui/preview.ts`
- Modify: `src/index.tsx`
- Test: `tests/ui-layout.test.ts`

**Interfaces:**
- Produces: `RevertBar`, `CopyBar`, `Composer` `seedPrompt`, `SessionScreen` adaptive windowing + bar docking, `App.tsx` `/revert` & `/copy` handlers + turn checkpoint lifecycle, `--preview revert` & `--preview copy`

- [ ] **Step 1: Add failing UI & preview tests to `tests/ui-layout.test.ts`** asserting `80x24` `SessionScreen` with `RevertBar` open, `80x24` `SessionScreen` with `CopyBar` open (10 blocks), `seedPrompt` pre-fill, and `renderStaticPreview('revert'|'copy', ..., 80)` line widths `<= 80`.
- [ ] **Step 2: Run `npx tsx --test tests/ui-layout.test.ts` to verify failure.**
- [ ] **Step 3: Implement `RevertBar.tsx`, `CopyBar.tsx`, update `Composer.tsx`, `SessionScreen.tsx`, `App.tsx`, `preview.ts`, and `index.tsx`.**
- [ ] **Step 4: Run `npx tsx --test tests/ui-layout.test.ts` to verify green.**

---

### Task 5: Full Verification (`verification-before-completion`)

- [ ] Run `npm run typecheck` (exit 0)
- [ ] Run `npm run build` (exit 0)
- [ ] Run `npx tsx --test tests/*.test.ts` (all tests pass, 0 failures)
- [ ] Verify `--preview revert --cols 80` and `--preview copy --cols 80` render cleanly within 80 columns.
