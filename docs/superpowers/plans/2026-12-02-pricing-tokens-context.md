# Realistic Token Counter, Context % & Live Pricing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement accurate 5-bucket token accounting, active context `%` metering, live multi-source model pricing (`models.dev` + OpenRouter 24h cache + endpoint metadata + baseline + overrides), and `/cost` & `/usage` interactive views.

**Architecture:** `src/core/pricing.ts` resolves model rates and context windows through a strict waterfall backed by a 24h JSON cache and baseline table. `src/core/usage.ts` and `src/core/llm.ts` normalize provider-specific token payloads without double-counting inclusive caches, while `src/ui/screens/CostScreen.tsx` and `UsageScreen.tsx` expose breakdowns and live overrides.

**Tech Stack:** TypeScript (NodeNext ESM), React 18, Ink 5, Node 22 built-in `fetch`, `node:fs`.

## Global Constraints
- Zero new runtime dependencies; use Node 22 built-ins only.
- Transparent backgrounds with Architectural Slate + Ice Cyan palette (`THEME` tokens).
- Every screen and `--preview` must fit cleanly within 80 columns without line wrapping.
- Unrecognized custom aliases (e.g. `gpt-6-luna`) must resolve to `source: 'unknown'` (`cost: n/a`), never fabricated prices.

## Review Focus
- Anthropic additive `input_tokens` vs. OpenAI/DeepSeek/Gemini inclusive `prompt_tokens` must never double-count cached tokens.
- Strict OpenAI-compatible proxies rejecting `stream_options` (HTTP 400/422) must retry cleanly without `stream_options`.
- Unknown custom model aliases like `gpt-6-luna` must not match `gpt-4` or `gpt-5` via loose substring matching.
- `ctx %` must reflect `lastTurnActiveContextTokens / contextWindow`, not cumulative multi-turn token sums.
- Older saved `config.json` and `sessions/*.json` files missing new fields must load without crashing.

---

### Task 1: Model Metadata, Overrides & Live Pricing Engine
**Files:**
- Modify: `src/core/config.ts`, `src/core/models.ts`, `src/ui/screens/ConfigureScreen.tsx`
- Create: `src/core/pricing.ts`

- [ ] **Step 1:** Extend `src/core/config.ts` with `ModelPricingOverride`, `ConfiguredProvider.modelMetadata`, `OrthogonalisConfig.modelOverrides`, `setModelOverride`, and `removeModelOverride`.
- [ ] **Step 2:** Extend `RemoteModel` in `src/core/models.ts` to capture `contextWindow` and `pricing` from Gemini `inputTokenLimit`, OpenRouter `pricing`/`context_length`, and OpenAI-compatible `/models` responses, and persist selected metadata in `ConfigureScreen.tsx`.
- [ ] **Step 3:** Create `src/core/pricing.ts` with `BASELINE_PRICING`, `normalizeModelId`, 24h `pricing-cache.json` load/save, `parseModelsDevPayload`, `parseOpenRouterModelsPayload`, `refreshPricingCatalog`, and `resolveModelPricing`.

### Task 2: 5-Bucket Usage Accounting, Active Context `%` & Provider-Accurate LLM Parsing
**Files:**
- Create: `src/core/usage.ts`
- Modify: `src/core/llm.ts`, `src/core/sessions.ts`

- [ ] **Step 1:** Create `src/core/usage.ts` with `TurnTokenUsage`, `ContextBreakdown`, `SessionUsageState`, `createEmptySessionUsage`, `estimateTextTokens`, `calculateTurnCostUsd`, `recordTurnUsage`, `computeContextPercent`, `formatCostDisplay`, and `formatTokenCount`.
- [ ] **Step 2:** Update `src/core/llm.ts` to send `stream_options: { include_usage: true }` (with automatic 400/422 retry without it) and normalize 5-bucket usage for OpenAI/DeepSeek/OpenRouter/xAI/Custom, Anthropic, and Google Gemini.
- [ ] **Step 3:** Add `usage: SessionUsageState` to `ChatSessionRecord` in `src/core/sessions.ts` with safe backfill on load.

### Task 3: `/cost` & `/usage` Commands, StatusBar & Interactive Screens
**Files:**
- Modify: `src/core/commands.ts`, `src/ui/components/StatusBar.tsx`
- Create: `src/ui/screens/UsageScreen.tsx`, `src/ui/screens/CostScreen.tsx`

- [ ] **Step 1:** Register `/cost` and `/usage` (with aliases `price`, `pricing`, `spend`, `context`, `ctx`, `tokens`) in `src/core/commands.ts`.
- [ ] **Step 2:** Update `StatusBar.tsx` to render `formatCostDisplay(costUsd, hasUnknownCost)` and color `ctx %` dynamically (`#94A3B8` / `#FBBF24` / `#F87171`).
- [ ] **Step 3:** Implement `UsageScreen.tsx` and `CostScreen.tsx` (including inline `p` override form, `x` clear override, and `r` live catalog refresh).

### Task 4: App, Preview & Entrypoint Wiring
**Files:**
- Modify: `src/App.tsx`, `src/ui/screens/ReceptionScreen.tsx`, `src/ui/screens/SessionScreen.tsx`, `src/ui/preview.ts`, `src/index.tsx`

- [ ] **Step 1:** Wire non-blocking `refreshPricingCatalog()` on mount, real `computeContextPercent`, `ContextBreakdown` computation, `recordTurnUsage` persistence, and `/cost` + `/usage` routing in `src/App.tsx`.
- [ ] **Step 2:** Add `--preview usage` and `--preview cost` in `src/ui/preview.ts` and `src/index.tsx`.

### Task 5: Build, Preview & Automated Verification
- [ ] **Step 1:** Run `npm run typecheck` and `npm run build` (must exit `0`).
- [ ] **Step 2:** Inspect `node dist/index.js --preview usage --cols 80`, `--preview cost --cols 80`, and `--preview session --cols 80`.
- [ ] **Step 3:** Run automated Node verification script against `dist/` covering Anthropic vs. OpenAI/DeepSeek cache billing, `stream_options` fallback on 400, unknown `gpt-6-luna` → `n/a` + override, >200k tiered pricing, active context `%` math, `refreshPricingCatalog` with mock `models.dev` + OpenRouter HTTP servers, and `/cost` + `/usage` command registration.
