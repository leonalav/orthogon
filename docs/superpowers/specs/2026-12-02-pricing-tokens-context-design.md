# Realistic Token Counter, Context % & Live Model Pricing Design

**Date:** 2026-12-02  
**Status:** Approved (Approach A — Hybrid Live Catalog + Exact API Usage)

## Intent & Goals
Display realistic, provider-accurate token counts, active context-window utilization (`ctx %`), and USD spend (`cost: $...`) across built-in providers and custom OpenAI-compatible proxies (including Claude, DeepSeek, GPT, and Gemini models), along with interactive `/cost` and `/usage` screens.

### Goals
- Accurate 5-bucket token accounting (`input`, `cacheRead`, `cacheWrite`, `output`, `reasoning`) that respects provider billing semantics (Anthropic additive cache vs. OpenAI/DeepSeek/Gemini inclusive `prompt_tokens`).
- Active context `%` computed strictly from the **latest turn's context window footprint** divided by the model's context limit, rather than cumulative session token sums.
- Live self-updating pricing and context limits fetched from `models.dev/api.json` and OpenRouter's public `/api/v1/models` catalog (24h TTL cache) plus endpoint `/models` metadata and a bundled offline baseline.
- Honest handling of unrecognized proxy aliases (e.g. `gpt-6-luna`): resolve to `unknown` (`cost: n/a`) instead of fabricating fake rates, with an interactive override editor inside `/cost`.

### Non-Goals
- No heavy WASM/BPE tokenizer dependencies (`tiktoken` / `js-tiktoken`).
- No invented dollar estimates for unrecognized model aliases.

## Approaches Considered
1. **Approach A — Hybrid Live Catalog (`models.dev` + OpenRouter 24h Cache) + Exact API Usage (Selected):** Zero external deps, background non-blocking refresh, bundled baseline fallback, endpoint metadata capture, manual per-model override, and content-aware fallback estimator only when API omits usage.
2. **Approach B — Local BPE Tokenizer + Static Table:** Large vocab payload, exact only for GPT BPE, static prices go stale.
3. **Approach C — LiteLLM GitHub Raw JSON Only:** Single ~1.5 MB payload, more fragile on throttled networks, noisier key normalization.

## Architecture
### 1. Pricing Resolution Waterfall (`src/core/pricing.ts`)
For a given `(config, provider, modelId, modelKey)`:
1. **API-reported `usage.cost`** (at billing time, when provider like OpenRouter returns exact USD spend).
2. **User manual override** (`config.modelOverrides[modelKey]` → `[modelId]` → normalized ID).
3. **Endpoint `/models` metadata** (`provider.modelMetadata[modelId]` captured during `/configure`).
4. **Live cached `models.dev` catalog** (`~/.orthogonalis/pricing-cache.json`).
5. **Live cached OpenRouter catalog** (`~/.orthogonalis/pricing-cache.json`).
6. **Bundled baseline snapshot** (Claude 3.5–4.6, GPT-4o/4.1/5/o3/o4, Gemini 2.0/2.5, DeepSeek V3/R1, Grok 3/4, Qwen 2.5 Coder, Llama 3.3).
7. **Unknown fallback**: `{ contextWindow: 128_000, pricing: null, source: 'unknown' }` → UI renders `cost: n/a` while still tracking exact token counts and `ctx %`.

Unknown proxy aliases such as `gpt-6-luna` must **not** fuzzy-match unrelated families like `gpt-4` or `gpt-5`.

### 2. Provider-Accurate 5-Bucket Token Accounting & `ctx %` (`src/core/usage.ts`, `src/core/llm.ts`)
- OpenAI-compatible SSE requests include `stream_options: { include_usage: true }` and automatically retry once without `stream_options` if a strict proxy responds with HTTP 400 or 422.
- **Bucket normalization:**
  - *OpenAI / DeepSeek / OpenRouter / xAI / Custom:* `cacheRead = cached_tokens ?? prompt_cache_hit_tokens ?? 0`, `inputTokens = max(0, prompt_tokens - cacheRead)`, `reasoningTokens = completion_tokens_details.reasoning_tokens ?? 0`, `outputTokens = max(0, completion_tokens - reasoningTokens)`.
  - *Anthropic:* `inputTokens = input_tokens` (additive — cache tokens are separate), `cacheRead = cache_read_input_tokens ?? 0`, `cacheWrite = cache_creation_input_tokens ?? 0`, `outputTokens = output_tokens`.
  - *Google Gemini:* `cacheRead = cachedContentTokenCount ?? 0`, `inputTokens = max(0, promptTokenCount - cacheRead)`, `reasoningTokens = thoughtsTokenCount ?? 0`, `outputTokens = candidatesTokenCount ?? 0`.
- **Tiered >200k pricing:** Applied automatically when `inputTokens + cacheReadTokens + cacheWriteTokens > longContextThreshold` (e.g., Claude Sonnet & Gemini 2.5 Pro).
- **Active context `%`:** `min(100, round((lastTurnActiveContextTokens / contextWindow) * 100))`, where `lastTurnActiveContextTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens`.

### 3. `/usage` & `/cost` Interactive Screens
- `/usage` (`src/ui/screens/UsageScreen.tsx`): Context window progress bar (`<70%` Ice Cyan, `70–89%` Amber, `>=90%` Coral), active context breakdown (`System & mode`, `Mentioned @files`, `Conversation`, `Last output`), and cumulative 5-bucket session totals + cache hit rate.
- `/cost` (`src/ui/screens/CostScreen.tsx`): Session spend, active pricing source & cache freshness, active model rates, per-model breakdown table with provider emblems, `r` to refresh live pricing catalogs, `p` for inline `Input $/M`, `Output $/M`, `Cache Read $/M`, `Context Window` override editor, and `x` to clear override.
