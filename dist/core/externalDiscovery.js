import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractSkillMetadata, loadCustomizations, loadMcpJson, saveCustomizations, saveMcpJson, slugifyName, writeSkillFile, } from './customize.js';
/** Strip JSONC // and /* *\/ comments outside strings cleanly. */
export function stripJsoncComments(raw) {
    let out = '';
    let inString = false;
    let escape = false;
    let inLineComment = false;
    let inBlockComment = false;
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        const next = raw[i + 1];
        if (inLineComment) {
            if (ch === '\n' || ch === '\r') {
                inLineComment = false;
                out += ch;
            }
            continue;
        }
        if (inBlockComment) {
            if (ch === '*' && next === '/') {
                inBlockComment = false;
                i++;
            }
            continue;
        }
        if (inString) {
            out += ch;
            if (escape) {
                escape = false;
            }
            else if (ch === '\\') {
                escape = true;
            }
            else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
            out += ch;
            continue;
        }
        if (ch === '/' && next === '/') {
            inLineComment = true;
            i++;
            continue;
        }
        if (ch === '/' && next === '*') {
            inBlockComment = true;
            i++;
            continue;
        }
        out += ch;
    }
    return out;
}
function readJsonSafe(filePath) {
    try {
        if (!fs.existsSync(filePath))
            return null;
        const raw = fs.readFileSync(filePath, 'utf8');
        return JSON.parse(stripJsoncComments(raw));
    }
    catch {
        return null;
    }
}
function parseTomlValue(raw) {
    const s = raw.trim();
    if (!s)
        return '';
    if (s === 'true')
        return true;
    if (s === 'false')
        return false;
    if (/^-?\d+(\.\d+)?$/.test(s))
        return Number(s);
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
        const inner = s.slice(1, -1);
        return s.startsWith('"')
            ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
            : inner;
    }
    if (s.startsWith('[') && s.endsWith(']')) {
        const items = [];
        let cur = '';
        let quote = null;
        let esc = false;
        for (let i = 1; i < s.length - 1; i++) {
            const ch = s[i];
            if (quote) {
                cur += ch;
                if (esc)
                    esc = false;
                else if (ch === '\\' && quote === '"')
                    esc = true;
                else if (ch === quote)
                    quote = null;
            }
            else if (ch === '"' || ch === "'") {
                quote = ch;
                cur += ch;
            }
            else if (ch === ',') {
                if (cur.trim())
                    items.push(parseTomlValue(cur));
                cur = '';
            }
            else {
                cur += ch;
            }
        }
        if (cur.trim())
            items.push(parseTomlValue(cur));
        return items;
    }
    return s;
}
function stripTomlLineComment(line) {
    let quote = null;
    let esc = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote) {
            if (esc)
                esc = false;
            else if (ch === '\\' && quote === '"')
                esc = true;
            else if (ch === quote)
                quote = null;
        }
        else if (ch === '"' || ch === "'") {
            quote = ch;
        }
        else if (ch === '#') {
            return line.slice(0, i);
        }
    }
    return line;
}
/** Parse `[mcp_servers.*]` sections from Codex `~/.codex/config.toml`. */
export function parseCodexTomlMcpServers(tomlText) {
    const rawTables = {};
    let activeSection = null;
    for (const rawLine of tomlText.split(/\r?\n/)) {
        const clean = stripTomlLineComment(rawLine).trim();
        if (!clean)
            continue;
        if (clean.startsWith('[') && clean.endsWith(']')) {
            activeSection = clean.slice(1, -1).trim();
            if (!rawTables[activeSection])
                rawTables[activeSection] = {};
            continue;
        }
        if (!activeSection)
            continue;
        const eq = clean.indexOf('=');
        if (eq <= 0)
            continue;
        const key = clean.slice(0, eq).trim().replace(/^["']|["']$/g, '');
        const val = parseTomlValue(clean.slice(eq + 1));
        rawTables[activeSection][key] = val;
    }
    const serverDrafts = {};
    for (const [secName, fields] of Object.entries(rawTables)) {
        const match = secName.match(/^mcp_servers\.(?:"([^"]+)"|'([^']+)'|([^.]+))(?:\.(env|http_headers|headers))?$/);
        if (!match)
            continue;
        const srvName = match[1] ?? match[2] ?? match[3];
        const subKey = match[4];
        if (!srvName)
            continue;
        if (!serverDrafts[srvName])
            serverDrafts[srvName] = {};
        if (!subKey) {
            Object.assign(serverDrafts[srvName], fields);
        }
        else if (subKey === 'env') {
            serverDrafts[srvName].env = {
                ...(serverDrafts[srvName].env ?? {}),
                ...fields,
            };
        }
        else {
            serverDrafts[srvName].headers = {
                ...(serverDrafts[srvName].headers ?? {}),
                ...fields,
            };
        }
    }
    const out = {};
    for (const [name, draft] of Object.entries(serverDrafts)) {
        const url = typeof draft.url === 'string' ? draft.url.trim() : '';
        const cmd = typeof draft.command === 'string' ? draft.command.trim() : '';
        const disabled = draft.enabled === false || draft.disabled === true;
        if (url) {
            const headers = {};
            if (draft.headers && typeof draft.headers === 'object') {
                for (const [k, v] of Object.entries(draft.headers)) {
                    if (typeof v === 'string')
                        headers[k] = v;
                }
            }
            if (typeof draft.bearer_token_env_var === 'string' &&
                draft.bearer_token_env_var.trim() &&
                !headers.Authorization) {
                headers.Authorization = `Bearer \${${draft.bearer_token_env_var.trim()}}`;
            }
            const cfg = {
                transport: 'streamable-http',
                url,
                ...(Object.keys(headers).length > 0 ? { headers } : {}),
                ...(disabled ? { disabled: true } : {}),
            };
            out[name] = cfg;
        }
        else if (cmd) {
            const args = Array.isArray(draft.args)
                ? draft.args.filter((a) => typeof a === 'string')
                : undefined;
            const env = {};
            if (draft.env && typeof draft.env === 'object') {
                for (const [k, v] of Object.entries(draft.env)) {
                    if (typeof v === 'string')
                        env[k] = v;
                }
            }
            const cfg = {
                command: cmd,
                ...(args && args.length > 0 ? { args } : {}),
                ...(Object.keys(env).length > 0 ? { env } : {}),
                ...(disabled ? { disabled: true } : {}),
            };
            out[name] = cfg;
        }
    }
    return out;
}
function normalizeGenericMcpMap(rawMap) {
    const out = {};
    if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap))
        return out;
    for (const [name, cfgRaw] of Object.entries(rawMap)) {
        if (!name.trim() || !cfgRaw || typeof cfgRaw !== 'object')
            continue;
        const obj = cfgRaw;
        const disabled = obj.enabled === false || obj.disabled === true;
        // OpenCode shape: { type: "remote", url } or { type: "local", command: ["cmd", "arg"] }
        if (typeof obj.url === 'string' && obj.url.trim()) {
            const headers = {};
            if (obj.headers && typeof obj.headers === 'object') {
                for (const [k, v] of Object.entries(obj.headers)) {
                    if (typeof v === 'string')
                        headers[k] = v;
                }
            }
            out[name.trim()] = {
                transport: 'streamable-http',
                url: obj.url.trim(),
                ...(Object.keys(headers).length > 0 ? { headers } : {}),
                ...(disabled ? { disabled: true } : {}),
            };
            continue;
        }
        if (Array.isArray(obj.command) && obj.command.length > 0) {
            const parts = obj.command.filter((x) => typeof x === 'string' && x.length > 0);
            if (parts.length > 0) {
                const env = {};
                const rawEnv = obj.environment ?? obj.env;
                if (rawEnv && typeof rawEnv === 'object') {
                    for (const [k, v] of Object.entries(rawEnv)) {
                        if (typeof v === 'string')
                            env[k] = v;
                    }
                }
                out[name.trim()] = {
                    command: parts[0],
                    ...(parts.length > 1 ? { args: parts.slice(1) } : {}),
                    ...(Object.keys(env).length > 0 ? { env } : {}),
                    ...(disabled ? { disabled: true } : {}),
                };
            }
            continue;
        }
        if (typeof obj.command === 'string' && obj.command.trim()) {
            const args = Array.isArray(obj.args)
                ? obj.args.filter((a) => typeof a === 'string')
                : undefined;
            const env = {};
            if (obj.env && typeof obj.env === 'object') {
                for (const [k, v] of Object.entries(obj.env)) {
                    if (typeof v === 'string')
                        env[k] = v;
                }
            }
            out[name.trim()] = {
                command: obj.command.trim(),
                ...(args && args.length > 0 ? { args } : {}),
                ...(Object.keys(env).length > 0 ? { env } : {}),
                ...(disabled ? { disabled: true } : {}),
            };
        }
    }
    return out;
}
function scanSkillsInDir(skillsRoot) {
    if (!fs.existsSync(skillsRoot))
        return [];
    let entries;
    try {
        entries = fs.readdirSync(skillsRoot, { withFileTypes: true });
    }
    catch {
        return [];
    }
    const out = [];
    for (const entry of entries) {
        if (entry.name.startsWith('.'))
            continue;
        const full = path.join(skillsRoot, entry.name);
        if (entry.isDirectory()) {
            const skillFile = path.join(full, 'SKILL.md');
            if (!fs.existsSync(skillFile))
                continue;
            try {
                const raw = fs.readFileSync(skillFile, 'utf8');
                const meta = extractSkillMetadata(raw.slice(0, 800), entry.name);
                out.push({
                    slug: slugifyName(entry.name),
                    name: meta.name,
                    description: meta.description,
                    sourcePath: skillFile,
                });
            }
            catch {
                // skip unreadable skill
            }
        }
        else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
            try {
                const raw = fs.readFileSync(full, 'utf8');
                const base = path.basename(entry.name, path.extname(entry.name));
                const meta = extractSkillMetadata(raw.slice(0, 800), base);
                out.push({
                    slug: slugifyName(base),
                    name: meta.name,
                    description: meta.description,
                    sourcePath: full,
                });
            }
            catch {
                // skip
            }
        }
    }
    return out;
}
function scanMcpFromFile(filePath) {
    const parsed = readJsonSafe(filePath);
    if (!parsed || typeof parsed !== 'object')
        return {};
    const obj = parsed;
    return normalizeGenericMcpMap(obj.mcpServers ?? obj.mcp ?? obj);
}
/**
 * Dynamically discover plugins, skills, and MCP servers installed in Claude Code,
 * Codex, Cursor, Gemini, OpenCode, and the active workspace.
 */
export function discoverExternalIntegrations(options) {
    const home = options?.homeDir ? path.resolve(options.homeDir) : os.homedir();
    const wsCwd = options?.workspaceCwd ? path.resolve(options.workspaceCwd) : process.cwd();
    const existingState = loadCustomizations();
    const existingMcp = loadMcpJson().mcpServers;
    const installedIds = new Set(existingState.installed.map((r) => r.id));
    const installedSlugs = new Set(existingState.installed.flatMap((r) => r.skillSlugs));
    const items = [];
    const seenIds = new Set();
    const pushItem = (draft) => {
        if (seenIds.has(draft.id))
            return;
        seenIds.add(draft.id);
        const mcpNames = Object.keys(draft.mcpServers ?? {});
        const skillSlugs = (draft.skills ?? []).map((s) => s.slug);
        const alreadyIntegrated = installedIds.has(draft.id) ||
            ((mcpNames.length > 0 || skillSlugs.length > 0) &&
                mcpNames.every((n) => n in existingMcp) &&
                skillSlugs.every((s) => installedSlugs.has(s)));
        items.push({ ...draft, alreadyIntegrated });
    };
    // --- 1. Claude Code ---
    const claudePluginJson = readJsonSafe(path.join(home, '.claude', 'plugins', 'installed_plugins.json'));
    if (claudePluginJson?.plugins && typeof claudePluginJson.plugins === 'object') {
        for (const [pluginKey, entries] of Object.entries(claudePluginJson.plugins)) {
            const installPath = Array.isArray(entries) ? entries[0]?.installPath : undefined;
            if (!installPath || !fs.existsSync(installPath))
                continue;
            const pluginName = pluginKey.split('@')[0] || pluginKey;
            const skills = [
                ...scanSkillsInDir(path.join(installPath, 'skills')),
                ...scanSkillsInDir(path.join(installPath, 'commands')),
            ];
            const mcpServers = scanMcpFromFile(path.join(installPath, '.mcp.json'));
            if (skills.length === 0 && Object.keys(mcpServers).length === 0)
                continue;
            const kind = skills.length > 0 && Object.keys(mcpServers).length > 0
                ? 'bundle'
                : Object.keys(mcpServers).length > 0
                    ? 'mcp'
                    : 'skill';
            pushItem({
                id: `ext:claude:${slugifyName(pluginKey)}`,
                source: 'claude-code',
                sourceLabel: 'Claude Code',
                kind,
                name: pluginName,
                description: `${skills.length} skill(s), ${Object.keys(mcpServers).length} MCP(s)`,
                ...(Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
                ...(skills.length > 0 ? { skills } : {}),
            });
        }
    }
    const claudeDotJson = readJsonSafe(path.join(home, '.claude.json'));
    if (claudeDotJson) {
        const claudeMcps = {
            ...normalizeGenericMcpMap(claudeDotJson.mcpServers),
            ...normalizeGenericMcpMap(claudeDotJson.projects?.[wsCwd]?.mcpServers),
        };
        for (const [srvName, cfg] of Object.entries(claudeMcps)) {
            pushItem({
                id: `ext:claude:mcp:${slugifyName(srvName)}`,
                source: 'claude-code',
                sourceLabel: 'Claude Code',
                kind: 'mcp',
                name: srvName,
                description: 'url' in cfg ? `Streamable HTTP → ${cfg.url}` : `stdio → ${cfg.command}`,
                mcpServers: { [srvName]: cfg },
            });
        }
    }
    for (const sk of [
        ...scanSkillsInDir(path.join(home, '.claude', 'skills')),
        ...scanSkillsInDir(path.join(home, '.claude', 'commands')),
    ]) {
        pushItem({
            id: `ext:claude:skill:${sk.slug}`,
            source: 'claude-code',
            sourceLabel: 'Claude Code',
            kind: 'skill',
            name: sk.name,
            description: sk.description,
            skills: [sk],
        });
    }
    // --- 2. Codex ---
    const codexTomlPath = path.join(home, '.codex', 'config.toml');
    if (fs.existsSync(codexTomlPath)) {
        try {
            const codexMcps = parseCodexTomlMcpServers(fs.readFileSync(codexTomlPath, 'utf8'));
            for (const [srvName, cfg] of Object.entries(codexMcps)) {
                pushItem({
                    id: `ext:codex:mcp:${slugifyName(srvName)}`,
                    source: 'codex',
                    sourceLabel: 'Codex',
                    kind: 'mcp',
                    name: srvName,
                    description: 'url' in cfg ? `Streamable HTTP → ${cfg.url}` : `stdio → ${cfg.command}`,
                    mcpServers: { [srvName]: cfg },
                });
            }
        }
        catch {
            // ignore invalid toml
        }
    }
    for (const sk of scanSkillsInDir(path.join(home, '.codex', 'skills'))) {
        pushItem({
            id: `ext:codex:skill:${sk.slug}`,
            source: 'codex',
            sourceLabel: 'Codex',
            kind: 'skill',
            name: sk.name,
            description: sk.description,
            skills: [sk],
        });
    }
    // --- 3. Cursor ---
    const cursorMcps = scanMcpFromFile(path.join(home, '.cursor', 'mcp.json'));
    for (const [srvName, cfg] of Object.entries(cursorMcps)) {
        pushItem({
            id: `ext:cursor:mcp:${slugifyName(srvName)}`,
            source: 'cursor',
            sourceLabel: 'Cursor',
            kind: 'mcp',
            name: srvName,
            description: 'url' in cfg ? `Streamable HTTP → ${cfg.url}` : `stdio → ${cfg.command}`,
            mcpServers: { [srvName]: cfg },
        });
    }
    for (const sk of [
        ...scanSkillsInDir(path.join(home, '.cursor', 'skills')),
        ...scanSkillsInDir(path.join(home, '.cursor', 'skills-cursor')),
    ]) {
        pushItem({
            id: `ext:cursor:skill:${sk.slug}`,
            source: 'cursor',
            sourceLabel: 'Cursor',
            kind: 'skill',
            name: sk.name,
            description: sk.description,
            skills: [sk],
        });
    }
    // --- 4. Gemini CLI / Antigravity ---
    const gemPluginsDir = path.join(home, '.gemini', 'config', 'plugins');
    if (fs.existsSync(gemPluginsDir)) {
        try {
            for (const entry of fs.readdirSync(gemPluginsDir, { withFileTypes: true })) {
                if (!entry.isDirectory())
                    continue;
                const pDir = path.join(gemPluginsDir, entry.name);
                const skills = scanSkillsInDir(path.join(pDir, 'skills'));
                const mcpServers = scanMcpFromFile(path.join(pDir, '.mcp.json'));
                if (skills.length === 0 && Object.keys(mcpServers).length === 0)
                    continue;
                const kind = skills.length > 0 && Object.keys(mcpServers).length > 0
                    ? 'bundle'
                    : Object.keys(mcpServers).length > 0
                        ? 'mcp'
                        : 'skill';
                pushItem({
                    id: `ext:gemini:${slugifyName(entry.name)}`,
                    source: 'gemini',
                    sourceLabel: 'Gemini',
                    kind,
                    name: entry.name,
                    description: `${skills.length} skill(s), ${Object.keys(mcpServers).length} MCP(s)`,
                    ...(Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
                    ...(skills.length > 0 ? { skills } : {}),
                });
            }
        }
        catch {
            // ignore
        }
    }
    const gemSettingsMcps = scanMcpFromFile(path.join(home, '.gemini', 'settings.json'));
    for (const [srvName, cfg] of Object.entries(gemSettingsMcps)) {
        pushItem({
            id: `ext:gemini:mcp:${slugifyName(srvName)}`,
            source: 'gemini',
            sourceLabel: 'Gemini',
            kind: 'mcp',
            name: srvName,
            description: 'url' in cfg ? `Streamable HTTP → ${cfg.url}` : `stdio → ${cfg.command}`,
            mcpServers: { [srvName]: cfg },
        });
    }
    // --- 5. OpenCode ---
    for (const ocPath of [
        path.join(home, '.config', 'opencode', 'opencode.jsonc'),
        path.join(home, '.config', 'opencode', 'opencode.json'),
    ]) {
        const ocMcps = scanMcpFromFile(ocPath);
        for (const [srvName, cfg] of Object.entries(ocMcps)) {
            pushItem({
                id: `ext:opencode:mcp:${slugifyName(srvName)}`,
                source: 'opencode',
                sourceLabel: 'OpenCode',
                kind: 'mcp',
                name: srvName,
                description: 'url' in cfg ? `Streamable HTTP → ${cfg.url}` : `stdio → ${cfg.command}`,
                mcpServers: { [srvName]: cfg },
            });
        }
    }
    for (const sk of scanSkillsInDir(path.join(home, '.config', 'opencode', 'skills'))) {
        pushItem({
            id: `ext:opencode:skill:${sk.slug}`,
            source: 'opencode',
            sourceLabel: 'OpenCode',
            kind: 'skill',
            name: sk.name,
            description: sk.description,
            skills: [sk],
        });
    }
    // --- 6. Workspace configs ---
    for (const wsMcpPath of [
        path.join(wsCwd, '.mcp.json'),
        path.join(wsCwd, '.cursor', 'mcp.json'),
    ]) {
        const wsMcps = scanMcpFromFile(wsMcpPath);
        for (const [srvName, cfg] of Object.entries(wsMcps)) {
            pushItem({
                id: `ext:workspace:mcp:${slugifyName(srvName)}`,
                source: 'workspace',
                sourceLabel: 'Workspace',
                kind: 'mcp',
                name: srvName,
                description: 'url' in cfg ? `Streamable HTTP → ${cfg.url}` : `stdio → ${cfg.command}`,
                mcpServers: { [srvName]: cfg },
            });
        }
    }
    return items;
}
/** Integrate selected external plugins, MCP servers, and skills into Orthogonalis config & My plugins. */
export function integrateExternalItems(items) {
    if (items.length === 0) {
        return {
            integratedCount: 0,
            mcpCount: 0,
            skillCount: 0,
            state: loadCustomizations(),
        };
    }
    const doc = loadMcpJson();
    let state = loadCustomizations();
    let mcpCount = 0;
    let skillCount = 0;
    let integratedCount = 0;
    for (const item of items) {
        const mcpNames = [];
        if (item.mcpServers) {
            for (const [srvName, cfg] of Object.entries(item.mcpServers)) {
                doc.mcpServers[srvName] = { ...cfg };
                mcpNames.push(srvName);
                mcpCount++;
            }
        }
        const skillSlugs = [];
        if (item.skills) {
            for (const sk of item.skills) {
                try {
                    const content = fs.readFileSync(sk.sourcePath, 'utf8');
                    writeSkillFile(sk.slug, content);
                    skillSlugs.push(sk.slug);
                    skillCount++;
                }
                catch {
                    // skip unreadable skill file
                }
            }
        }
        if (mcpNames.length === 0 && skillSlugs.length === 0)
            continue;
        const record = {
            id: item.id,
            kind: item.kind,
            name: item.name,
            description: item.description,
            sourceLabel: item.sourceLabel,
            enabled: true,
            installedAt: new Date().toISOString(),
            mcpServerNames: mcpNames,
            skillSlugs,
        };
        const idx = state.installed.findIndex((r) => r.id === record.id);
        const installed = idx >= 0
            ? state.installed.map((r, i) => (i === idx ? record : r))
            : [...state.installed, record];
        state = { ...state, installed };
        integratedCount++;
    }
    saveMcpJson(doc);
    const saved = saveCustomizations(state);
    return { integratedCount, mcpCount, skillCount, state: saved };
}
