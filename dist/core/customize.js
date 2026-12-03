import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandTilde } from './workspace.js';
export function getOrthogonHome() {
    const override = process.env.ORTHOGON_HOME?.trim();
    if (override)
        return path.resolve(override);
    return path.join(os.homedir(), '.orthogonalis');
}
export function getMcpJsonPath() {
    return path.join(getOrthogonHome(), 'mcp.json');
}
export function getSkillsDir() {
    return path.join(getOrthogonHome(), 'skills');
}
export function getCustomizationsPath() {
    return path.join(getOrthogonHome(), 'customizations.json');
}
export function slugifyName(raw) {
    const cleaned = raw
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '');
    return cleaned || 'custom-item';
}
export const DEFAULT_MARKETPLACES = [];
function isValidServerConfig(raw) {
    if (!raw || typeof raw !== 'object')
        return false;
    const obj = raw;
    const hasCommand = typeof obj.command === 'string' && obj.command.trim().length > 0;
    const hasUrl = typeof obj.url === 'string' && obj.url.trim().length > 0;
    return hasCommand || hasUrl;
}
function normalizeServerConfig(raw) {
    if (typeof raw.url === 'string' && raw.url.trim()) {
        const headers = {};
        if (raw.headers && typeof raw.headers === 'object') {
            for (const [k, v] of Object.entries(raw.headers)) {
                if (typeof v === 'string')
                    headers[k] = v;
            }
        }
        const cfg = {
            transport: 'streamable-http',
            url: raw.url.trim(),
        };
        if (Object.keys(headers).length > 0)
            cfg.headers = headers;
        if (raw.disabled === true)
            cfg.disabled = true;
        return cfg;
    }
    const command = typeof raw.command === 'string' ? raw.command.trim() : '';
    const args = Array.isArray(raw.args)
        ? raw.args.filter((a) => typeof a === 'string')
        : undefined;
    const env = {};
    if (raw.env && typeof raw.env === 'object') {
        for (const [k, v] of Object.entries(raw.env)) {
            if (typeof v === 'string')
                env[k] = v;
        }
    }
    const cfg = {
        command,
    };
    if (args && args.length > 0)
        cfg.args = args;
    if (Object.keys(env).length > 0)
        cfg.env = env;
    if (raw.disabled === true)
        cfg.disabled = true;
    return cfg;
}
export function loadMcpJson() {
    const filePath = getMcpJsonPath();
    try {
        if (!fs.existsSync(filePath)) {
            return { mcpServers: {} };
        }
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        const serversRaw = parsed && typeof parsed === 'object' && 'mcpServers' in parsed
            ? parsed.mcpServers
            : parsed;
        const mcpServers = {};
        if (serversRaw && typeof serversRaw === 'object' && !Array.isArray(serversRaw)) {
            for (const [name, cfg] of Object.entries(serversRaw)) {
                if (name.trim() && isValidServerConfig(cfg)) {
                    mcpServers[name.trim()] = normalizeServerConfig(cfg);
                }
            }
        }
        return { mcpServers };
    }
    catch {
        return { mcpServers: {} };
    }
}
export function saveMcpJson(doc) {
    const filePath = getMcpJsonPath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(doc, null, 2) + '\n', {
        encoding: 'utf8',
        mode: 0o600,
    });
    return doc;
}
export function readRawMcpJsonText() {
    const filePath = getMcpJsonPath();
    try {
        if (fs.existsSync(filePath)) {
            const content = fs.readFileSync(filePath, 'utf8');
            if (content.trim())
                return content;
        }
    }
    catch {
        // fall through to template
    }
    return JSON.stringify({ mcpServers: {} }, null, 2);
}
/**
 * Validate raw JSON text pasted into the terminal `mcp.json` editor.
 * Accepts `{ "mcpServers": { ... } }` or a bare `{ "serverName": { ... } }` map.
 */
export function validateMcpJsonText(rawText) {
    let parsed;
    try {
        parsed = JSON.parse(rawText);
    }
    catch (err) {
        return {
            valid: false,
            error: err instanceof Error ? err.message : 'Invalid JSON syntax',
        };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { valid: false, error: 'Root must be a JSON object.' };
    }
    const obj = parsed;
    const rawMap = 'mcpServers' in obj
        ? obj.mcpServers
        : obj;
    if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) {
        return { valid: false, error: '"mcpServers" must be an object mapping server names to configs.' };
    }
    const mcpServers = {};
    for (const [name, cfg] of Object.entries(rawMap)) {
        if (!name.trim()) {
            return { valid: false, error: 'MCP server name cannot be empty.' };
        }
        if (!isValidServerConfig(cfg)) {
            return {
                valid: false,
                error: `Server "${name}" must specify either "command" (stdio) or "url" (streamable-http).`,
            };
        }
        mcpServers[name.trim()] = normalizeServerConfig(cfg);
    }
    return { valid: true, doc: { mcpServers } };
}
function createEmptyState() {
    return {
        version: 1,
        customMarketplaces: [],
        installed: [],
    };
}
function syncMcpJsonIntoState(state, mcpDoc) {
    const knownServers = new Set();
    const nextInstalled = [];
    for (const rec of state.installed) {
        if (rec.kind === 'mcp' && rec.mcpServerNames.length > 0) {
            const remaining = rec.mcpServerNames.filter((n) => n in mcpDoc.mcpServers);
            if (remaining.length === 0) {
                continue;
            }
            for (const n of remaining)
                knownServers.add(n);
            const anyEnabled = remaining.some((n) => mcpDoc.mcpServers[n]?.disabled !== true);
            nextInstalled.push({
                ...rec,
                mcpServerNames: remaining,
                enabled: anyEnabled,
            });
        }
        else {
            for (const n of rec.mcpServerNames) {
                if (n in mcpDoc.mcpServers)
                    knownServers.add(n);
            }
            nextInstalled.push(rec);
        }
    }
    for (const [serverName, cfg] of Object.entries(mcpDoc.mcpServers)) {
        if (knownServers.has(serverName))
            continue;
        const isHttp = 'url' in cfg;
        nextInstalled.push({
            id: `mcp:${serverName}`,
            kind: 'mcp',
            name: serverName,
            description: isHttp ? `Streamable HTTP → ${cfg.url}` : `stdio → ${cfg.command}`,
            sourceLabel: 'mcp.json',
            enabled: cfg.disabled !== true,
            installedAt: new Date().toISOString(),
            mcpServerNames: [serverName],
            skillSlugs: [],
        });
    }
    return {
        ...state,
        installed: nextInstalled,
    };
}
export function loadCustomizations() {
    const filePath = getCustomizationsPath();
    let state = createEmptyState();
    try {
        if (fs.existsSync(filePath)) {
            const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            state = {
                version: 1,
                customMarketplaces: Array.isArray(parsed.customMarketplaces)
                    ? parsed.customMarketplaces
                    : [],
                installed: Array.isArray(parsed.installed) ? parsed.installed : [],
            };
        }
    }
    catch {
        state = createEmptyState();
    }
    const mcpDoc = loadMcpJson();
    return syncMcpJsonIntoState(state, mcpDoc);
}
export function saveCustomizations(state) {
    const filePath = getCustomizationsPath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(state, null, 2) + '\n', {
        encoding: 'utf8',
        mode: 0o600,
    });
    return state;
}
export function getAllMarketplaces(state) {
    const customDefs = state.customMarketplaces.map((cm) => ({
        id: cm.id,
        name: cm.name,
        description: `Custom marketplace (${cm.source})`,
        sourceUrl: cm.source,
        isBuiltin: false,
        plugins: cm.plugins,
    }));
    return [...DEFAULT_MARKETPLACES, ...customDefs];
}
export function parseAndSaveRawMcpJson(rawText) {
    const checked = validateMcpJsonText(rawText);
    if (!checked.valid) {
        throw new Error(checked.error);
    }
    saveMcpJson(checked.doc);
    const synced = syncMcpJsonIntoState(loadCustomizations(), checked.doc);
    saveCustomizations(synced);
    return { doc: checked.doc, state: synced };
}
export function splitCommandArgs(rawArgs) {
    const tokens = [];
    let current = '';
    let quote = null;
    for (let i = 0; i < rawArgs.length; i++) {
        const ch = rawArgs[i];
        if (quote) {
            if (ch === quote) {
                quote = null;
            }
            else {
                current += ch;
            }
        }
        else if (ch === '"' || ch === "'") {
            quote = ch;
        }
        else if (/\s/.test(ch)) {
            if (current.length > 0) {
                tokens.push(current);
                current = '';
            }
        }
        else {
            current += ch;
        }
    }
    if (current.length > 0)
        tokens.push(current);
    return tokens;
}
export function parseKeyValuePairs(raw) {
    const result = {};
    if (!raw.trim())
        return result;
    const parts = raw.split(/[,\n]+/);
    for (const part of parts) {
        const trimmed = part.trim();
        if (!trimmed)
            continue;
        const eq = trimmed.indexOf('=');
        if (eq <= 0)
            continue;
        const key = trimmed.slice(0, eq).trim();
        const val = trimmed.slice(eq + 1).trim();
        if (key)
            result[key] = val;
    }
    return result;
}
export function upsertMcpServer(serverName, config, sourceLabel = 'Custom MCP') {
    const cleanName = serverName.trim();
    if (!cleanName) {
        throw new Error('MCP server name is required.');
    }
    const doc = loadMcpJson();
    doc.mcpServers[cleanName] = config;
    saveMcpJson(doc);
    const state = loadCustomizations();
    const id = `mcp:${cleanName}`;
    const isHttp = 'url' in config;
    const record = {
        id,
        kind: 'mcp',
        name: cleanName,
        description: isHttp ? `Streamable HTTP → ${config.url}` : `stdio → ${config.command}`,
        sourceLabel,
        enabled: config.disabled !== true,
        installedAt: new Date().toISOString(),
        mcpServerNames: [cleanName],
        skillSlugs: [],
    };
    const idx = state.installed.findIndex((r) => r.id === id);
    const installed = idx >= 0
        ? state.installed.map((r, i) => (i === idx ? record : r))
        : [...state.installed, record];
    return saveCustomizations({ ...state, installed });
}
export function writeSkillFile(slug, content) {
    const skillDir = path.join(getSkillsDir(), slug);
    fs.mkdirSync(skillDir, { recursive: true });
    const target = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(target, content, 'utf8');
    return target;
}
export function extractSkillMetadata(rawContent, fallbackName) {
    const nameMatch = rawContent.match(/^name:\s*([^\r\n]+)/im);
    const descMatch = rawContent.match(/^description:\s*([^\r\n]+)/im);
    const headingMatch = rawContent.match(/^#\s+([^\r\n]+)/m);
    const name = (nameMatch?.[1] ?? headingMatch?.[1] ?? fallbackName)
        .trim()
        .replace(/^["']|["']$/g, '') || fallbackName;
    const description = (descMatch?.[1] ?? `Custom uploaded skill (${name})`)
        .trim()
        .replace(/^["']|["']$/g, '')
        .slice(0, 72);
    return { name, description };
}
/**
 * Accept ANY markdown/text skill file or directory containing SKILL.md (or first .md file),
 * install it into `~/.orthogonalis/skills/<slug>/SKILL.md`, and register in My plugins.
 */
export function installCustomSkillFromPath(inputPath) {
    const resolved = path.resolve(expandTilde(inputPath));
    if (!fs.existsSync(resolved)) {
        throw new Error(`Path not found: ${resolved}`);
    }
    const stat = fs.statSync(resolved);
    let sourceFile = resolved;
    let fallbackName = path.basename(resolved, path.extname(resolved));
    if (stat.isDirectory()) {
        fallbackName = path.basename(resolved);
        const direct = path.join(resolved, 'SKILL.md');
        if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
            sourceFile = direct;
        }
        else {
            const mdFiles = fs
                .readdirSync(resolved)
                .filter((f) => f.toLowerCase().endsWith('.md'))
                .sort();
            if (mdFiles.length === 0) {
                throw new Error(`No SKILL.md or .md file found inside ${resolved}`);
            }
            sourceFile = path.join(resolved, mdFiles[0]);
        }
    }
    const rawContent = fs.readFileSync(sourceFile, 'utf8');
    if (!rawContent.trim()) {
        throw new Error(`Skill file is empty: ${sourceFile}`);
    }
    const meta = extractSkillMetadata(rawContent, fallbackName);
    const slug = slugifyName(fallbackName === 'SKILL' ? meta.name : fallbackName);
    writeSkillFile(slug, rawContent);
    const state = loadCustomizations();
    const id = `skill:${slug}`;
    const record = {
        id,
        kind: 'skill',
        name: meta.name,
        description: meta.description,
        sourceLabel: 'Custom Skill',
        enabled: true,
        installedAt: new Date().toISOString(),
        mcpServerNames: [],
        skillSlugs: [slug],
    };
    const idx = state.installed.findIndex((r) => r.id === id);
    const installed = idx >= 0
        ? state.installed.map((r, i) => (i === idx ? record : r))
        : [...state.installed, record];
    const saved = saveCustomizations({ ...state, installed });
    return { record, state: saved };
}
export function installCustomSkillInline(params) {
    const cleanName = params.name.trim();
    if (!cleanName) {
        throw new Error('Skill name is required.');
    }
    const slug = slugifyName(cleanName);
    const desc = params.description.trim() || `Custom skill (${cleanName})`;
    const body = params.body.trim() || `# ${cleanName}\n\n${desc}\n`;
    const markdown = body.startsWith('---')
        ? body
        : `---\nname: ${slug}\ndescription: ${desc}\n---\n\n${body}\n`;
    writeSkillFile(slug, markdown);
    const state = loadCustomizations();
    const id = `skill:${slug}`;
    const record = {
        id,
        kind: 'skill',
        name: cleanName,
        description: desc,
        sourceLabel: 'Custom Skill',
        enabled: true,
        installedAt: new Date().toISOString(),
        mcpServerNames: [],
        skillSlugs: [slug],
    };
    const idx = state.installed.findIndex((r) => r.id === id);
    const installed = idx >= 0
        ? state.installed.map((r, i) => (i === idx ? record : r))
        : [...state.installed, record];
    const saved = saveCustomizations({ ...state, installed });
    return { record, state: saved };
}
function parseMarketplacePayload(raw, marketplaceId, marketplaceName) {
    let list = [];
    if (Array.isArray(raw)) {
        list = raw;
    }
    else if (raw && typeof raw === 'object') {
        const obj = raw;
        if (Array.isArray(obj.plugins))
            list = obj.plugins;
        else if (Array.isArray(obj.items))
            list = obj.items;
    }
    const parsed = [];
    for (let i = 0; i < list.length; i++) {
        const entry = list[i];
        if (!entry || typeof entry !== 'object')
            continue;
        const rec = entry;
        const name = typeof rec.name === 'string' && rec.name.trim()
            ? rec.name.trim()
            : `Plugin ${i + 1}`;
        const rawKind = typeof rec.kind === 'string' ? rec.kind.toLowerCase() : '';
        const kind = rawKind === 'mcp' || rawKind === 'skill' || rawKind === 'bundle'
            ? rawKind
            : rec.mcpServers
                ? 'mcp'
                : 'skill';
        const description = typeof rec.description === 'string' && rec.description.trim()
            ? rec.description.trim()
            : `${marketplaceName} ${kind}`;
        const id = typeof rec.id === 'string' && rec.id.trim()
            ? `${marketplaceId}:${rec.id.trim()}`
            : `${marketplaceId}:${slugifyName(name)}`;
        let mcpServers;
        if (rec.mcpServers && typeof rec.mcpServers === 'object' && !Array.isArray(rec.mcpServers)) {
            mcpServers = {};
            for (const [k, v] of Object.entries(rec.mcpServers)) {
                if (k.trim() && isValidServerConfig(v)) {
                    mcpServers[k.trim()] = normalizeServerConfig(v);
                }
            }
            if (Object.keys(mcpServers).length === 0)
                mcpServers = undefined;
        }
        let skills;
        if (Array.isArray(rec.skills)) {
            skills = rec.skills
                .filter((s) => Boolean(s && typeof s === 'object'))
                .map((s) => {
                const sName = typeof s.name === 'string' && s.name.trim() ? s.name.trim() : name;
                const sSlug = slugifyName(typeof s.slug === 'string' ? s.slug : sName);
                const sDesc = typeof s.description === 'string' ? s.description.trim() : description;
                const sContent = typeof s.content === 'string' && s.content.trim()
                    ? s.content
                    : `---\nname: ${sSlug}\ndescription: ${sDesc}\n---\n\n# ${sName}\n\n${sDesc}\n`;
                return { slug: sSlug, name: sName, description: sDesc, content: sContent };
            });
        }
        else if (kind === 'skill') {
            const sSlug = slugifyName(name);
            const sContent = typeof rec.content === 'string' && rec.content.trim()
                ? rec.content
                : `---\nname: ${sSlug}\ndescription: ${description}\n---\n\n# ${name}\n\n${description}\n`;
            skills = [{ slug: sSlug, name, description, content: sContent }];
        }
        parsed.push({
            id,
            marketplaceId,
            marketplaceName,
            kind,
            name,
            description,
            mcpServers,
            skills,
        });
    }
    return parsed;
}
/**
 * Load a custom marketplace manifest from an HTTP(S) URL or local JSON file path
 * and save it into `~/.orthogonalis/customizations.json`.
 */
export async function fetchAndAddCustomMarketplace(nameInput, sourceInput, timeoutMs = 15000) {
    const source = sourceInput.trim();
    if (!source) {
        throw new Error('Marketplace URL or local JSON path is required.');
    }
    let rawJson;
    if (/^https?:\/\//i.test(source)) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(source, {
                method: 'GET',
                headers: { Accept: 'application/json' },
                signal: controller.signal,
            });
            if (!res.ok) {
                throw new Error(`HTTP ${res.status} ${res.statusText}`);
            }
            rawJson = await res.json();
        }
        catch (err) {
            if (err instanceof Error && err.name === 'AbortError') {
                throw new Error(`Marketplace fetch timed out after ${Math.round(timeoutMs / 1000)}s`);
            }
            throw err instanceof Error ? err : new Error(String(err));
        }
        finally {
            clearTimeout(timer);
        }
    }
    else {
        const resolved = path.resolve(expandTilde(source));
        if (!fs.existsSync(resolved)) {
            throw new Error(`Marketplace JSON file not found: ${resolved}`);
        }
        rawJson = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    }
    const manifestName = rawJson && typeof rawJson === 'object' && !Array.isArray(rawJson) && typeof rawJson.name === 'string'
        ? rawJson.name.trim()
        : '';
    const name = nameInput.trim() || manifestName || path.basename(source, path.extname(source)) || 'Custom Marketplace';
    const id = `mkt:${slugifyName(name)}`;
    const plugins = parseMarketplacePayload(rawJson, id, name);
    if (plugins.length === 0) {
        throw new Error('Marketplace manifest contained 0 valid plugins.');
    }
    const marketplace = {
        id,
        name,
        source,
        addedAt: new Date().toISOString(),
        plugins,
    };
    const state = loadCustomizations();
    const idx = state.customMarketplaces.findIndex((m) => m.id === id);
    const customMarketplaces = idx >= 0
        ? state.customMarketplaces.map((m, i) => (i === idx ? marketplace : m))
        : [...state.customMarketplaces, marketplace];
    const saved = saveCustomizations({ ...state, customMarketplaces });
    return { marketplace, state: saved };
}
export function installMarketplacePlugin(plugin) {
    const mcpNames = [];
    if (plugin.mcpServers && Object.keys(plugin.mcpServers).length > 0) {
        const doc = loadMcpJson();
        for (const [name, cfg] of Object.entries(plugin.mcpServers)) {
            doc.mcpServers[name] = { ...cfg };
            mcpNames.push(name);
        }
        saveMcpJson(doc);
    }
    const skillSlugs = [];
    if (plugin.skills && plugin.skills.length > 0) {
        for (const sk of plugin.skills) {
            const slug = slugifyName(sk.slug || sk.name);
            writeSkillFile(slug, sk.content);
            skillSlugs.push(slug);
        }
    }
    const state = loadCustomizations();
    const record = {
        id: plugin.id,
        kind: plugin.kind,
        name: plugin.name,
        description: plugin.description,
        sourceLabel: plugin.marketplaceName,
        enabled: true,
        installedAt: new Date().toISOString(),
        mcpServerNames: mcpNames,
        skillSlugs,
    };
    const idx = state.installed.findIndex((r) => r.id === plugin.id);
    const installed = idx >= 0
        ? state.installed.map((r, i) => (i === idx ? record : r))
        : [...state.installed, record];
    return saveCustomizations({ ...state, installed });
}
export function toggleInstalledPlugin(id) {
    const state = loadCustomizations();
    const target = state.installed.find((r) => r.id === id);
    if (!target)
        return state;
    const nextEnabled = !target.enabled;
    if (target.mcpServerNames.length > 0) {
        const doc = loadMcpJson();
        for (const serverName of target.mcpServerNames) {
            const existing = doc.mcpServers[serverName];
            if (existing) {
                if (nextEnabled) {
                    delete existing.disabled;
                }
                else {
                    existing.disabled = true;
                }
            }
        }
        saveMcpJson(doc);
    }
    const installed = state.installed.map((r) => r.id === id ? { ...r, enabled: nextEnabled } : r);
    return saveCustomizations({ ...state, installed });
}
export function uninstallPlugin(id) {
    const state = loadCustomizations();
    const target = state.installed.find((r) => r.id === id);
    if (!target)
        return state;
    const remaining = state.installed.filter((r) => r.id !== id);
    if (target.mcpServerNames.length > 0) {
        const stillUsed = new Set(remaining.flatMap((r) => r.mcpServerNames));
        const doc = loadMcpJson();
        for (const name of target.mcpServerNames) {
            if (!stillUsed.has(name)) {
                delete doc.mcpServers[name];
            }
        }
        saveMcpJson(doc);
    }
    if (target.skillSlugs.length > 0) {
        const stillUsedSkills = new Set(remaining.flatMap((r) => r.skillSlugs));
        for (const slug of target.skillSlugs) {
            if (!stillUsedSkills.has(slug)) {
                const dir = path.join(getSkillsDir(), slug);
                try {
                    fs.rmSync(dir, { recursive: true, force: true });
                }
                catch {
                    // ignore cleanup failure
                }
            }
        }
    }
    return saveCustomizations({ ...state, installed: remaining });
}
export function removeCustomMarketplace(marketplaceId) {
    const state = loadCustomizations();
    return saveCustomizations({
        ...state,
        customMarketplaces: state.customMarketplaces.filter((m) => m.id !== marketplaceId),
    });
}
/** Return all enabled installed skills so `/` slash commands expose them live. */
export function getEnabledInstalledSkills() {
    const state = loadCustomizations();
    const out = [];
    const seen = new Set();
    for (const rec of state.installed) {
        if (!rec.enabled)
            continue;
        for (const slug of rec.skillSlugs) {
            if (seen.has(slug))
                continue;
            const skillPath = path.join(getSkillsDir(), slug, 'SKILL.md');
            if (!fs.existsSync(skillPath))
                continue;
            seen.add(slug);
            let name = rec.name;
            let description = rec.description;
            try {
                const raw = fs.readFileSync(skillPath, 'utf8').slice(0, 600);
                const meta = extractSkillMetadata(raw, rec.name);
                name = meta.name;
                description = meta.description;
            }
            catch {
                // keep record metadata
            }
            out.push({ slug, name, description, skillPath });
        }
    }
    return out;
}
/** Return only currently enabled MCP server configs from `~/.orthogonalis/mcp.json`. */
export function getEnabledMcpServers() {
    const doc = loadMcpJson();
    const enabled = {};
    for (const [name, cfg] of Object.entries(doc.mcpServers)) {
        if (cfg.disabled !== true) {
            enabled[name] = cfg;
        }
    }
    return enabled;
}
