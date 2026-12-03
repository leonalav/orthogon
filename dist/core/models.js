/**
 * Normalize a user-supplied OpenAI-compatible base URL into a clean root URL
 * suitable for appending `/models`.
 */
export function normalizeOpenAIBaseUrl(rawUrl) {
    let cleaned = rawUrl.trim();
    if (!cleaned)
        return '';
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
async function readErrorSummary(res) {
    try {
        const text = (await res.text()).trim();
        if (!text)
            return `HTTP ${res.status} ${res.statusText}`;
        try {
            const json = JSON.parse(text);
            if (typeof json.error === 'string')
                return `HTTP ${res.status}: ${json.error}`;
            if (json.error && typeof json.error === 'object' && json.error.message) {
                return `HTTP ${res.status}: ${json.error.message}`;
            }
            if (json.message)
                return `HTTP ${res.status}: ${json.message}`;
        }
        catch {
            // non-JSON response
        }
        return `HTTP ${res.status}: ${text.slice(0, 140)}`;
    }
    catch {
        return `HTTP ${res.status} ${res.statusText}`;
    }
}
function dedupeAndSort(models) {
    const byId = new Map();
    for (const m of models) {
        const id = m.id.trim();
        if (!id)
            continue;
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
function parseTokenPricePerMtok(raw) {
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
export async function fetchProviderModels({ kind, baseUrl, apiKey, timeoutMs = 15000, }) {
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
            const data = (await res.json());
            const rawList = Array.isArray(data.models) ? data.models : [];
            const models = [];
            for (const item of rawList) {
                if (Array.isArray(item.supportedGenerationMethods) &&
                    !item.supportedGenerationMethods.includes('generateContent')) {
                    continue;
                }
                const id = (item.name ?? '').replace(/^models\//, '');
                if (!id)
                    continue;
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
            const data = (await res.json());
            const rawList = Array.isArray(data.data) ? data.data : [];
            return dedupeAndSort(rawList
                .filter((item) => typeof item.id === 'string' && item.id.length > 0)
                .map((item) => ({
                id: item.id,
                label: item.display_name,
            })));
        }
        // OpenAI / OpenRouter / xAI / Custom OpenAI-compatible
        const root = normalizeOpenAIBaseUrl(baseUrl);
        if (!root) {
            throw new Error('Endpoint URL is required.');
        }
        const headers = {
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
        const payload = (await res.json());
        let items = [];
        if (Array.isArray(payload)) {
            items = payload;
        }
        else if (payload && typeof payload === 'object') {
            const obj = payload;
            if (Array.isArray(obj.data)) {
                items = obj.data;
            }
            else if (Array.isArray(obj.models)) {
                items = obj.models;
            }
        }
        const parsed = [];
        for (const entry of items) {
            if (typeof entry === 'string') {
                parsed.push({ id: entry });
            }
            else if (entry && typeof entry === 'object') {
                const rec = entry;
                const id = typeof rec.id === 'string'
                    ? rec.id
                    : typeof rec.name === 'string'
                        ? rec.name
                        : '';
                if (id) {
                    const label = typeof rec.display_name === 'string'
                        ? rec.display_name
                        : typeof rec.name === 'string' && rec.name !== id
                            ? rec.name
                            : undefined;
                    const ctxRaw = rec.top_provider?.context_length ?? rec.context_length ?? rec.max_input_tokens;
                    const contextWindow = typeof ctxRaw === 'number' && Number.isFinite(ctxRaw) && ctxRaw > 0
                        ? ctxRaw
                        : undefined;
                    let pricing;
                    if (rec.pricing && typeof rec.pricing === 'object') {
                        const inputPerMtok = parseTokenPricePerMtok(rec.pricing.prompt ?? rec.pricing.input);
                        const outputPerMtok = parseTokenPricePerMtok(rec.pricing.completion ?? rec.pricing.output);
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
    }
    catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
            throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`);
        }
        throw err instanceof Error ? err : new Error(String(err));
    }
    finally {
        clearTimeout(timer);
    }
}
