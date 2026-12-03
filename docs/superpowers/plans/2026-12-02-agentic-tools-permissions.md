# Agentic Tools, Multi-Step Loop & `/permissions` Implementation Plan

> **For agentic workers:** Implementation plan for Milestone 1 based on `docs/superpowers/specs/2026-12-02-agentic-tools-permissions-design.md`. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Equip Orthogonalis with native multi-provider tool calling, 8 built-in coding tools (`read`, `edit`, `write`, `glob`, `grep`, `shell`, `webfetch`, `websearch` via DuckDuckGo), a standalone multi-step agent loop, and a 3-tier `/permissions` system (`Request Review`, `Automatic` with LLM safety classifier, `Full Autonomy`) with inline approval UI.

**Tech Stack:** TypeScript (`strict: true`, `module: NodeNext`), Node.js 22+, Ink 5, React 18, `node:test` via `npx tsx --test`.

## Global Constraints
- Zero new runtime dependencies in `package.json`.
- Relative TS imports must use `.js` extensions.
- Transparent backgrounds with Architectural Slate + Ice Cyan `THEME` tokens; 80-col terminal fit.
- Backward-compatible `config.json` and `sessions/*.json` loading.

---

### Task 0: Save Spec & Plan Docs
- [ ] Write `docs/superpowers/specs/2026-12-02-agentic-tools-permissions-design.md`
- [ ] Write `docs/superpowers/plans/2026-12-02-agentic-tools-permissions.md`

### Task 1: Multi-Provider Tool Calling (`src/core/llm.ts`)
- [ ] Extend `LlmMessage`, `LlmToolCall`, `LlmToolDefinition`, `StreamChatParams`, `StreamChatResult`
- [ ] Implement OpenAI-compatible, Anthropic, and Google Gemini tool serialization & SSE accumulation
- [ ] Add `tests/llm-tools.test.ts` and verify with `npx tsx --test tests/llm-tools.test.ts`

### Task 2: Tool Runtime & Core Utilities (`src/core/tools/`)
- [ ] Create `types.ts`, `paths.ts`, `fileState.ts`, `output.ts`, `inputRepair.ts`, `registry.ts`
- [ ] Add `tests/tool-runtime.test.ts` and verify with `npx tsx --test tests/tool-runtime.test.ts`

### Task 3: Filesystem & Search Built-in Tools (`src/core/tools/builtin/`)
- [ ] Implement `read.ts`, `edit.ts`, `write.ts`, `glob.ts`, `grep.ts`
- [ ] Add `tests/fs-search-tools.test.ts` and verify with `npx tsx --test tests/fs-search-tools.test.ts`

### Task 4: Shell & DuckDuckGo Web Tools (`src/core/tools/`)
- [ ] Create `shellSafety.ts`, `builtin/shell.ts`, `builtin/webfetch.ts`, `builtin/websearch.ts`, `builtin/index.ts`
- [ ] Add `tests/shell-web-tools.test.ts` and verify with `npx tsx --test tests/shell-web-tools.test.ts`

### Task 5: 3-Tier `/permissions` Engine & Classifier (`src/core/config.ts`, `src/core/permissions.ts`)
- [ ] Extend `OrthogonalisConfig` with `PermissionConfig` & setters
- [ ] Implement rule matching, session grant derivation, 5-step evaluator, LLM safety classifier & circuit breaker
- [ ] Add `tests/permissions.test.ts` and verify with `npx tsx --test tests/permissions.test.ts`

### Task 6: Standalone Agent Loop, Session & Usage Integration (`src/core/agent.ts`, `sessions.ts`, `usage.ts`)
- [ ] Add `toolMessages?` to `ChatEntry` (`sessions.ts`) and `toolTokens?` to `ContextBreakdown` (`usage.ts`)
- [ ] Implement `runAgentTurn`, batch partitioning, history reconstruction, abort/rejection padding
- [ ] Add `tests/agent-loop.test.ts` and verify with `npx tsx --test tests/agent-loop.test.ts`

### Task 7: TUI Integration (`/permissions`, `ApprovalBar`, `StatusBar`, `UsageScreen`, `App.tsx`, `preview.ts`, `index.tsx`)
- [ ] Register `/permissions` in `commands.ts`
- [ ] Create `ApprovalBar.tsx` and `PermissionsScreen.tsx`
- [ ] Update `StatusBar.tsx`, `UsageScreen.tsx`, `ReceptionScreen.tsx`, `SessionScreen.tsx`, `App.tsx`, `preview.ts`, `index.tsx`

### Task 8: Final Verification
- [ ] Run `npm run typecheck`
- [ ] Run `npm run build`
- [ ] Run `npx tsx --test tests/*.test.ts`
- [ ] Inspect `node dist/index.js --preview permissions --cols 80`, `--preview approval --cols 80`, `--preview session --cols 80`, `--preview usage --cols 80`
