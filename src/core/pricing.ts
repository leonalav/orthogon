import fs from 'node:fs';
import path from 'node:path';
import type { ConfiguredProvider, OrthogonalisConfig } from './config.js';
import { getOrthogonHome } from './customize.js';

export interface ModelPriceTier {
  inputPerMtok: number;
  outputPerMtok: number;
  cacheReadPerMtok: number;
  cacheWritePerMtok: number;
  longContextThreshold?: number;
  longContextInputPerMtok?: number;
  longContextOutputPerMtok?: number;
}

export type PricingSource =
  | 'api-cost'
  | 'override'
  | 'endpoint'
  | 'models.dev'
  | 'openrouter'
  | 'baseline'
  | 'unknown';

export interface ResolvedModelPricing {
  contextWindow: number;
  pricing: ModelPriceTier | null;
  source: PricingSource;
  matchedModelId?: string;
  cacheUpdatedAt?: string;
}

export interface CatalogModelEntry {
  contextWindow: number;
  pricing: ModelPriceTier;
}

export interface PricingCacheFile {
  version: 1;
  updatedAt: string;
  modelsDev: Record<string, CatalogModelEntry>;
  openRouter: Record<string, CatalogModelEntry>;
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CONTEXT_WINDOW = 128_000;
const MODELS_DEV_URL = 'https://models.dev/api.json';
const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';

export const BASELINE_PRICING: Record<string, CatalogModelEntry> = {
  // Anthropic Claude (USD per 1M tokens)
  'claude-opus-4-6': {
    contextWindow: 200_000,
    pricing: {
      inputPerMtok: 5,
      outputPerMtok: 25,
      cacheReadPerMtok: 0.5,
      cacheWritePerMtok: 6.25,
    },
  },
  'claude-opus-4-5': {
    contextWindow: 200_000,
    pricing: {
      inputPerMtok: 5,
      outputPerMtok: 25,
      cacheReadPerMtok: 0.5,
      cacheWritePerMtok: 6.25,
    },
  },
  'claude-opus-4-1': {
    contextWindow: 200_000,
    pricing: {
      inputPerMtok: 15,
      outputPerMtok: 75,
      cacheReadPerMtok: 1.5,
      cacheWritePerMtok: 18.75,
    },
  },
  'claude-opus-4': {
    contextWindow: 200_000,
    pricing: {
      inputPerMtok: 15,
      outputPerMtok: 75,
      cacheReadPerMtok: 1.5,
      cacheWritePerMtok: 18.75,
    },
  },
  'claude-sonnet-4-6': {
    contextWindow: 200_000,
    pricing: {
      inputPerMtok: 3,
      outputPerMtok: 15,
      cacheReadPerMtok: 0.3,
      cacheWritePerMtok: 3.75,
      longContextThreshold: 200_000,
      longContextInputPerMtok: 6,
      longContextOutputPerMtok: 22.5,
    },
  },
  'claude-sonnet-4-5': {
    contextWindow: 200_000,
    pricing: {
      inputPerMtok: 3,
      outputPerMtok: 15,
      cacheReadPerMtok: 0.3,
      cacheWritePerMtok: 3.75,
      longContextThreshold: 200_000,
      longContextInputPerMtok: 6,
      longContextOutputPerMtok: 22.5,
    },
  },
  'claude-sonnet-4': {
    contextWindow: 200_000,
    pricing: {
      inputPerMtok: 3,
      outputPerMtok: 15,
      cacheReadPerMtok: 0.3,
      cacheWritePerMtok: 3.75,
      longContextThreshold: 200_000,
      longContextInputPerMtok: 6,
      longContextOutputPerMtok: 22.5,
    },
  },
  'claude-3-7-sonnet': {
    contextWindow: 200_000,
    pricing: {
      inputPerMtok: 3,
      outputPerMtok: 15,
      cacheReadPerMtok: 0.3,
      cacheWritePerMtok: 3.75,
    },
  },
  'claude-3-5-sonnet': {
    contextWindow: 200_000,
    pricing: {
      inputPerMtok: 3,
      outputPerMtok: 15,
      cacheReadPerMtok: 0.3,
      cacheWritePerMtok: 3.75,
    },
  },
  'claude-haiku-4-5': {
    contextWindow: 200_000,
    pricing: {
      inputPerMtok: 1,
      outputPerMtok: 5,
      cacheReadPerMtok: 0.1,
      cacheWritePerMtok: 1.25,
    },
  },
  'claude-3-5-haiku': {
    contextWindow: 200_000,
    pricing: {
      inputPerMtok: 0.8,
      outputPerMtok: 4,
      cacheReadPerMtok: 0.08,
      cacheWritePerMtok: 1,
    },
  },

  // OpenAI GPT & Reasoning models
  'gpt-5': {
    contextWindow: 400_000,
    pricing: {
      inputPerMtok: 1.25,
      outputPerMtok: 10,
      cacheReadPerMtok: 0.125,
      cacheWritePerMtok: 1.25,
    },
  },
  'gpt-5-mini': {
    contextWindow: 400_000,
    pricing: {
      inputPerMtok: 0.25,
      outputPerMtok: 2,
      cacheReadPerMtok: 0.025,
      cacheWritePerMtok: 0.25,
    },
  },
  'gpt-4.1': {
    contextWindow: 1_047_576,
    pricing: {
      inputPerMtok: 2,
      outputPerMtok: 8,
      cacheReadPerMtok: 0.5,
      cacheWritePerMtok: 2,
    },
  },
  'gpt-4.1-mini': {
    contextWindow: 1_047_576,
    pricing: {
      inputPerMtok: 0.4,
      outputPerMtok: 1.6,
      cacheReadPerMtok: 0.1,
      cacheWritePerMtok: 0.4,
    },
  },
  'gpt-4o': {
    contextWindow: 128_000,
    pricing: {
      inputPerMtok: 2.5,
      outputPerMtok: 10,
      cacheReadPerMtok: 1.25,
      cacheWritePerMtok: 2.5,
    },
  },
  'gpt-4o-mini': {
    contextWindow: 128_000,
    pricing: {
      inputPerMtok: 0.15,
      outputPerMtok: 0.6,
      cacheReadPerMtok: 0.075,
      cacheWritePerMtok: 0.15,
    },
  },
  o3: {
    contextWindow: 200_000,
    pricing: {
      inputPerMtok: 2,
      outputPerMtok: 8,
      cacheReadPerMtok: 0.5,
      cacheWritePerMtok: 2,
    },
  },
  'o3-mini': {
    contextWindow: 200_000,
    pricing: {
      inputPerMtok: 1.1,
      outputPerMtok: 4.4,
      cacheReadPerMtok: 0.55,
      cacheWritePerMtok: 1.1,
    },
  },
  'o4-mini': {
    contextWindow: 200_000,
    pricing: {
      inputPerMtok: 1.1,
      outputPerMtok: 4.4,
      cacheReadPerMtok: 0.275,
      cacheWritePerMtok: 1.1,
    },
  },

  // Google Gemini
  'gemini-2.5-pro': {
    contextWindow: 1_048_576,
    pricing: {
      inputPerMtok: 1.25,
      outputPerMtok: 10,
      cacheReadPerMtok: 0.31,
      cacheWritePerMtok: 1.25,
      longContextThreshold: 200_000,
      longContextInputPerMtok: 2.5,
      longContextOutputPerMtok: 15,
    },
  },
  'gemini-2.5-flash': {
    contextWindow: 1_048_576,
    pricing: {
      inputPerMtok: 0.3,
      outputPerMtok: 2.5,
      cacheReadPerMtok: 0.075,
      cacheWritePerMtok: 0.3,
    },
  },
  'gemini-2.5-flash-lite': {
    contextWindow: 1_048_576,
    pricing: {
      inputPerMtok: 0.1,
      outputPerMtok: 0.4,
      cacheReadPerMtok: 0.025,
      cacheWritePerMtok: 0.1,
    },
  },
  'gemini-2.0-flash': {
    contextWindow: 1_048_576,
    pricing: {
      inputPerMtok: 0.1,
      outputPerMtok: 0.4,
      cacheReadPerMtok: 0.025,
      cacheWritePerMtok: 0.1,
    },
  },

  // DeepSeek
  'deepseek-chat': {
    contextWindow: 128_000,
    pricing: {
      inputPerMtok: 0.28,
      outputPerMtok: 0.42,
      cacheReadPerMtok: 0.028,
      cacheWritePerMtok: 0.28,
    },
  },
  'deepseek-v3': {
    contextWindow: 128_000,
    pricing: {
      inputPerMtok: 0.28,
      outputPerMtok: 0.42,
      cacheReadPerMtok: 0.028,
      cacheWritePerMtok: 0.28,
    },
  },
  'deepseek-reasoner': {
    contextWindow: 128_000,
    pricing: {
      inputPerMtok: 0.28,
      outputPerMtok: 0.42,
      cacheReadPerMtok: 0.028,
      cacheWritePerMtok: 0.28,
    },
  },
  'deepseek-r1': {
    contextWindow: 128_000,
    pricing: {
      inputPerMtok: 0.55,
      outputPerMtok: 2.19,
      cacheReadPerMtok: 0.14,
      cacheWritePerMtok: 0.55,
    },
  },

  // xAI Grok
  'grok-4': {
    contextWindow: 256_000,
    pricing: {
      inputPerMtok: 3,
      outputPerMtok: 15,
      cacheReadPerMtok: 0.75,
      cacheWritePerMtok: 3,
    },
  },
  'grok-3': {
    contextWindow: 131_072,
    pricing: {
      inputPerMtok: 3,
      outputPerMtok: 15,
      cacheReadPerMtok: 0.75,
      cacheWritePerMtok: 3,
    },
  },
  'grok-3-mini': {
    contextWindow: 131_072,
    pricing: {
      inputPerMtok: 0.3,
      outputPerMtok: 0.5,
      cacheReadPerMtok: 0.075,
      cacheWritePerMtok: 0.3,
    },
  },

  // Popular Open-Weight Coding Models
  'qwen-2.5-coder-32b': {
    contextWindow: 128_000,
    pricing: {
      inputPerMtok: 0.18,
      outputPerMtok: 0.18,
      cacheReadPerMtok: 0.18,
      cacheWritePerMtok: 0.18,
    },
  },
  'llama-3.3-70b': {
    contextWindow: 128_000,
    pricing: {
      inputPerMtok: 0.59,
      outputPerMtok: 0.79,
      cacheReadPerMtok: 0.59,
      cacheWritePerMtok: 0.59,
    },
  },
};

export function getPricingCachePath(): string {
  return path.join(getOrthogonHome(), 'pricing-cache.json');
}

/**
 * Normalize vendor prefixes, variant tags (`:free`, `:thinking`), and trailing date stamps
 * so custom-routed model IDs resolve cleanly against catalogs.
 */
export function normalizeModelId(raw: string): string {
  let id = raw.trim().toLowerCase();
  if (!id) return '';

  // Strip routing prefixes such as openrouter/anthropic/..., models/...
  const parts = id.split('/');
  if (parts.length > 1) {
    id = parts[parts.length - 1];
  }

  // Strip :free, :nitro, :beta, :thinking tags
  const colonIdx = id.indexOf(':');
  if (colonIdx > 0) {
    id = id.slice(0, colonIdx);
  }

  // Strip trailing YYYYMMDD or YYYY-MM-DD release stamps
  id = id.replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$/, '');
  id = id.replace(/-latest$/, '');
  return id;
}

function createEmptyCache(): PricingCacheFile {
  return {
    version: 1,
    updatedAt: '',
    modelsDev: {},
    openRouter: {},
  };
}

export function loadPricingCache(): PricingCacheFile {
  const filePath = getPricingCachePath();
  try {
    if (!fs.existsSync(filePath)) return createEmptyCache();
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<PricingCacheFile>;
    return {
      version: 1,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
      modelsDev: raw.modelsDev && typeof raw.modelsDev === 'object' ? raw.modelsDev : {},
      openRouter: raw.openRouter && typeof raw.openRouter === 'object' ? raw.openRouter : {},
    };
  } catch {
    return createEmptyCache();
  }
}

export function savePricingCache(cache: PricingCacheFile): PricingCacheFile {
  const filePath = getPricingCachePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(cache), 'utf8');
  return cache;
}

function asFiniteNumber(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return val;
  if (typeof val === 'string' && val.trim()) {
    const n = Number.parseFloat(val.trim());
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return undefined;
}

/** Parse models.dev v1 or v2 JSON into a flat normalized map of model pricing & context. */
export function parseModelsDevPayload(raw: unknown): Record<string, CatalogModelEntry> {
  const map: Record<string, CatalogModelEntry> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return map;

  for (const providerVal of Object.values(raw as Record<string, unknown>)) {
    if (!providerVal || typeof providerVal !== 'object') continue;
    const modelsObj = (providerVal as { models?: unknown }).models;
    if (!modelsObj || typeof modelsObj !== 'object' || Array.isArray(modelsObj)) continue;

    for (const [modelKey, modelVal] of Object.entries(modelsObj as Record<string, unknown>)) {
      if (!modelVal || typeof modelVal !== 'object') continue;
      const m = modelVal as {
        id?: unknown;
        limit?: { context?: unknown; input?: unknown };
        cost?: {
          input?: unknown;
          output?: unknown;
          cache_read?: unknown;
          cache_write?: unknown;
          tiers?: Array<{
            tier?: { size?: unknown };
            input?: unknown;
            output?: unknown;
          }>;
          text?: {
            input?: {
              price?: unknown;
              cache?: { read?: unknown; write?: unknown };
              overrides?: Array<{ when?: Record<string, unknown>; price?: unknown }>;
            };
            output?: {
              price?: unknown;
              overrides?: Array<{ when?: Record<string, unknown>; price?: unknown }>;
            };
          };
        };
      };

      const rawId = typeof m.id === 'string' && m.id.trim() ? m.id.trim() : modelKey.trim();
      if (!rawId) continue;

      const ctx = asFiniteNumber(m.limit?.context) ?? asFiniteNumber(m.limit?.input) ?? DEFAULT_CONTEXT_WINDOW;
      let inputPerMtok = asFiniteNumber(m.cost?.input);
      let outputPerMtok = asFiniteNumber(m.cost?.output);
      let cacheReadPerMtok = asFiniteNumber(m.cost?.cache_read);
      let cacheWritePerMtok = asFiniteNumber(m.cost?.cache_write);

      // v2 cost.text schema support
      if (inputPerMtok === undefined && m.cost?.text?.input) {
        inputPerMtok = asFiniteNumber(m.cost.text.input.price);
        cacheReadPerMtok = cacheReadPerMtok ?? asFiniteNumber(m.cost.text.input.cache?.read);
        if (typeof m.cost.text.input.cache?.write === 'number') {
          cacheWritePerMtok = m.cost.text.input.cache.write;
        }
      }
      if (outputPerMtok === undefined && m.cost?.text?.output) {
        outputPerMtok = asFiniteNumber(m.cost.text.output.price);
      }

      if (inputPerMtok === undefined || outputPerMtok === undefined) continue;

      const tier = m.cost?.tiers?.[0];
      const tierSize = asFiniteNumber(tier?.tier?.size);
      const tierIn = asFiniteNumber(tier?.input);
      const tierOut = asFiniteNumber(tier?.output);

      const entry: CatalogModelEntry = {
        contextWindow: ctx,
        pricing: {
          inputPerMtok,
          outputPerMtok,
          cacheReadPerMtok: cacheReadPerMtok ?? inputPerMtok,
          cacheWritePerMtok: cacheWritePerMtok ?? inputPerMtok,
          ...(tierSize && tierIn !== undefined && tierOut !== undefined
            ? {
                longContextThreshold: tierSize,
                longContextInputPerMtok: tierIn,
                longContextOutputPerMtok: tierOut,
              }
            : {}),
        },
      };

      const rawLower = rawId.toLowerCase();
      const norm = normalizeModelId(rawId);
      if (!map[rawLower]) map[rawLower] = entry;
      if (norm && !map[norm]) map[norm] = entry;
    }
  }

  return map;
}

/** Parse OpenRouter's public `/api/v1/models` response into USD/Mtok pricing & context. */
export function parseOpenRouterModelsPayload(raw: unknown): Record<string, CatalogModelEntry> {
  const map: Record<string, CatalogModelEntry> = {};
  if (!raw || typeof raw !== 'object') return map;
  const data = (raw as { data?: unknown }).data;
  if (!Array.isArray(data)) return map;

  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as {
      id?: unknown;
      context_length?: unknown;
      top_provider?: { context_length?: unknown };
      pricing?: {
        prompt?: unknown;
        completion?: unknown;
        input_cache_read?: unknown;
        input_cache_write?: unknown;
      };
    };
    const rawId = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!rawId) continue;

    const promptPerTok = asFiniteNumber(rec.pricing?.prompt);
    const completionPerTok = asFiniteNumber(rec.pricing?.completion);
    if (promptPerTok === undefined || completionPerTok === undefined) continue;

    const inputPerMtok = promptPerTok * 1_000_000;
    const outputPerMtok = completionPerTok * 1_000_000;
    const cacheReadTok = asFiniteNumber(rec.pricing?.input_cache_read);
    const cacheWriteTok = asFiniteNumber(rec.pricing?.input_cache_write);
    const ctx =
      asFiniteNumber(rec.top_provider?.context_length) ??
      asFiniteNumber(rec.context_length) ??
      DEFAULT_CONTEXT_WINDOW;

    const entry: CatalogModelEntry = {
      contextWindow: ctx,
      pricing: {
        inputPerMtok,
        outputPerMtok,
        cacheReadPerMtok: cacheReadTok !== undefined ? cacheReadTok * 1_000_000 : inputPerMtok,
        cacheWritePerMtok: cacheWriteTok !== undefined ? cacheWriteTok * 1_000_000 : inputPerMtok,
      },
    };

    const rawLower = rawId.toLowerCase();
    const norm = normalizeModelId(rawId);
    if (!map[rawLower]) map[rawLower] = entry;
    if (norm && !map[norm]) map[norm] = entry;
  }

  return map;
}

export interface RefreshPricingOptions {
  force?: boolean;
  modelsDevUrl?: string;
  openRouterUrl?: string;
  timeoutMs?: number;
}

/**
 * Refresh the 24h cached pricing catalogs from models.dev and OpenRouter.
 * Never throws on network errors; preserves existing cache when offline.
 */
export async function refreshPricingCatalog(
  options: RefreshPricingOptions = {},
): Promise<{ cache: PricingCacheFile; updated: boolean; error?: string }> {
  const existing = loadPricingCache();
  if (process.env.ORTHOGON_PRICING_OFFLINE === '1') {
    return { cache: existing, updated: false };
  }

  if (!options.force && existing.updatedAt) {
    const age = Date.now() - Date.parse(existing.updatedAt);
    if (Number.isFinite(age) && age >= 0 && age < CACHE_TTL_MS) {
      return { cache: existing, updated: false };
    }
  }

  const timeoutMs = options.timeoutMs ?? 8000;
  const modelsDevUrl = options.modelsDevUrl ?? MODELS_DEV_URL;
  const openRouterUrl = options.openRouterUrl ?? OPENROUTER_MODELS_URL;

  let nextModelsDev = existing.modelsDev;
  let nextOpenRouter = existing.openRouter;
  let anyUpdated = false;
  const errors: string[] = [];

  const fetchJson = async (url: string): Promise<unknown> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  };

  const [devRes, orRes] = await Promise.allSettled([
    fetchJson(modelsDevUrl),
    fetchJson(openRouterUrl),
  ]);

  if (devRes.status === 'fulfilled') {
    const parsed = parseModelsDevPayload(devRes.value);
    if (Object.keys(parsed).length > 0) {
      nextModelsDev = parsed;
      anyUpdated = true;
    }
  } else {
    errors.push(`models.dev: ${devRes.reason instanceof Error ? devRes.reason.message : String(devRes.reason)}`);
  }

  if (orRes.status === 'fulfilled') {
    const parsed = parseOpenRouterModelsPayload(orRes.value);
    if (Object.keys(parsed).length > 0) {
      nextOpenRouter = parsed;
      anyUpdated = true;
    }
  } else {
    errors.push(`openrouter: ${orRes.reason instanceof Error ? orRes.reason.message : String(orRes.reason)}`);
  }

  if (anyUpdated) {
    const saved = savePricingCache({
      version: 1,
      updatedAt: new Date().toISOString(),
      modelsDev: nextModelsDev,
      openRouter: nextOpenRouter,
    });
    return { cache: saved, updated: true };
  }

  return {
    cache: existing,
    updated: false,
    error: errors.join(' | ') || undefined,
  };
}

function lookupInCatalog(
  catalog: Record<string, CatalogModelEntry>,
  rawModelId: string,
): { key: string; entry: CatalogModelEntry } | null {
  const lower = rawModelId.trim().toLowerCase();
  const norm = normalizeModelId(rawModelId);

  if (catalog[lower]) return { key: lower, entry: catalog[lower] };
  if (norm && catalog[norm]) return { key: norm, entry: catalog[norm] };

  // Known-family prefix match ONLY on delimiter boundary (never matches gpt-6-luna to gpt-5!)
  if (norm) {
    let bestKey = '';
    for (const k of Object.keys(catalog)) {
      if (
        (norm.startsWith(`${k}-`) || norm.startsWith(`${k}.`)) &&
        k.length > bestKey.length
      ) {
        bestKey = k;
      }
    }
    if (bestKey) {
      return { key: bestKey, entry: catalog[bestKey] };
    }
  }

  return null;
}

/**
 * Resolve pricing and context window for a model through the strict waterfall:
 * override -> endpoint metadata -> models.dev -> openrouter -> baseline -> unknown (`n/a`).
 */
export function resolveModelPricing(params: {
  config: OrthogonalisConfig;
  provider?: ConfiguredProvider | null;
  modelId?: string | null;
  modelKey?: string | null;
  cache?: PricingCacheFile;
}): ResolvedModelPricing {
  const { config, provider, modelId, modelKey } = params;
  const cache = params.cache ?? loadPricingCache();
  const cleanId = (modelId ?? '').trim();
  const normId = cleanId ? normalizeModelId(cleanId) : '';

  if (!cleanId) {
    return {
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      pricing: null,
      source: 'unknown',
      cacheUpdatedAt: cache.updatedAt || undefined,
    };
  }

  // 1. User manual override
  const overrideCandidates = [modelKey, cleanId, cleanId.toLowerCase(), normId].filter(
    (k): k is string => Boolean(k && k.trim()),
  );
  for (const ovKey of overrideCandidates) {
    const ov = config.modelOverrides?.[ovKey];
    if (ov) {
      return {
        contextWindow: ov.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
        pricing: {
          inputPerMtok: ov.inputPerMtok,
          outputPerMtok: ov.outputPerMtok,
          cacheReadPerMtok: ov.cacheReadPerMtok ?? ov.inputPerMtok,
          cacheWritePerMtok: ov.cacheWritePerMtok ?? ov.inputPerMtok,
        },
        source: 'override',
        matchedModelId: ovKey,
        cacheUpdatedAt: cache.updatedAt || undefined,
      };
    }
  }

  // 2. Endpoint `/models` metadata captured during /configure
  const epMeta = provider?.modelMetadata?.[cleanId];
  if (
    epMeta &&
    typeof epMeta.inputPerMtok === 'number' &&
    typeof epMeta.outputPerMtok === 'number'
  ) {
    return {
      contextWindow: epMeta.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      pricing: {
        inputPerMtok: epMeta.inputPerMtok,
        outputPerMtok: epMeta.outputPerMtok,
        cacheReadPerMtok: epMeta.cacheReadPerMtok ?? epMeta.inputPerMtok,
        cacheWritePerMtok: epMeta.cacheWritePerMtok ?? epMeta.inputPerMtok,
      },
      source: 'endpoint',
      matchedModelId: cleanId,
      cacheUpdatedAt: cache.updatedAt || undefined,
    };
  }

  // 3. Cached models.dev
  const devHit = lookupInCatalog(cache.modelsDev, cleanId);
  if (devHit) {
    return {
      contextWindow: epMeta?.contextWindow ?? devHit.entry.contextWindow,
      pricing: devHit.entry.pricing,
      source: 'models.dev',
      matchedModelId: devHit.key,
      cacheUpdatedAt: cache.updatedAt || undefined,
    };
  }

  // 4. Cached OpenRouter
  const orHit = lookupInCatalog(cache.openRouter, cleanId);
  if (orHit) {
    return {
      contextWindow: epMeta?.contextWindow ?? orHit.entry.contextWindow,
      pricing: orHit.entry.pricing,
      source: 'openrouter',
      matchedModelId: orHit.key,
      cacheUpdatedAt: cache.updatedAt || undefined,
    };
  }

  // 5. Bundled baseline snapshot
  const baseHit = lookupInCatalog(BASELINE_PRICING, cleanId);
  if (baseHit) {
    return {
      contextWindow: epMeta?.contextWindow ?? baseHit.entry.contextWindow,
      pricing: baseHit.entry.pricing,
      source: 'baseline',
      matchedModelId: baseHit.key,
      cacheUpdatedAt: cache.updatedAt || undefined,
    };
  }

  // 6. Unknown custom alias (e.g., gpt-6-luna) -> cost: n/a
  return {
    contextWindow: epMeta?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    pricing: null,
    source: 'unknown',
    cacheUpdatedAt: cache.updatedAt || undefined,
  };
}
