# Agentic Tools, Multi-Step Loop & `/permissions` Design (Milestone 1)

**Date:** 2026-12-02  
**Status:** Approved (Approach A — Native Multi-Provider Tool Engine + Modular `ToolRegistry` & Standalone Agent Loop)  

## 1. Intent & Why

Orthogonalis previously operated as a single-turn streaming chat TUI: `src/core/llm.ts` streamed plain text and reasoning across OpenAI-compatible, Anthropic, and Google Gemini APIs, and `src/App.tsx` executed one completion per user prompt with up to 3 pre-injected `@file` snippets. Meanwhile, the UI (`ActivityBlock.tsx`, `CODE`/`PLAN`/`ASK` modes, `usage.ts`, `sessions.ts`) was already shaped for an autonomous coding agent.

This milestone equips Orthogonalis to perform standard end-to-end coding tasks autonomously—inspecting repositories, searching code, editing and creating files safely, running build/test shell commands, and looking up web documentation via DuckDuckGo—while giving the user transparent control via a 3-tier `/permissions` system with a Claude-Code-style safety classifier. It integrates incrementally with Orthogonalis's zero-bloat architecture and leaves clean extension seams for future milestones (live MCP servers, workflow tools, subagents).

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- Native multi-provider tool calling across OpenAI-compatible (OpenAI, OpenRouter, xAI, Custom proxies), Anthropic, and Google Gemini without adding heavy SDK dependencies.
- 8 built-in coding tools registered in a pluggable `ToolRegistry`: `read`, `edit`, `write`, `glob`, `grep`, `shell`, `webfetch`, and `websearch` (DuckDuckGo).
- Reliable multi-step agent loop decoupled from React UI, with parallel execution for concurrency-safe read-only tools, serial execution for mutating tools, live `ActivityBlock` telemetry, accurate per-step token/cost tracking, and abort-safe tool history persistence.
- 3-tier `/permissions` system + classifier: `Request Review`, `Automatic` (fast-path + LLM safety classifier + denial circuit breaker), and `Full Autonomy`, with an interactive `/permissions` management screen and an inline session `ApprovalBar`.
- Mode-aware tool gating: `CODE` gets full tools gated by `/permissions`; `PLAN` and `ASK` are restricted to read-only inspection and web tools (`read`, `glob`, `grep`, `webfetch`, `websearch`).
- Cross-platform reliability on Windows (PowerShell / Node fallbacks when `rg` is absent) and POSIX (`bash`/`sh`).

### Non-Goals (deferred to later milestones)
- Subagents / multi-agent teams.
- Live MCP client runtime for `mcp.json` servers (Milestone 2 will register MCP tools into `ToolRegistry`).
- `todowrite`, `ask_user`, LSP code intelligence, git worktree tools, notebook editing, and automatic context compaction.
- Real SSH remote execution (SSH workspaces remain preview-only; local FS/shell tools return a clear notice when an SSH workspace is attached).

### Anti-Goals
- Silent fuzzy-distance file overwrites (`edit` uses exact + narrow normalization, or fails with a miss hint).
- Broken conversation history on abort (never leave dangling `tool_call` messages without matching `tool` results).
- Orphaned shell child processes on timeout/abort.
- Regressions to existing custom-proxy retries (`stream_options` 400/422 fallback), 5-bucket usage accounting, OpenRouter `usage.cost`, or effort controls.

## 3. Constraints
- TypeScript (`strict: true`, `module: NodeNext`), Node.js 22+, Ink 5 + React 18 TUI.
- Zero new runtime npm dependencies: Node built-ins only (`node:fs`, `node:path`, `node:child_process`, native `fetch`, `node:dns`).
- Windows-first + POSIX compatibility (CRLF preservation, PowerShell execution, `taskkill /T /F`, pure-Node `glob`/`grep` fallbacks).
- Prompt-cache friendliness: built-in tool lists sorted deterministically by name.

## 4. Approaches Considered
1. **Approach A — Native Multi-Provider Tool Engine + Modular `ToolRegistry` & Standalone Agent Loop (Selected):** Zero new runtime deps; full control over OpenAI/Anthropic/Gemini streaming quirks, custom-proxy retries, OpenRouter `usage.cost`, parallel/serial batching, and abort padding.
2. **Approach B — Vercel AI SDK (`ai` + provider adapters + `zod`):** Fewer hand-written SSE parsers, but heavy dependencies that fight Orthogonalis's custom-proxy resilience and 5-bucket usage accounting.
3. **Approach C — Minimal Shell-Centric Harness (`shell`, `read`, `edit` only):** Weak Windows reliability, poor permission separation for `PLAN`/`ASK` and `Request Review`, and no native DuckDuckGo search or HTML-to-Markdown `webfetch`.

## 5. Architecture

### 5.1 Multi-Provider Tool Calling (`src/core/llm.ts`)
- Discriminated union `LlmMessage` (`system`, `user`, `assistant` with optional `thinking?`/`toolCalls?`, `tool` with `toolCallId`, `toolName`, `content`, `isError?`).
- `LlmToolCall` preserves `{ id, name, arguments, rawArguments, thoughtSignature? }`.
- Wire adapters for OpenAI-compatible (`tools`, `delta.tool_calls` accumulation, `role: 'tool'`), Anthropic (`tools`, `tool_use` + `input_json_delta`, merged `tool_result` blocks, `max_tokens >= 8192`), and Google Gemini (`functionDeclarations` with sanitized JSON schema, `functionCall` + `thoughtSignature`, merged `functionResponse` parts).
- Malformed tool JSON never crashes SSE streaming; `rawArguments` is preserved for input repair / validation feedback.

### 5.2 Modular Tool Runtime & 8 Built-in Tools (`src/core/tools/`)
- Fail-closed `ToolDefinition` contract (`isReadOnly`, `isConcurrencySafe`, `isDestructive` default `false`).
- `ToolRegistry`: alphabetical sort; `CODE` gets all 8 tools; `PLAN`/`ASK` get read-only tools excluding `shell`.
- `inputRepair.ts`: aliases (`bash`→`shell`, `read_file`→`read`, etc.), lenient JSON fence recovery, scalar coercion, unknown-key stripping, and required-key validation.
- `FileStateCache` (`fileState.ts`): 100-entry LRU enforcing read-before-edit/overwrite + mtime staleness check (with content-equality fallback for Windows AV/OneDrive drift) + unchanged-read dedup.
- `ToolOutputManager` (`output.ts`): 2000-line / 30,000-char cap, head+tail truncation for `shell`/`grep`, spill-to-disk under `~/.orthogonalis/tool-output/<sessionId>/<callId>.txt`, empty-output guard.
- 8 built-in tools: `read`, `edit` (3-tier match + CRLF preservation + duplicate line reporting + miss hints), `write`, `glob` (`rg` + pure-Node fallback), `grep` (`rg` + pure-Node fallback), `shell` (PowerShell on Windows / bash on POSIX, interactive TUI blocklist, process-tree kill, static read-only classification), `webfetch` (HTTP(S)-only SSRF guard across redirects, 2 MiB cap, zero-dep HTML→Markdown/text), `websearch` (DuckDuckGo HTML endpoint + Instant Answer JSON fallback).

### 5.3 Three-Tier `/permissions` System & Classifier (`src/core/permissions.ts`, `src/core/config.ts`)
- Persisted `PermissionConfig`: `{ tier: 'request-review' | 'automatic' | 'full-autonomy', classifierModelKey: string | null, allowRules: string[], denyRules: string[] }`. Default tier: `'request-review'`.
- Rule syntax: `<tool>` or `<tool>:<glob>`. Broad wildcards (`*`, `**`, bare `<tool>`) never silently match sensitive paths (`.env*`, `*.pem`, `*.key`, `id_rsa*`, `~/.orthogonalis/config.json`, etc.).
- 5-step evaluation:
  1. Mode gate (`PLAN`/`ASK` deny non-read-only).
  2. SSH preview gate (deny local FS/shell tools).
  3. Bypass-immune guards (interactive TUI blocklist, explicit `denyRules`, `.git/` internal writes always `ask`).
  4. Explicit `allowRules` + session grants.
  5. Tier policy:
     - `request-review`: auto-allows in-workspace non-sensitive `read`/`glob`/`grep`, `websearch`, and read-only `shell`; prompts via `ApprovalBar` for `edit`, `write`, mutating `shell`, `webfetch`, external paths, and sensitive-file reads.
     - `automatic`: fast-paths read-only non-sensitive tools, `webfetch`/`websearch`, and non-sensitive in-workspace `edit`/`write`; routes mutating `shell`, external paths, and sensitive files to the LLM safety classifier (`classifierModelKey ?? activeModel`, `effort: 'low'`, `maxTokens: 256`, 15s timeout, JSON `{"decision":"allow"|"block","reason":"..."}`) with a 3-consecutive / 20-total denial circuit breaker that fails closed to `ApprovalBar`.
     - `full-autonomy`: auto-allows everything clearing Steps 1–3.
- UI: `/permissions [review|auto|full]` command, `PermissionsScreen`, compact `StatusBar` badge (`review` / `auto` / `full-auto`), and inline `ApprovalBar` (`y`/`Enter` Allow once, `a` Always allow narrow session scope, `n` Reject + cancel siblings, `f` Reject with 1-line feedback, `Esc` Abort entire turn).

### 5.4 Standalone Agent Loop & Persistence (`src/core/agent.ts`, `src/core/sessions.ts`, `src/core/usage.ts`)
- `runAgentTurn()` decoupled from `App.tsx`, `MAX_AGENT_STEPS = 25` (with final no-tools wrap-up), parallel read-only batching (`MAX_TOOL_CONCURRENCY = 6`), serial mutating execution, live `ActivityBlock` updates, per-step `usage.ts` accounting (including classifier spend and optional `toolTokens` breakdown), whole-turn history boundary trimming, and guaranteed 1-to-1 `toolCall` ↔ `tool` message padding on abort or rejection.
