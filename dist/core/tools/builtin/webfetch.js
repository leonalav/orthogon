import dns from 'node:dns';
import net from 'node:net';
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const MAX_FETCH_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 10;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
function isPrivateIpv4(ip) {
    const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
        return true;
    }
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127)
        return true;
    if (a === 169 && b === 254)
        return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31)
        return true;
    if (a === 192 && b === 168)
        return true;
    if (a === 100 && b >= 64 && b <= 127)
        return true; // CGNAT
    return false;
}
function isPrivateIpv6(ip) {
    const lower = ip.toLowerCase().split('%')[0];
    if (lower === '::1' || lower === '::')
        return true;
    if (lower.startsWith('::ffff:')) {
        return isPrivateIpv4(lower.slice(7));
    }
    if (lower.startsWith('fc') || lower.startsWith('fd'))
        return true; // fc00::/7 ULA
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) {
        return true; // fe80::/10 link-local
    }
    return false;
}
function isBlockedIp(ip) {
    const kind = net.isIP(ip);
    if (kind === 4)
        return isPrivateIpv4(ip);
    if (kind === 6)
        return isPrivateIpv6(ip);
    return false;
}
/** Validate that `rawUrl` is a public HTTP(S) URL without embedded credentials or private hosts. */
export function validatePublicHttpUrl(rawUrl) {
    let parsed;
    try {
        parsed = new URL(rawUrl.trim());
    }
    catch {
        throw new Error(`Invalid URL: "${rawUrl}"`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Unsupported URL protocol "${parsed.protocol}". Only http and https are allowed.`);
    }
    if (parsed.username || parsed.password) {
        throw new Error('URLs with embedded credentials are blocked.');
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) {
        throw new Error('URL must include a hostname.');
    }
    if (host === 'localhost' ||
        host.endsWith('.localhost') ||
        host.endsWith('.local') ||
        host.endsWith('.internal')) {
        throw new Error(`Blocked local/internal host "${host}".`);
    }
    if (net.isIP(host) && isBlockedIp(host)) {
        throw new Error(`Blocked private/loopback IP address "${host}".`);
    }
    return parsed;
}
async function assertPublicDnsResolution(url) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host))
        return;
    const records = await dns.promises.lookup(host, { all: true });
    for (const rec of records) {
        if (isBlockedIp(rec.address)) {
            throw new Error(`Host "${host}" resolved to blocked private/loopback IP (${rec.address}).`);
        }
    }
}
export function decodeHtmlEntities(raw) {
    return raw
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&#(\d+);/g, (_m, dec) => {
        const code = Number.parseInt(dec, 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
        .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
        const code = Number.parseInt(hex, 16);
        return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    });
}
function stripTags(html) {
    return decodeHtmlEntities(html.replace(/<[^>]+>/g, ''));
}
/** Zero-dependency HTML to Markdown converter for documentation and web pages. */
export function htmlToMarkdown(html) {
    let text = html
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<(script|style|noscript|svg|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
    text = text.replace(/<pre\b[^>]*>\s*(?:<code\b[^>]*>)?([\s\S]*?)(?:<\/code>)?\s*<\/pre>/gi, (_m, body) => `\n\n\`\`\`\n${decodeHtmlEntities(body.replace(/<[^>]+>/g, '').trim())}\n\`\`\`\n\n`);
    text = text.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner) => {
        const clean = stripTags(inner).trim();
        return clean ? `\`${clean}\`` : '';
    });
    text = text.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl, inner) => `\n\n${'#'.repeat(Number(lvl))} ${stripTags(inner).replace(/\s+/g, ' ').trim()}\n\n`);
    text = text.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, inner) => {
        const label = stripTags(inner).replace(/\s+/g, ' ').trim();
        return label ? `[${label}](${href})` : href;
    });
    text = text.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner) => {
        const clean = stripTags(inner).replace(/\s+/g, ' ').trim();
        return clean ? `\n- ${clean}` : '';
    });
    text = text
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|section|article|tr|blockquote|ul|ol|table)>/gi, '\n\n')
        .replace(/<[^>]+>/g, '');
    return decodeHtmlEntities(text)
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}
/** Convert HTML into plain readable text. */
export function htmlToText(html) {
    const cleaned = html
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<(script|style|noscript|svg|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|h[1-6]|li|tr|section|article)>/gi, '\n')
        .replace(/<[^>]+>/g, ' ');
    return decodeHtmlEntities(cleaned)
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}
async function readBoundedBody(res) {
    if (!res.body)
        return '';
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
        const { value, done } = await reader.read();
        if (done)
            break;
        const buf = Buffer.from(value);
        if (total + buf.length > MAX_BODY_BYTES) {
            chunks.push(buf.subarray(0, MAX_BODY_BYTES - total));
            await reader.cancel().catch(() => { });
            break;
        }
        chunks.push(buf);
        total += buf.length;
    }
    return Buffer.concat(chunks).toString('utf8');
}
const BINARY_MIME_PREFIXES = ['image/', 'audio/', 'video/'];
const BINARY_MIME_EXACT = new Set([
    'application/octet-stream',
    'application/pdf',
    'application/zip',
    'application/gzip',
]);
export const webfetchTool = {
    name: 'webfetch',
    description: 'Fetch a public HTTP/HTTPS web page or document and return it as markdown, text, or raw html.',
    activityKind: 'search',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['url'],
        properties: {
            url: { type: 'string', description: 'Public http:// or https:// URL to fetch.' },
            format: {
                type: 'string',
                enum: ['markdown', 'text', 'html'],
                description: 'Output format (default "markdown").',
            },
            timeout_ms: {
                type: 'integer',
                minimum: 1000,
                description: 'Request timeout in ms (default 30000, max 120000).',
            },
        },
    },
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    formatApprovalPreview: (input) => ({
        target: String(input.url ?? ''),
        detail: `format: ${String(input.format ?? 'markdown')}`,
    }),
    toClassifierInput: (input) => `webfetch ${String(input.url ?? '')}`,
    validateInput: (input) => {
        try {
            validatePublicHttpUrl(String(input.url ?? ''));
            return null;
        }
        catch (err) {
            return err instanceof Error ? err.message : String(err);
        }
    },
    execute: async (input, ctx) => {
        const format = input.format === 'text' || input.format === 'html' ? input.format : 'markdown';
        const rawTimeout = typeof input.timeout_ms === 'number'
            ? Math.trunc(input.timeout_ms)
            : DEFAULT_FETCH_TIMEOUT_MS;
        const timeoutMs = Math.max(1000, Math.min(MAX_FETCH_TIMEOUT_MS, rawTimeout));
        const timerCtrl = new AbortController();
        const timer = setTimeout(() => timerCtrl.abort(), timeoutMs);
        const mergedSignal = AbortSignal.any([ctx.signal, timerCtrl.signal]);
        try {
            let currentUrl = validatePublicHttpUrl(String(input.url ?? ''));
            let res = null;
            for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
                await assertPublicDnsResolution(currentUrl);
                res = await fetch(currentUrl.toString(), {
                    method: 'GET',
                    redirect: 'manual',
                    signal: mergedSignal,
                    headers: {
                        'User-Agent': 'Orthogonalis/0.1 (+https://github.com/orthogonalis)',
                        Accept: 'text/markdown, text/html, text/plain, application/json;q=0.9, */*;q=0.5',
                    },
                });
                if (res.status >= 300 && res.status < 400) {
                    const loc = res.headers.get('location');
                    if (!loc)
                        break;
                    if (hop === MAX_REDIRECTS) {
                        throw new Error(`Exceeded maximum redirect hops (${MAX_REDIRECTS}).`);
                    }
                    currentUrl = validatePublicHttpUrl(new URL(loc, currentUrl).toString());
                    continue;
                }
                break;
            }
            if (!res) {
                throw new Error('No HTTP response received.');
            }
            if (!res.ok) {
                return {
                    output: `HTTP ${res.status} ${res.statusText} fetching ${currentUrl.toString()}`,
                    isError: true,
                    activityTitle: `${currentUrl.hostname} (HTTP ${res.status})`,
                };
            }
            const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
            if (BINARY_MIME_PREFIXES.some((p) => contentType.startsWith(p)) ||
                BINARY_MIME_EXACT.has(contentType)) {
                return {
                    output: `Unsupported binary content type "${contentType}" from ${currentUrl.toString()}.`,
                    isError: true,
                    activityTitle: `${currentUrl.hostname} (${contentType})`,
                };
            }
            const rawBody = await readBoundedBody(res);
            let formatted = rawBody;
            if (contentType.includes('html') || (!contentType && /<html|<body|<head/i.test(rawBody))) {
                if (format === 'markdown')
                    formatted = htmlToMarkdown(rawBody);
                else if (format === 'text')
                    formatted = htmlToText(rawBody);
            }
            return {
                output: `URL: ${currentUrl.toString()}\n\n${formatted}`,
                activityTitle: `${currentUrl.hostname}${currentUrl.pathname.slice(0, 28)}`,
            };
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return {
                output: `webfetch failed: ${msg}`,
                isError: true,
                activityTitle: `webfetch (error)`,
            };
        }
        finally {
            clearTimeout(timer);
        }
    },
};
