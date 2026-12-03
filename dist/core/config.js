import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ALL_EFFORT_LEVELS } from './effort.js';
const VALID_EFFORTS = new Set(ALL_EFFORT_LEVELS);
const VALID_PERMISSION_TIERS = new Set([
    'request-review',
    'automatic',
    'full-autonomy',
]);
const MAX_RECENT_WORKSPACES = 6;
export function createDefaultPermissionConfig() {
    return {
        tier: 'request-review',
        classifierModelKey: null,
        allowRules: [],
        denyRules: [],
    };
}
export function createDefaultOrchestratorModelBindings() {
    return {
        orchestrator: null,
        plan_reviewer: null,
        explorer: null,
        researcher: null,
        coder: null,
        verifier_medium: null,
        verifier_high: null,
    };
}
export function createDefaultPlanModelBindings() {
    return {
        planner: null,
        executor: null,
        explorer: null,
        verifier: null,
    };
}
export function createDefaultModeModelBindingsConfig() {
    return {
        orchestrator: { models: createDefaultOrchestratorModelBindings() },
        plan: { models: createDefaultPlanModelBindings() },
    };
}
export function getConfigPath() {
    const override = process.env.ORTHOGON_CONFIG_PATH?.trim();
    if (override)
        return path.resolve(override);
    return path.join(os.homedir(), '.orthogonalis', 'config.json');
}
export function createEmptyConfig() {
    return {
        version: 1,
        activeModelKey: null,
        effort: 'auto',
        providers: [],
        recentWorkspaces: [],
        modelOverrides: {},
        permissions: createDefaultPermissionConfig(),
        modes: createDefaultModeModelBindingsConfig(),
    };
}
export function makeModelKey(providerId, modelId) {
    return `${providerId}::${modelId}`;
}
/** Return the exact union of models selected by the user across `/configure`. */
export function getAllSelectedModels(config) {
    const refs = [];
    const seen = new Set();
    for (const provider of config.providers) {
        for (const rawModelId of provider.selectedModels) {
            const modelId = rawModelId.trim();
            if (!modelId)
                continue;
            const key = makeModelKey(provider.id, modelId);
            if (seen.has(key))
                continue;
            seen.add(key);
            refs.push({
                key,
                providerId: provider.id,
                providerName: provider.name,
                modelId,
            });
        }
    }
    return refs;
}
function reconcileActiveModel(config) {
    const all = getAllSelectedModels(config);
    if (all.length === 0) {
        return { ...config, activeModelKey: null };
    }
    const stillValid = config.activeModelKey !== null &&
        all.some((m) => m.key === config.activeModelKey);
    return {
        ...config,
        activeModelKey: stillValid ? config.activeModelKey : all[0].key,
    };
}
/** Return the currently active model, or null if no models are selected. */
export function getActiveModel(config) {
    const all = getAllSelectedModels(config);
    if (all.length === 0)
        return null;
    if (config.activeModelKey) {
        const found = all.find((m) => m.key === config.activeModelKey);
        if (found)
            return found;
    }
    return all[0];
}
function parseRecentWorkspaces(raw) {
    if (!Array.isArray(raw))
        return [];
    const entries = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object')
            continue;
        const obj = item;
        if (obj.kind === 'local' && typeof obj.path === 'string' && obj.path.trim()) {
            entries.push({ kind: 'local', path: obj.path });
        }
        else if (obj.kind === 'ssh' &&
            typeof obj.label === 'string' &&
            obj.target &&
            typeof obj.target.host === 'string') {
            entries.push({
                kind: 'ssh',
                label: obj.label,
                target: {
                    user: typeof obj.target.user === 'string' ? obj.target.user : 'user',
                    host: obj.target.host,
                    port: typeof obj.target.port === 'number' ? obj.target.port : 22,
                    remotePath: typeof obj.target.remotePath === 'string' ? obj.target.remotePath : '~',
                    authMethod: obj.target.authMethod ?? 'agent',
                    identityFile: typeof obj.target.identityFile === 'string' ? obj.target.identityFile : undefined,
                },
            });
        }
    }
    return entries.slice(0, MAX_RECENT_WORKSPACES);
}
function parsePermissionConfig(raw) {
    const defaults = createDefaultPermissionConfig();
    if (!raw || typeof raw !== 'object')
        return defaults;
    const obj = raw;
    const tier = typeof obj.tier === 'string' && VALID_PERMISSION_TIERS.has(obj.tier)
        ? obj.tier
        : defaults.tier;
    const classifierModelKey = typeof obj.classifierModelKey === 'string' && obj.classifierModelKey.trim()
        ? obj.classifierModelKey.trim()
        : null;
    const cleanList = (val) => Array.isArray(val)
        ? Array.from(new Set(val
            .filter((r) => typeof r === 'string')
            .map((r) => r.trim())
            .filter(Boolean)))
        : [];
    const sandboxMode = obj.sandboxMode === 'auto' || obj.sandboxMode === 'docker' || obj.sandboxMode === 'off'
        ? obj.sandboxMode
        : undefined;
    return {
        tier,
        classifierModelKey,
        allowRules: cleanList(obj.allowRules),
        denyRules: cleanList(obj.denyRules),
        ...(sandboxMode ? { sandboxMode } : {}),
    };
}
function cleanModelAlias(val) {
    if (typeof val !== 'string')
        return null;
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : null;
}
export function parseModeModelBindingsConfig(raw) {
    const defaults = createDefaultModeModelBindingsConfig();
    if (!raw || typeof raw !== 'object')
        return defaults;
    const obj = raw;
    const orchRaw = obj.orchestrator && typeof obj.orchestrator === 'object' && obj.orchestrator.models && typeof obj.orchestrator.models === 'object'
        ? obj.orchestrator.models
        : {};
    const planRaw = obj.plan && typeof obj.plan === 'object' && obj.plan.models && typeof obj.plan.models === 'object'
        ? obj.plan.models
        : {};
    return {
        orchestrator: {
            models: {
                orchestrator: cleanModelAlias(orchRaw.orchestrator),
                plan_reviewer: cleanModelAlias(orchRaw.plan_reviewer),
                explorer: cleanModelAlias(orchRaw.explorer),
                researcher: cleanModelAlias(orchRaw.researcher),
                coder: cleanModelAlias(orchRaw.coder),
                verifier_medium: cleanModelAlias(orchRaw.verifier_medium),
                verifier_high: cleanModelAlias(orchRaw.verifier_high),
            },
        },
        plan: {
            models: {
                planner: cleanModelAlias(planRaw.planner),
                executor: cleanModelAlias(planRaw.executor),
                explorer: cleanModelAlias(planRaw.explorer),
                verifier: cleanModelAlias(planRaw.verifier),
            },
        },
    };
}
/** Load persisted Orthogonalis config from disk, returning empty defaults if absent/invalid. */
export function loadConfig() {
    const filePath = getConfigPath();
    try {
        if (!fs.existsSync(filePath)) {
            return createEmptyConfig();
        }
        const raw = fs.readFileSync(filePath, 'utf8');
        const parsed = JSON.parse(raw);
        const providers = Array.isArray(parsed.providers)
            ? parsed.providers
                .filter((p) => Boolean(p && typeof p.id === 'string' && typeof p.name === 'string'))
                .map((p) => ({
                id: p.id,
                kind: p.kind ?? 'custom',
                name: p.name,
                baseUrl: typeof p.baseUrl === 'string' ? p.baseUrl : '',
                apiKey: typeof p.apiKey === 'string' ? p.apiKey : '',
                selectedModels: Array.isArray(p.selectedModels)
                    ? Array.from(new Set(p.selectedModels.filter((m) => typeof m === 'string' && m.trim().length > 0)))
                    : [],
                ...(p.modelMetadata && typeof p.modelMetadata === 'object'
                    ? { modelMetadata: p.modelMetadata }
                    : {}),
            }))
            : [];
        const effort = typeof parsed.effort === 'string' && VALID_EFFORTS.has(parsed.effort)
            ? parsed.effort
            : 'auto';
        const modelOverrides = {};
        if (parsed.modelOverrides && typeof parsed.modelOverrides === 'object') {
            for (const [k, v] of Object.entries(parsed.modelOverrides)) {
                if (!v || typeof v !== 'object')
                    continue;
                const ov = v;
                if (typeof ov.inputPerMtok === 'number' && typeof ov.outputPerMtok === 'number') {
                    modelOverrides[k] = {
                        inputPerMtok: ov.inputPerMtok,
                        outputPerMtok: ov.outputPerMtok,
                        ...(typeof ov.cacheReadPerMtok === 'number'
                            ? { cacheReadPerMtok: ov.cacheReadPerMtok }
                            : {}),
                        ...(typeof ov.cacheWritePerMtok === 'number'
                            ? { cacheWritePerMtok: ov.cacheWritePerMtok }
                            : {}),
                        ...(typeof ov.contextWindow === 'number' && ov.contextWindow > 0
                            ? { contextWindow: ov.contextWindow }
                            : {}),
                    };
                }
            }
        }
        return reconcileActiveModel({
            version: 1,
            activeModelKey: typeof parsed.activeModelKey === 'string' ? parsed.activeModelKey : null,
            effort,
            providers,
            recentWorkspaces: parseRecentWorkspaces(parsed.recentWorkspaces),
            modelOverrides,
            permissions: parsePermissionConfig(parsed.permissions),
            modes: parseModeModelBindingsConfig(parsed.modes),
            ...(parsed.copyFullResponse === true ? { copyFullResponse: true } : {}),
        });
    }
    catch {
        return createEmptyConfig();
    }
}
function writeFileAtomicSync(filePath, content) {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    let fd = null;
    try {
        fd = fs.openSync(tmpPath, 'w', 0o600);
        fs.writeFileSync(fd, content, 'utf8');
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = null;
        let lastErr;
        for (let attempt = 0; attempt < 4; attempt++) {
            try {
                fs.renameSync(tmpPath, filePath);
                lastErr = null;
                break;
            }
            catch (err) {
                lastErr = err;
                const code = err?.code;
                if (code === 'EPERM' || code === 'EACCES') {
                    const waitUntil = Date.now() + 15 * (attempt + 1);
                    while (Date.now() < waitUntil) {
                        // brief synchronous backoff for Windows file-indexer / AV locks
                    }
                    continue;
                }
                throw err;
            }
        }
        if (lastErr)
            throw lastErr;
    }
    finally {
        if (fd !== null) {
            try {
                fs.closeSync(fd);
            }
            catch {
                // ignore close cleanup error
            }
        }
        if (fs.existsSync(tmpPath)) {
            try {
                fs.unlinkSync(tmpPath);
            }
            catch {
                // ignore temp cleanup error
            }
        }
    }
}
/** Persist Orthogonalis config atomically to disk with owner-only permissions. */
export function saveConfig(config) {
    const normalized = reconcileActiveModel({
        ...config,
        modes: parseModeModelBindingsConfig(config.modes),
    });
    const filePath = getConfigPath();
    writeFileAtomicSync(filePath, JSON.stringify(normalized, null, 2) + '\n');
    return normalized;
}
/** Insert or replace a provider's configuration and reconcile the active model. */
export function upsertProviderConfig(config, provider) {
    const dedupedModels = Array.from(new Set(provider.selectedModels.map((m) => m.trim()).filter(Boolean)));
    const nextProvider = {
        ...provider,
        selectedModels: dedupedModels,
    };
    const existingIdx = config.providers.findIndex((p) => p.id === provider.id);
    const providers = existingIdx >= 0
        ? config.providers.map((p, idx) => (idx === existingIdx ? nextProvider : p))
        : [...config.providers, nextProvider];
    return reconcileActiveModel({
        ...config,
        providers,
    });
}
/** Set the active model key if it exists among selected models. */
export function setActiveModel(config, modelKey) {
    const all = getAllSelectedModels(config);
    if (!all.some((m) => m.key === modelKey)) {
        return reconcileActiveModel(config);
    }
    return {
        ...config,
        activeModelKey: modelKey,
    };
}
/** Update the persisted reasoning effort level. */
export function setEffortLevel(config, effort) {
    return {
        ...config,
        effort,
    };
}
function recentKey(entry) {
    if (entry.kind === 'local') {
        return `local:${path.resolve(entry.path).toLowerCase()}`;
    }
    return `ssh:${entry.target.user}@${entry.target.host}:${entry.target.port}:${entry.target.remotePath}`;
}
/** Prepend a workspace entry to `recentWorkspaces`, deduplicating and capping at 6. */
export function addRecentWorkspace(config, entry) {
    const key = recentKey(entry);
    const filtered = config.recentWorkspaces.filter((r) => recentKey(r) !== key);
    return {
        ...config,
        recentWorkspaces: [entry, ...filtered].slice(0, MAX_RECENT_WORKSPACES),
    };
}
/** Save a manual $/Mtok and/or context window override for a model key or ID. */
export function setModelOverride(config, modelKeyOrId, override) {
    return {
        ...config,
        modelOverrides: {
            ...config.modelOverrides,
            [modelKeyOrId]: override,
        },
    };
}
/** Remove a manual pricing/context override for a model key or ID. */
export function removeModelOverride(config, modelKeyOrId) {
    if (!(modelKeyOrId in config.modelOverrides))
        return config;
    const next = { ...config.modelOverrides };
    delete next[modelKeyOrId];
    return {
        ...config,
        modelOverrides: next,
    };
}
/** Set the active `/permissions` autonomy tier. */
export function setPermissionTier(config, tier) {
    return {
        ...config,
        permissions: {
            ...config.permissions,
            tier,
        },
    };
}
/** Set the classifier model key (`null` uses the active model). */
export function setClassifierModelKey(config, classifierModelKey) {
    return {
        ...config,
        permissions: {
            ...config.permissions,
            classifierModelKey,
        },
    };
}
/** Add a `<tool>` or `<tool>:<glob>` allow rule to config.permissions. */
export function addPermissionAllowRule(config, rule) {
    const clean = rule.trim();
    if (!clean)
        return config;
    if (config.permissions.allowRules.includes(clean))
        return config;
    return {
        ...config,
        permissions: {
            ...config.permissions,
            allowRules: [...config.permissions.allowRules, clean],
        },
    };
}
/** Add a `<tool>` or `<tool>:<glob>` deny rule to config.permissions. */
export function addPermissionDenyRule(config, rule) {
    const clean = rule.trim();
    if (!clean)
        return config;
    if (config.permissions.denyRules.includes(clean))
        return config;
    return {
        ...config,
        permissions: {
            ...config.permissions,
            denyRules: [...config.permissions.denyRules, clean],
        },
    };
}
/** Remove a rule from either allowRules or denyRules. */
export function removePermissionRule(config, kind, rule) {
    if (kind === 'allow') {
        return {
            ...config,
            permissions: {
                ...config.permissions,
                allowRules: config.permissions.allowRules.filter((r) => r !== rule),
            },
        };
    }
    return {
        ...config,
        permissions: {
            ...config.permissions,
            denyRules: config.permissions.denyRules.filter((r) => r !== rule),
        },
    };
}
/** Update shell sandbox mode in config.permissions. */
export function setSandboxMode(config, sandboxMode) {
    return {
        ...config,
        permissions: {
            ...config.permissions,
            sandboxMode,
        },
    };
}
/** Toggle whether `/copy` skips the code-block picker and always copies the full response. */
export function setCopyFullResponse(config, copyFullResponse) {
    if (!copyFullResponse) {
        const next = { ...config };
        delete next.copyFullResponse;
        return next;
    }
    return {
        ...config,
        copyFullResponse: true,
    };
}
/** Update ONLY `/orchestrator` model bindings without mutating `/plan` bindings. */
export function setOrchestratorModelBindings(config, models) {
    const existing = parseModeModelBindingsConfig(config.modes);
    return {
        ...config,
        modes: {
            orchestrator: {
                models: {
                    orchestrator: cleanModelAlias(models.orchestrator),
                    plan_reviewer: cleanModelAlias(models.plan_reviewer),
                    explorer: cleanModelAlias(models.explorer),
                    researcher: cleanModelAlias(models.researcher),
                    coder: cleanModelAlias(models.coder),
                    verifier_medium: cleanModelAlias(models.verifier_medium),
                    verifier_high: cleanModelAlias(models.verifier_high),
                },
            },
            plan: {
                models: { ...existing.plan.models },
            },
        },
    };
}
/** Update ONLY `/plan` model bindings without mutating `/orchestrator` bindings. */
export function setPlanModelBindings(config, models) {
    const existing = parseModeModelBindingsConfig(config.modes);
    return {
        ...config,
        modes: {
            orchestrator: {
                models: { ...existing.orchestrator.models },
            },
            plan: {
                models: {
                    planner: cleanModelAlias(models.planner),
                    executor: cleanModelAlias(models.executor),
                    explorer: cleanModelAlias(models.explorer),
                    verifier: cleanModelAlias(models.verifier),
                },
            },
        },
    };
}
