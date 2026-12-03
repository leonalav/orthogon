import type { ProviderKind } from './providers.js';

export interface RemoteModelPricing {
  inputPerMtok: number;
  outputPerMtok: number;
  cacheReadPerMtok?: number;
  cacheWritePerMtok?: number;
}

export interface RemoteModel {
  id: string;
  label?: string;
  contextWindow?: number;
  pricing?: RemoteModelPricing;
}

export interface FetchModelsParams {
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
}

/**
 * Normalize a user-supplied OpenAI-compatible base URL into a clean root URL
 * suitable for appending `/models`.
 */
export function normalizeOpenAIBaseUrl(rawUrl: string): string {
  let cleaned = rawUrl.trim();
  if (!cleaned) return '';

  if (!/^https?:\/\//i.test(cleaned)) {
    const isLocal = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::|\/|$)/i.test(cleaned);
    cleaned = `${isLocal ? 'http' : 'https'}://${cleaned}`;
  }

  cleaned = cleaned.replace(/\/+$/, '');
  cleaned = cleaned.replace(/\/chat\/completions$/i, '');
  cleaned = cleaned.replace(/\/models$/i, '');
  cleaned = cleaned.replace(/\/+$/, '');
  return cleaned;
}

async function readErrorSummary(res: Response): Promise<string> {
  try {
    const text = (await res.text()).trim();
    if (!text) return `HTTP ${res.status} ${res.statusText}`;
    try {
      const json = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      if (typeof json.error === 'string') return `HTTP ${res.status}: ${json.error}`;
      if (json.error && typeof json.error === 'object' && json.error.message) {
        return `HTTP ${res.status}: ${json.error.message}`;
      }
      if (json.message) return `HTTP ${res.status}: ${json.message}`;
    } catch {
      // non-JSON response
    }
    return `HTTP ${res.status}: ${text.slice(0, 140)}`;
  } catch {
    return `HTTP ${res.status} ${res.statusText}`;
  }
}

function dedupeAndSort(models: RemoteModel[]): RemoteModel[] {
  const byId = new Map<string, RemoteModel>();
  for (const m of models) {
    const id = m.id.trim();
    if (!id) continue;
    if (!byId.has(id)) {
      byId.set(id, {
        id,
        label: m.label?.trim() || undefined,
        ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
        ...(m.pricing ? { pricing: m.pricing } : {}),
      });
    }
  }
  return Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id));
}

function parseTokenPricePerMtok(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return raw < 0.01 ? raw * 1_000_000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const n = Number.parseFloat(raw.trim());
    if (Number.isFinite(n) && n >= 0) {
      return n * 1_000_000;
    }
  }
  return undefined;
}

/**
 * Fetch available models from Google AI, Anthropic, or any OpenAI-compatible endpoint.
 */
export async function fetchProviderModels({
  kind,
  baseUrl,
  apiKey,
  timeoutMs = 15000,
}: FetchModelsParams): Promise<RemoteModel[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (kind === 'google') {
      const root = baseUrl.trim().replace(/\/+$/, '');
      const url = `${root}/models?key=${encodeURIComponent(apiKey.trim())}&pageSize=200`;
      const res = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(await readErrorSummary(res));
      }
      const data = (await res.json()) as {
        models?: Array<{
          name?: string;
          displayName?: string;
          inputTokenLimit?: number;
          supportedGenerationMethods?: string[];
        }>;
      };
      const rawList = Array.isArray(data.models) ? data.models : [];
      const models: RemoteModel[] = [];
      for (const item of rawList) {
        if (
          Array.isArray(item.supportedGenerationMethods) &&
          !item.supportedGenerationMethods.includes('generateContent')
        ) {
          continue;
        }
        const id = (item.name ?? '').replace(/^models\//, '');
        if (!id) continue;
        models.push({
          id,
          label: item.displayName,
          ...(typeof item.inputTokenLimit === 'number' && item.inputTokenLimit > 0
            ? { contextWindow: item.inputTokenLimit }
            : {}),
        });
      }
      return dedupeAndSort(models);
    }

    if (kind === 'anthropic') {
      const root = baseUrl.trim().replace(/\/+$/, '');
      const res = await fetch(`${root}/models?limit=100`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'x-api-key': apiKey.trim(),
          'anthropic-version': '2023-06-01',
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(await readErrorSummary(res));
      }
      const data = (await res.json()) as {
        data?: Array<{ id?: string; display_name?: string }>;
      };
      const rawList = Array.isArray(data.data) ? data.data : [];
      return dedupeAndSort(
        rawList
          .filter((item) => typeof item.id === 'string' && item.id.length > 0)
          .map((item) => ({
            id: item.id!,
            label: item.display_name,
          })),
      );
    }

    // OpenAI / OpenRouter / xAI / Custom OpenAI-compatible
    const root = normalizeOpenAIBaseUrl(baseUrl);
    if (!root) {
      throw new Error('Endpoint URL is required.');
    }
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (apiKey.trim()) {
      headers.Authorization = `Bearer ${apiKey.trim()}`;
    }

    const res = await fetch(`${root}/models`, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(await readErrorSummary(res));
    }

    const payload = (await res.json()) as unknown;
    let items: unknown[] = [];
    if (Array.isArray(payload)) {
      items = payload;
    } else if (payload && typeof payload === 'object') {
      const obj = payload as { data?: unknown; models?: unknown };
      if (Array.isArray(obj.data)) {
        items = obj.data;
      } else if (Array.isArray(obj.models)) {
        items = obj.models;
      }
    }

    const parsed: RemoteModel[] = [];
    for (const entry of items) {
      if (typeof entry === 'string') {
        parsed.push({ id: entry });
      } else if (entry && typeof entry === 'object') {
        const rec = entry as {
          id?: unknown;
          name?: unknown;
          display_name?: unknown;
          context_length?: unknown;
          max_input_tokens?: unknown;
          top_provider?: { context_length?: unknown };
          pricing?: {
            prompt?: unknown;
            completion?: unknown;
            input?: unknown;
            output?: unknown;
            input_cache_read?: unknown;
            input_cache_write?: unknown;
          };
        };
        const id =
          typeof rec.id === 'string'
            ? rec.id
            : typeof rec.name === 'string'
              ? rec.name
              : '';
        if (id) {
          const label =
            typeof rec.display_name === 'string'
              ? rec.display_name
              : typeof rec.name === 'string' && rec.name !== id
                ? rec.name
                : undefined;

          const ctxRaw =
            rec.top_provider?.context_length ?? rec.context_length ?? rec.max_input_tokens;
          const contextWindow =
            typeof ctxRaw === 'number' && Number.isFinite(ctxRaw) && ctxRaw > 0
              ? ctxRaw
              : undefined;

          let pricing: RemoteModelPricing | undefined;
          if (rec.pricing && typeof rec.pricing === 'object') {
            const inputPerMtok = parseTokenPricePerMtok(rec.pricing.prompt ?? rec.pricing.input);
            const outputPerMtok = parseTokenPricePerMtok(
              rec.pricing.completion ?? rec.pricing.output,
            );
            if (inputPerMtok !== undefined && outputPerMtok !== undefined) {
              const cacheReadPerMtok = parseTokenPricePerMtok(rec.pricing.input_cache_read);
              const cacheWritePerMtok = parseTokenPricePerMtok(rec.pricing.input_cache_write);
              pricing = {
                inputPerMtok,
                outputPerMtok,
                ...(cacheReadPerMtok !== undefined ? { cacheReadPerMtok } : {}),
                ...(cacheWritePerMtok !== undefined ? { cacheWritePerMtok } : {}),
              };
            }
          }

          parsed.push({ id, label, contextWindow, pricing });
        }
      }
    }

    return dedupeAndSort(parsed);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
  }
}
