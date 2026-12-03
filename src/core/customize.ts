import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandTilde } from './workspace.js';

export type PluginKind = 'mcp' | 'skill' | 'bundle';

export interface McpStdioConfig {
  transport?: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
  disabled?: boolean;
}

export interface McpHttpConfig {
  transport: 'streamable-http';
  url: string;
  headers?: Record<string, string>;
  disabled?: boolean;
}

export type McpServerConfig = McpStdioConfig | McpHttpConfig;

export interface McpJsonDocument {
  mcpServers: Record<string, McpServerConfig>;
}

export interface SkillPayload {
  slug: string;
  name: string;
  description: string;
  content: string;
}

export interface MarketplacePlugin {
  id: string;
  marketplaceId: string;
  marketplaceName: string;
  kind: PluginKind;
  name: string;
  description: string;
  mcpServers?: Record<string, McpServerConfig>;
  skills?: SkillPayload[];
}

export interface MarketplaceDefinition {
  id: string;
  name: string;
  description: string;
  sourceUrl?: string;
  isBuiltin: boolean;
  plugins: MarketplacePlugin[];
}

export interface CustomMarketplace {
  id: string;
  name: string;
  source: string;
  addedAt: string;
  plugins: MarketplacePlugin[];
}

export interface InstalledPluginRecord {
  id: string;
  kind: PluginKind;
  name: string;
  description: string;
  sourceLabel: string;
  enabled: boolean;
  installedAt: string;
  mcpServerNames: string[];
  skillSlugs: string[];
}

export interface CustomizationState {
  version: 1;
  customMarketplaces: CustomMarketplace[];
  installed: InstalledPluginRecord[];
}

export interface InstalledSkillSummary {
  slug: string;
  name: string;
  description: string;
  skillPath: string;
}

export function getOrthogonHome(): string {
  const override = process.env.ORTHOGON_HOME?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), '.orthogonalis');
}

export function getMcpJsonPath(): string {
  return path.join(getOrthogonHome(), 'mcp.json');
}

export function getSkillsDir(): string {
  return path.join(getOrthogonHome(), 'skills');
}

export function getCustomizationsPath(): string {
  return path.join(getOrthogonHome(), 'customizations.json');
}

export function slugifyName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'custom-item';
}

export const DEFAULT_MARKETPLACES: readonly MarketplaceDefinition[] = [];

function isValidServerConfig(raw: unknown): raw is McpServerConfig {
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  const hasCommand = typeof obj.command === 'string' && obj.command.trim().length > 0;
  const hasUrl = typeof obj.url === 'string' && obj.url.trim().length > 0;
  return hasCommand || hasUrl;
}

function normalizeServerConfig(raw: Record<string, unknown>): McpServerConfig {
  if (typeof raw.url === 'string' && raw.url.trim()) {
    const headers: Record<string, string> = {};
    if (raw.headers && typeof raw.headers === 'object') {
      for (const [k, v] of Object.entries(raw.headers as Record<string, unknown>)) {
        if (typeof v === 'string') headers[k] = v;
      }
    }
    const cfg: McpHttpConfig = {
      transport: 'streamable-http',
      url: raw.url.trim(),
    };
    if (Object.keys(headers).length > 0) cfg.headers = headers;
    if (raw.disabled === true) cfg.disabled = true;
    return cfg;
  }

  const command = typeof raw.command === 'string' ? raw.command.trim() : '';
  const args = Array.isArray(raw.args)
    ? raw.args.filter((a): a is string => typeof a === 'string')
    : undefined;
  const env: Record<string, string> = {};
  if (raw.env && typeof raw.env === 'object') {
    for (const [k, v] of Object.entries(raw.env as Record<string, unknown>)) {
      if (typeof v === 'string') env[k] = v;
    }
  }
  const cfg: McpStdioConfig = {
    command,
  };
  if (args && args.length > 0) cfg.args = args;
  if (Object.keys(env).length > 0) cfg.env = env;
  if (raw.disabled === true) cfg.disabled = true;
  return cfg;
}

export function loadMcpJson(): McpJsonDocument {
  const filePath = getMcpJsonPath();
  try {
    if (!fs.existsSync(filePath)) {
      return { mcpServers: {} };
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    const serversRaw =
      parsed && typeof parsed === 'object' && 'mcpServers' in parsed
        ? (parsed as { mcpServers?: unknown }).mcpServers
        : parsed;

    const mcpServers: Record<string, McpServerConfig> = {};
    if (serversRaw && typeof serversRaw === 'object' && !Array.isArray(serversRaw)) {
      for (const [name, cfg] of Object.entries(serversRaw as Record<string, unknown>)) {
        if (name.trim() && isValidServerConfig(cfg)) {
          mcpServers[name.trim()] = normalizeServerConfig(cfg as unknown as Record<string, unknown>);
        }
      }
    }
    return { mcpServers };
  } catch {
    return { mcpServers: {} };
  }
}

export function saveMcpJson(doc: McpJsonDocument): McpJsonDocument {
  const filePath = getMcpJsonPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(doc, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  return doc;
}

export function readRawMcpJsonText(): string {
  const filePath = getMcpJsonPath();
  try {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8');
      if (content.trim()) return content;
    }
  } catch {
    // fall through to template
  }
  return JSON.stringify({ mcpServers: {} }, null, 2);
}

/**
 * Validate raw JSON text pasted into the terminal `mcp.json` editor.
 * Accepts `{ "mcpServers": { ... } }` or a bare `{ "serverName": { ... } }` map.
 */
export function validateMcpJsonText(
  rawText: string,
): { valid: true; doc: McpJsonDocument } | { valid: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : 'Invalid JSON syntax',
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, error: 'Root must be a JSON object.' };
  }

  const obj = parsed as Record<string, unknown>;
  const rawMap =
    'mcpServers' in obj
      ? obj.mcpServers
      : obj;

  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) {
    return { valid: false, error: '"mcpServers" must be an object mapping server names to configs.' };
  }

  const mcpServers: Record<string, McpServerConfig> = {};
  for (const [name, cfg] of Object.entries(rawMap as Record<string, unknown>)) {
    if (!name.trim()) {
      return { valid: false, error: 'MCP server name cannot be empty.' };
    }
    if (!isValidServerConfig(cfg)) {
      return {
        valid: false,
        error: `Server "${name}" must specify either "command" (stdio) or "url" (streamable-http).`,
      };
    }
    mcpServers[name.trim()] = normalizeServerConfig(cfg as unknown as Record<string, unknown>);
  }

  return { valid: true, doc: { mcpServers } };
}

function createEmptyState(): CustomizationState {
  return {
    version: 1,
    customMarketplaces: [],
    installed: [],
  };
}

function syncMcpJsonIntoState(
  state: CustomizationState,
  mcpDoc: McpJsonDocument,
): CustomizationState {
  const knownServers = new Set<string>();
  const nextInstalled: InstalledPluginRecord[] = [];

  for (const rec of state.installed) {
    if (rec.kind === 'mcp' && rec.mcpServerNames.length > 0) {
      const remaining = rec.mcpServerNames.filter((n) => n in mcpDoc.mcpServers);
      if (remaining.length === 0) {
        continue;
      }
      for (const n of remaining) knownServers.add(n);
      const anyEnabled = remaining.some((n) => mcpDoc.mcpServers[n]?.disabled !== true);
      nextInstalled.push({
        ...rec,
        mcpServerNames: remaining,
        enabled: anyEnabled,
      });
    } else {
      for (const n of rec.mcpServerNames) {
        if (n in mcpDoc.mcpServers) knownServers.add(n);
      }
      nextInstalled.push(rec);
    }
  }

  for (const [serverName, cfg] of Object.entries(mcpDoc.mcpServers)) {
    if (knownServers.has(serverName)) continue;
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

export function loadCustomizations(): CustomizationState {
  const filePath = getCustomizationsPath();
  let state = createEmptyState();
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<CustomizationState>;
      state = {
        version: 1,
        customMarketplaces: Array.isArray(parsed.customMarketplaces)
          ? parsed.customMarketplaces
          : [],
        installed: Array.isArray(parsed.installed) ? parsed.installed : [],
      };
    }
  } catch {
    state = createEmptyState();
  }

  const mcpDoc = loadMcpJson();
  return syncMcpJsonIntoState(state, mcpDoc);
}

export function saveCustomizations(state: CustomizationState): CustomizationState {
  const filePath = getCustomizationsPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(state, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  return state;
}

export function getAllMarketplaces(state: CustomizationState): MarketplaceDefinition[] {
  const customDefs: MarketplaceDefinition[] = state.customMarketplaces.map((cm) => ({
    id: cm.id,
    name: cm.name,
    description: `Custom marketplace (${cm.source})`,
    sourceUrl: cm.source,
    isBuiltin: false,
    plugins: cm.plugins,
  }));
  return [...DEFAULT_MARKETPLACES, ...customDefs];
}

export function parseAndSaveRawMcpJson(rawText: string): {
  doc: McpJsonDocument;
  state: CustomizationState;
} {
  const checked = validateMcpJsonText(rawText);
  if (!checked.valid) {
    throw new Error(checked.error);
  }
  saveMcpJson(checked.doc);
  const synced = syncMcpJsonIntoState(loadCustomizations(), checked.doc);
  saveCustomizations(synced);
  return { doc: checked.doc, state: synced };
}

export function splitCommandArgs(rawArgs: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < rawArgs.length; i++) {
    const ch = rawArgs[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

export function parseKeyValuePairs(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!raw.trim()) return result;
  const parts = raw.split(/[,\n]+/);
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}

export function upsertMcpServer(
  serverName: string,
  config: McpServerConfig,
  sourceLabel = 'Custom MCP',
): CustomizationState {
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
  const record: InstalledPluginRecord = {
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
  const installed =
    idx >= 0
      ? state.installed.map((r, i) => (i === idx ? record : r))
      : [...state.installed, record];

  return saveCustomizations({ ...state, installed });
}

export function writeSkillFile(slug: string, content: string): string {
  const skillDir = path.join(getSkillsDir(), slug);
  fs.mkdirSync(skillDir, { recursive: true });
  const target = path.join(skillDir, 'SKILL.md');
  fs.writeFileSync(target, content, 'utf8');
  return target;
}

export function extractSkillMetadata(
  rawContent: string,
  fallbackName: string,
): { name: string; description: string } {
  const nameMatch = rawContent.match(/^name:\s*([^\r\n]+)/im);
  const descMatch = rawContent.match(/^description:\s*([^\r\n]+)/im);
  const headingMatch = rawContent.match(/^#\s+([^\r\n]+)/m);

  const name =
    (nameMatch?.[1] ?? headingMatch?.[1] ?? fallbackName)
      .trim()
      .replace(/^["']|["']$/g, '') || fallbackName;
  const description =
    (descMatch?.[1] ?? `Custom uploaded skill (${name})`)
      .trim()
      .replace(/^["']|["']$/g, '')
      .slice(0, 72);

  return { name, description };
}

/**
 * Accept ANY markdown/text skill file or directory containing SKILL.md (or first .md file),
 * install it into `~/.orthogonalis/skills/<slug>/SKILL.md`, and register in My plugins.
 */
export function installCustomSkillFromPath(inputPath: string): {
  record: InstalledPluginRecord;
  state: CustomizationState;
} {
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
    } else {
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
  const record: InstalledPluginRecord = {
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
  const installed =
    idx >= 0
      ? state.installed.map((r, i) => (i === idx ? record : r))
      : [...state.installed, record];

  const saved = saveCustomizations({ ...state, installed });
  return { record, state: saved };
}

export function installCustomSkillInline(params: {
  name: string;
  description: string;
  body: string;
}): { record: InstalledPluginRecord; state: CustomizationState } {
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
  const record: InstalledPluginRecord = {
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
  const installed =
    idx >= 0
      ? state.installed.map((r, i) => (i === idx ? record : r))
      : [...state.installed, record];

  const saved = saveCustomizations({ ...state, installed });
  return { record, state: saved };
}

function parseMarketplacePayload(
  raw: unknown,
  marketplaceId: string,
  marketplaceName: string,
): MarketplacePlugin[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === 'object') {
    const obj = raw as { plugins?: unknown; items?: unknown };
    if (Array.isArray(obj.plugins)) list = obj.plugins;
    else if (Array.isArray(obj.items)) list = obj.items;
  }

  const parsed: MarketplacePlugin[] = [];
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const name =
      typeof rec.name === 'string' && rec.name.trim()
        ? rec.name.trim()
        : `Plugin ${i + 1}`;
    const rawKind = typeof rec.kind === 'string' ? rec.kind.toLowerCase() : '';
    const kind: PluginKind =
      rawKind === 'mcp' || rawKind === 'skill' || rawKind === 'bundle'
        ? rawKind
        : rec.mcpServers
          ? 'mcp'
          : 'skill';
    const description =
      typeof rec.description === 'string' && rec.description.trim()
        ? rec.description.trim()
        : `${marketplaceName} ${kind}`;
    const id =
      typeof rec.id === 'string' && rec.id.trim()
        ? `${marketplaceId}:${rec.id.trim()}`
        : `${marketplaceId}:${slugifyName(name)}`;

    let mcpServers: Record<string, McpServerConfig> | undefined;
    if (rec.mcpServers && typeof rec.mcpServers === 'object' && !Array.isArray(rec.mcpServers)) {
      mcpServers = {};
      for (const [k, v] of Object.entries(rec.mcpServers as Record<string, unknown>)) {
        if (k.trim() && isValidServerConfig(v)) {
          mcpServers[k.trim()] = normalizeServerConfig(v as unknown as Record<string, unknown>);
        }
      }
      if (Object.keys(mcpServers).length === 0) mcpServers = undefined;
    }

    let skills: SkillPayload[] | undefined;
    if (Array.isArray(rec.skills)) {
      skills = rec.skills
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
        .map((s) => {
          const sName = typeof s.name === 'string' && s.name.trim() ? s.name.trim() : name;
          const sSlug = slugifyName(typeof s.slug === 'string' ? s.slug : sName);
          const sDesc =
            typeof s.description === 'string' ? s.description.trim() : description;
          const sContent =
            typeof s.content === 'string' && s.content.trim()
              ? s.content
              : `---\nname: ${sSlug}\ndescription: ${sDesc}\n---\n\n# ${sName}\n\n${sDesc}\n`;
          return { slug: sSlug, name: sName, description: sDesc, content: sContent };
        });
    } else if (kind === 'skill') {
      const sSlug = slugifyName(name);
      const sContent =
        typeof rec.content === 'string' && rec.content.trim()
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
export async function fetchAndAddCustomMarketplace(
  nameInput: string,
  sourceInput: string,
  timeoutMs = 15000,
): Promise<{ marketplace: CustomMarketplace; state: CustomizationState }> {
  const source = sourceInput.trim();
  if (!source) {
    throw new Error('Marketplace URL or local JSON path is required.');
  }

  let rawJson: unknown;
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
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new Error(`Marketplace fetch timed out after ${Math.round(timeoutMs / 1000)}s`);
      }
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      clearTimeout(timer);
    }
  } else {
    const resolved = path.resolve(expandTilde(source));
    if (!fs.existsSync(resolved)) {
      throw new Error(`Marketplace JSON file not found: ${resolved}`);
    }
    rawJson = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  }

  const manifestName =
    rawJson && typeof rawJson === 'object' && !Array.isArray(rawJson) && typeof (rawJson as { name?: unknown }).name === 'string'
      ? (rawJson as { name: string }).name.trim()
      : '';
  const name = nameInput.trim() || manifestName || path.basename(source, path.extname(source)) || 'Custom Marketplace';
  const id = `mkt:${slugifyName(name)}`;
  const plugins = parseMarketplacePayload(rawJson, id, name);
  if (plugins.length === 0) {
    throw new Error('Marketplace manifest contained 0 valid plugins.');
  }

  const marketplace: CustomMarketplace = {
    id,
    name,
    source,
    addedAt: new Date().toISOString(),
    plugins,
  };

  const state = loadCustomizations();
  const idx = state.customMarketplaces.findIndex((m) => m.id === id);
  const customMarketplaces =
    idx >= 0
      ? state.customMarketplaces.map((m, i) => (i === idx ? marketplace : m))
      : [...state.customMarketplaces, marketplace];

  const saved = saveCustomizations({ ...state, customMarketplaces });
  return { marketplace, state: saved };
}

export function installMarketplacePlugin(plugin: MarketplacePlugin): CustomizationState {
  const mcpNames: string[] = [];
  if (plugin.mcpServers && Object.keys(plugin.mcpServers).length > 0) {
    const doc = loadMcpJson();
    for (const [name, cfg] of Object.entries(plugin.mcpServers)) {
      doc.mcpServers[name] = { ...cfg };
      mcpNames.push(name);
    }
    saveMcpJson(doc);
  }

  const skillSlugs: string[] = [];
  if (plugin.skills && plugin.skills.length > 0) {
    for (const sk of plugin.skills) {
      const slug = slugifyName(sk.slug || sk.name);
      writeSkillFile(slug, sk.content);
      skillSlugs.push(slug);
    }
  }

  const state = loadCustomizations();
  const record: InstalledPluginRecord = {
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
  const installed =
    idx >= 0
      ? state.installed.map((r, i) => (i === idx ? record : r))
      : [...state.installed, record];

  return saveCustomizations({ ...state, installed });
}

export function toggleInstalledPlugin(id: string): CustomizationState {
  const state = loadCustomizations();
  const target = state.installed.find((r) => r.id === id);
  if (!target) return state;

  const nextEnabled = !target.enabled;
  if (target.mcpServerNames.length > 0) {
    const doc = loadMcpJson();
    for (const serverName of target.mcpServerNames) {
      const existing = doc.mcpServers[serverName];
      if (existing) {
        if (nextEnabled) {
          delete existing.disabled;
        } else {
          existing.disabled = true;
        }
      }
    }
    saveMcpJson(doc);
  }

  const installed = state.installed.map((r) =>
    r.id === id ? { ...r, enabled: nextEnabled } : r,
  );
  return saveCustomizations({ ...state, installed });
}

export function uninstallPlugin(id: string): CustomizationState {
  const state = loadCustomizations();
  const target = state.installed.find((r) => r.id === id);
  if (!target) return state;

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
        } catch {
          // ignore cleanup failure
        }
      }
    }
  }

  return saveCustomizations({ ...state, installed: remaining });
}

export function removeCustomMarketplace(marketplaceId: string): CustomizationState {
  const state = loadCustomizations();
  return saveCustomizations({
    ...state,
    customMarketplaces: state.customMarketplaces.filter((m) => m.id !== marketplaceId),
  });
}

/** Return all enabled installed skills so `/` slash commands expose them live. */
export function getEnabledInstalledSkills(): InstalledSkillSummary[] {
  const state = loadCustomizations();
  const out: InstalledSkillSummary[] = [];
  const seen = new Set<string>();

  for (const rec of state.installed) {
    if (!rec.enabled) continue;
    for (const slug of rec.skillSlugs) {
      if (seen.has(slug)) continue;
      const skillPath = path.join(getSkillsDir(), slug, 'SKILL.md');
      if (!fs.existsSync(skillPath)) continue;
      seen.add(slug);
      let name = rec.name;
      let description = rec.description;
      try {
        const raw = fs.readFileSync(skillPath, 'utf8').slice(0, 600);
        const meta = extractSkillMetadata(raw, rec.name);
        name = meta.name;
        description = meta.description;
      } catch {
        // keep record metadata
      }
      out.push({ slug, name, description, skillPath });
    }
  }

  return out;
}

/** Return only currently enabled MCP server configs from `~/.orthogonalis/mcp.json`. */
export function getEnabledMcpServers(): Record<string, McpServerConfig> {
  const doc = loadMcpJson();
  const enabled: Record<string, McpServerConfig> = {};
  for (const [name, cfg] of Object.entries(doc.mcpServers)) {
    if (cfg.disabled !== true) {
      enabled[name] = cfg;
    }
  }
  return enabled;
}
