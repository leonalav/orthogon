import { decodeHtmlEntities } from './webfetch.js';
const DEFAULT_MAX_RESULTS = 8;
const MAX_ALLOWED_RESULTS = 15;
const SEARCH_TIMEOUT_MS = 15_000;
function stripHtmlTags(raw) {
    return decodeHtmlEntities(raw.replace(/<[^>]+>/g, ' '))
        .replace(/\s+/g, ' ')
        .trim();
}
export function decodeDuckDuckGoUrl(rawHref) {
    const decoded = decodeHtmlEntities(rawHref).trim();
    if (!decoded)
        return '';
    try {
        const full = decoded.startsWith('//')
            ? `https:${decoded}`
            : decoded.startsWith('/')
                ? `https://duckduckgo.com${decoded}`
                : decoded;
        const parsed = new URL(full);
        const uddg = parsed.searchParams.get('uddg');
        if (uddg)
            return uddg;
        return full;
    }
    catch {
        return decoded;
    }
}
/** Parse DuckDuckGo HTML search endpoint results (`https://html.duckduckgo.com/html/`). */
export function parseDuckDuckGoHtml(html, maxResults = DEFAULT_MAX_RESULTS) {
    const results = [];
    const linkRegex = /<a\b[^>]*class=["'][^"']*result__a[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    const snippetRegex = /<(?:a|div|span)\b[^>]*class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi;
    const links = [];
    let match;
    while ((match = linkRegex.exec(html)) !== null) {
        const url = decodeDuckDuckGoUrl(match[1]);
        const title = stripHtmlTags(match[2]);
        if (url && title) {
            links.push({ index: match.index, url, title });
        }
    }
    const snippets = [];
    while ((match = snippetRegex.exec(html)) !== null) {
        snippets.push({ index: match.index, text: stripHtmlTags(match[1]) });
    }
    for (let i = 0; i < links.length && results.length < maxResults; i++) {
        const cur = links[i];
        const nextIdx = links[i + 1]?.index ?? html.length;
        const snip = snippets.find((s) => s.index > cur.index && s.index < nextIdx);
        results.push({
            title: cur.title,
            url: cur.url,
            snippet: snip?.text ?? '',
        });
    }
    return results;
}
/** Parse DuckDuckGo Instant Answer JSON fallback (`api.duckduckgo.com/?format=json`). */
export function parseDuckDuckGoInstantAnswer(json, maxResults = DEFAULT_MAX_RESULTS) {
    if (!json || typeof json !== 'object')
        return [];
    const data = json;
    const results = [];
    if (data.AbstractText && data.AbstractURL) {
        results.push({
            title: data.Heading || data.AbstractURL,
            url: data.AbstractURL,
            snippet: data.AbstractText,
        });
    }
    const pushTopic = (t) => {
        if (results.length >= maxResults)
            return;
        if (typeof t.FirstURL === 'string' && typeof t.Text === 'string' && t.FirstURL && t.Text) {
            const dashIdx = t.Text.indexOf(' - ');
            const title = dashIdx > 0 ? t.Text.slice(0, dashIdx).trim() : t.Text.slice(0, 72);
            const snippet = dashIdx > 0 ? t.Text.slice(dashIdx + 3).trim() : t.Text;
            results.push({ title, url: t.FirstURL, snippet });
        }
    };
    for (const item of data.RelatedTopics ?? []) {
        if (results.length >= maxResults)
            break;
        if (Array.isArray(item.Topics)) {
            for (const sub of item.Topics)
                pushTopic(sub);
        }
        else {
            pushTopic(item);
        }
    }
    return results;
}
export const websearchTool = {
    name: 'websearch',
    description: 'Search the web via DuckDuckGo (no API key required) and return matching titles, URLs, and snippets.',
    activityKind: 'search',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
            query: { type: 'string', description: 'Search query string.' },
            max_results: {
                type: 'integer',
                minimum: 1,
                description: 'Maximum number of search results (default 8, max 15).',
            },
        },
    },
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    formatApprovalPreview: (input) => ({
        target: String(input.query ?? ''),
    }),
    toClassifierInput: (input) => `websearch ${String(input.query ?? '')}`,
    validateInput: (input) => {
        if (typeof input.query !== 'string' || input.query.trim().length < 2) {
            return 'Parameter "query" must be at least 2 characters.';
        }
        return null;
    },
    execute: async (input, ctx) => {
        const query = String(input.query ?? '').trim();
        const rawMax = typeof input.max_results === 'number'
            ? Math.trunc(input.max_results)
            : DEFAULT_MAX_RESULTS;
        const maxResults = Math.max(1, Math.min(MAX_ALLOWED_RESULTS, rawMax));
        const timerCtrl = new AbortController();
        const timer = setTimeout(() => timerCtrl.abort(), SEARCH_TIMEOUT_MS);
        const mergedSignal = AbortSignal.any([ctx.signal, timerCtrl.signal]);
        try {
            let results = [];
            let blockedOrErrored = false;
            try {
                const htmlRes = await fetch('https://html.duckduckgo.com/html/', {
                    method: 'POST',
                    signal: mergedSignal,
                    headers: {
                        'Content-Type': 'application/x-www-form-urlencoded',
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                        Accept: 'text/html',
                    },
                    body: new URLSearchParams({ q: query }).toString(),
                });
                if (htmlRes.ok) {
                    const html = await htmlRes.text();
                    results = parseDuckDuckGoHtml(html, maxResults);
                }
                else {
                    blockedOrErrored = true;
                }
            }
            catch {
                blockedOrErrored = true;
            }
            if (results.length === 0) {
                try {
                    const iaUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
                    const iaRes = await fetch(iaUrl, {
                        method: 'GET',
                        signal: mergedSignal,
                        headers: {
                            'User-Agent': 'Orthogonalis/0.1',
                            Accept: 'application/json',
                        },
                    });
                    if (iaRes.ok) {
                        const json = (await iaRes.json());
                        results = parseDuckDuckGoInstantAnswer(json, maxResults);
                    }
                }
                catch {
                    // ignore fallback error
                }
            }
            if (results.length === 0) {
                return {
                    output: blockedOrErrored
                        ? `No DuckDuckGo results returned for "${query}" (DuckDuckGo may be rate-limiting or challenging requests). Try rephrasing or use webfetch on a known URL.`
                        : `No DuckDuckGo results found for "${query}".`,
                    isError: blockedOrErrored,
                    activityTitle: `"${query}" (0 results)`,
                };
            }
            const formatted = results
                .map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ''}`)
                .join('\n\n');
            return {
                output: `DuckDuckGo results for "${query}":\n\n${formatted}`,
                activityTitle: `"${query}" (${results.length} results)`,
            };
        }
        catch (err) {
            return {
                output: `websearch failed: ${err instanceof Error ? err.message : String(err)}`,
                isError: true,
                activityTitle: `"${query}" (error)`,
            };
        }
        finally {
            clearTimeout(timer);
        }
    },
};
