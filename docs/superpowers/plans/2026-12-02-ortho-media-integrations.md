# `ortho` CLI, Multimodal Media (`Alt+V`) & Dynamic External Integrations Plan

**Goal:** Switch the CLI binary to `ortho`, add `/workspace` non-existent directory creation confirmation `(y/n)`, support `Alt+V` image attachments across OpenAI/Anthropic/Gemini, remove hardcoded marketplaces in favor of dynamic external discovery (Claude Code, Codex, Cursor, Gemini, OpenCode) under `/customize` → **My plugins**, and connect live stdio + Streamable HTTP MCP servers with clean auth-error diagnostics.

## Batches
1. **Batch 1 — `ortho` CLI + `/workspace` mkdir prompt:** `package.json`, `src/index.tsx`, `src/ui/screens/WorkspaceScreen.tsx`.
2. **Batch 2 — Multimodal Media (`Alt+V` + providers):** `src/core/media.ts`, `src/core/llm.ts`, `src/core/agent.ts`, `src/core/sessions.ts`, `src/ui/components/Composer.tsx`, `src/ui/screens/{ReceptionScreen,SessionScreen}.tsx`, `src/App.tsx`.
3. **Batch 3 — Zero-Hardcoding Discovery + Live MCP Runtime:** `src/core/customize.ts`, `src/core/externalDiscovery.ts`, `src/core/mcpClient.ts`, `src/core/tools/registry.ts`, `src/core/agent.ts`, `src/ui/screens/CustomizeScreen.tsx`, `src/ui/preview.ts`, `src/App.tsx`.
4. **Verification:** `npm run typecheck`, `npm run build`, `npx tsx --test tests/*.test.ts`, `npm link`, `ortho --help`, and 80-col preview verification.
