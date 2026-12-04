import fs from 'node:fs';
import path from 'node:path';
import { cacheHitRate } from '../usage.js';
import { validateAgentRunState, } from './schema.js';
const SKIP_DIGEST_DIRS = new Set([
    '.git',
    '.agent',
    'node_modules',
    'dist',
    'refs',
    'target',
    '.venv',
    'venv',
    '__pycache__',
    '.next',
    'build',
    'coverage',
]);
const SYMBOL_EXTRACT_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.py', '.go', '.rs']);
export function getAgentRunsRoot(workspaceCwd) {
    return path.join(workspaceCwd, '.agent', 'runs');
}
export function getRunDir(workspaceCwd, runId) {
    const safeId = runId.replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.join(getAgentRunsRoot(workspaceCwd), safeId);
}
/**
 * Write a file atomically via temp file + fsync + rename.
 * Ensures Ctrl+C or crash never leaves a half-written JSON or Markdown file.
 */
export function writeFileAtomicSync(filePath, content) {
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
                        // brief retry for Windows file locks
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
                // ignore
            }
        }
        if (fs.existsSync(tmpPath)) {
            try {
                fs.unlinkSync(tmpPath);
            }
            catch {
                // ignore
            }
        }
    }
}
/**
 * If workspace is inside a git repo, ensure `.agent/` is excluded via `.git/info/exclude`
 * so we never dirty tracked `.gitignore` or pollute git status.
 */
export function ensureAgentDirIgnored(workspaceCwd) {
    const gitDir = path.join(workspaceCwd, '.git');
    if (!fs.existsSync(gitDir))
        return;
    try {
        const stat = fs.statSync(gitDir);
        if (!stat.isDirectory())
            return;
        const infoDir = path.join(gitDir, 'info');
        const excludePath = path.join(infoDir, 'exclude');
        fs.mkdirSync(infoDir, { recursive: true });
        const existing = fs.existsSync(excludePath)
            ? fs.readFileSync(excludePath, 'utf8')
            : '';
        const lines = existing.split(/\r?\n/).map((l) => l.trim());
        if (lines.includes('.agent/') || lines.includes('.agent'))
            return;
        const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
        writeFileAtomicSync(excludePath, `${existing}${prefix}.agent/\n`);
    }
    catch {
        // Non-fatal
    }
}
export function createRunDirectory(workspaceCwd, runId) {
    const runDir = getRunDir(workspaceCwd, runId);
    fs.mkdirSync(path.join(runDir, 'artifacts'), { recursive: true });
    fs.mkdirSync(path.join(runDir, 'snapshots'), { recursive: true });
    return runDir;
}
export function saveRunState(runDir, state) {
    const attempts = state.phases.flatMap((p) => p.attempt_history);
    const rejectionCategories = {};
    for (const a of attempts.filter((a) => a.verifier_verdict !== 'PASS')) {
        const categories = a.blocking_defects?.map((d) => d.category) ?? [
            !a.deterministic_passed ? a.summary?.startsWith('NO_OP_PHASE') ? 'NO_OP_PHASE' : 'deterministic' : a.verifier_verdict
        ];
        for (const category of categories)
            rejectionCategories[category] = (rejectionCategories[category] ?? 0) + 1;
    }
    const medium = state.telemetry.by_role.verifier_medium?.calls ?? 0;
    const high = state.telemetry.by_role.verifier_high?.calls ?? 0;
    const linesAdded = attempts.reduce((n, a) => n + (a.lines_added ?? 0), 0);
    const linesDeleted = attempts.reduce((n, a) => n + (a.lines_deleted ?? 0), 0);
    const stamped = {
        ...state,
        telemetry: { ...state.telemetry, health: {
                cacheHitRateByRole: Object.fromEntries(Object.entries(state.telemetry.by_role).map(([role, r]) => [role, cacheHitRate(r.input_tokens, r.cached_input_tokens)])),
                verifierMediumShare: medium + high ? medium / (medium + high) : 0,
                linesAdded, linesDeleted, churnRatio: (linesAdded + linesDeleted) / Math.max(1, Math.abs(linesAdded - linesDeleted)),
                deterministicBounceCount: attempts.filter((a) => !a.deterministic_passed).length +
                    (state.integration_verification.deterministic_bounce_count ?? 0),
                rejectionCategories,
            } },
        updated_at: new Date().toISOString(),
    };
    const check = validateAgentRunState(stamped);
    if (!check.ok) {
        throw new Error(`Refusing to persist invalid AgentRunState: ${check.errors.join('; ')}`);
    }
    writeFileAtomicSync(path.join(runDir, 'state.json'), JSON.stringify(stamped, null, 2) + '\n');
    return stamped;
}
export function loadRunState(runDir) {
    const statePath = path.join(runDir, 'state.json');
    if (!fs.existsSync(statePath))
        return null;
    try {
        const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        // Old v1 manifests did not distinguish audit phases from mutations.
        if (raw && typeof raw === 'object' && 'phases' in raw && Array.isArray(raw.phases)) {
            for (const phase of raw.phases) {
                if (phase && typeof phase === 'object' && phase.kind === undefined)
                    phase.kind = 'mutation';
            }
        }
        const check = validateAgentRunState(raw);
        return check.ok ? check.value : null;
    }
    catch {
        return null;
    }
}
export function listRunStates(workspaceCwd) {
    const root = getAgentRunsRoot(workspaceCwd);
    if (!fs.existsSync(root))
        return [];
    let entries;
    try {
        entries = fs.readdirSync(root, { withFileTypes: true });
    }
    catch {
        return [];
    }
    const states = [];
    for (const entry of entries) {
        if (!entry.isDirectory())
            continue;
        const loaded = loadRunState(path.join(root, entry.name));
        if (loaded)
            states.push(loaded);
    }
    states.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    return states;
}
export const NON_TERMINAL_FSM_STATES = new Set([
    'DISCOVERING',
    'CLASSIFYING_TIER',
    'PLANNING',
    'REVIEWING_PLAN',
    'AWAITING_USER_APPROVAL',
    'EXECUTING_PHASE',
    'VERIFYING_PHASE',
    'ESCALATED_TO_ORCHESTRATOR',
    'INTEGRATION_VERIFYING',
]);
/**
 * Return the most recent run in `.agent/runs/` that was interrupted mid-execution
 * (i.e. still in a non-terminal FSM state, NOT completed/aborted/failed/blocked).
 */
export function findLatestInterruptedRun(workspaceCwd) {
    const runs = listRunStates(workspaceCwd);
    for (const r of runs) {
        if (NON_TERMINAL_FSM_STATES.has(r.fsm_state)) {
            return r;
        }
    }
    return null;
}
export function saveContinuationCheckpoint(runDir, checkpoint) {
    try {
        writeFileAtomicSync(path.join(runDir, 'continuation.json'), JSON.stringify(checkpoint, null, 2) + '\n');
    }
    catch {
        // Non-fatal
    }
}
export function loadContinuationCheckpoint(runDir) {
    const cpPath = path.join(runDir, 'continuation.json');
    if (!fs.existsSync(cpPath))
        return null;
    try {
        const raw = JSON.parse(fs.readFileSync(cpPath, 'utf8'));
        if (!raw || typeof raw.lastAction !== 'string')
            return null;
        return {
            updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
            activeRole: typeof raw.activeRole === 'string' ? raw.activeRole : 'coder',
            phaseId: typeof raw.phaseId === 'string' ? raw.phaseId : null,
            lastAction: raw.lastAction,
            recentActions: Array.isArray(raw.recentActions)
                ? raw.recentActions.filter((x) => typeof x === 'string')
                : [],
            ...(typeof raw.sessionId === 'string' && raw.sessionId ? { sessionId: raw.sessionId } : {}),
        };
    }
    catch {
        return null;
    }
}
const MAX_CODER_CHECKPOINT_TOOL_CHARS = 8000;
/**
 * Trim a Coder session's LlmMessage array to at most `maxMessages` while preserving
 * the leading system prompt and never splitting an assistant(toolCalls) message from its tool results.
 */
export function trimCoderSessionMessages(messages, maxMessages = 40) {
    if (messages.length === 0)
        return [];
    const cap = Math.max(2, maxMessages);
    const normalized = messages.map((m) => {
        if (m.role === 'tool' && m.content.length > MAX_CODER_CHECKPOINT_TOOL_CHARS) {
            return {
                ...m,
                content: m.content.slice(0, MAX_CODER_CHECKPOINT_TOOL_CHARS) + '\n... [truncated on checkpoint]',
            };
        }
        return m;
    });
    const hasSystem = normalized[0]?.role === 'system';
    const bodyStart = hasSystem ? 1 : 0;
    let startIdx = Math.max(bodyStart, normalized.length - (cap - bodyStart));
    while (startIdx < normalized.length && normalized[startIdx].role === 'tool') {
        startIdx++;
    }
    let tail = normalized.slice(startIdx);
    while (tail.length > 0) {
        const last = tail[tail.length - 1];
        if (last.role === 'assistant' && last.toolCalls && last.toolCalls.length > 0) {
            tail = tail.slice(0, -1);
        }
        else {
            break;
        }
    }
    return hasSystem ? [normalized[0], ...tail] : tail;
}
export function saveCoderSessionMessages(runDir, phaseId, messages) {
    try {
        const safePhase = phaseId.replace(/[^a-zA-Z0-9._-]/g, '_');
        const trimmed = trimCoderSessionMessages(messages, 40);
        writeFileAtomicSync(path.join(runDir, `coder-session-${safePhase}.json`), JSON.stringify(trimmed, null, 2) + '\n');
    }
    catch {
        // Non-fatal
    }
}
export function loadCoderSessionMessages(runDir, phaseId) {
    const safePhase = phaseId.replace(/[^a-zA-Z0-9._-]/g, '_');
    const filePath = path.join(runDir, `coder-session-${safePhase}.json`);
    if (!fs.existsSync(filePath))
        return null;
    try {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (!Array.isArray(raw) || raw.length === 0)
            return null;
        const valid = raw.filter((item) => Boolean(item && typeof item === 'object' && typeof item.role === 'string'));
        return valid.length > 0 ? valid : null;
    }
    catch {
        return null;
    }
}
export function clearCoderSessionMessages(runDir, phaseId) {
    try {
        const safePhase = phaseId.replace(/[^a-zA-Z0-9._-]/g, '_');
        const filePath = path.join(runDir, `coder-session-${safePhase}.json`);
        if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
        }
    }
    catch {
        // Non-fatal
    }
}
export function writePlanMarkdown(runDir, state, planPayload) {
    const lines = [
        `# Execution Plan (${state.run_id})`,
        '',
        `- **Mode:** \`/${state.mode}\``,
        `- **Sizing Tier:** \`${planPayload.sizing_tier}\``,
        `- **Execution Strategy:** \`${planPayload.execution_strategy}\``,
        `- **Plan Version:** v${state.plan.version}`,
        '',
        '## User Goal',
        '',
        state.user_goal,
        '',
        '## Rationale',
        '',
        planPayload.rationale,
        '',
        '## Locked Phase 0 Contract Paths',
        '',
        ...(planPayload.locked_contract_paths.length > 0
            ? planPayload.locked_contract_paths.map((p) => `- \`${p}\``)
            : ['- (none)']),
        '',
        '## Phases',
        '',
    ];
    for (const ph of planPayload.phases) {
        lines.push(`### ${ph.phase_id}: ${ph.title}${ph.is_phase_zero ? ' (Phase 0)' : ''}`);
        lines.push('');
        lines.push(`- **Depends On:** ${ph.depends_on.length > 0 ? ph.depends_on.join(', ') : '(none)'}`);
        lines.push(`- **Kind:** ${ph.kind}`);
        lines.push(`- **Owned Paths:** ${ph.owned_paths.length > 0 ? ph.owned_paths.map((p) => `\`${p}\``).join(', ') : '(unrestricted)'}`);
        lines.push('');
        lines.push(ph.spec_summary);
        lines.push('');
        lines.push('**Acceptance Criteria:**');
        for (const c of ph.acceptance_criteria) {
            lines.push(`- [ ] ${c}`);
        }
        lines.push('');
        lines.push('**Deterministic Checks:**');
        if (ph.deterministic_checks.length > 0) {
            for (const cmd of ph.deterministic_checks) {
                lines.push(`- \`${cmd}\``);
            }
        }
        else {
            lines.push('- (none)');
        }
        lines.push('');
    }
    lines.push('## Integration Verification Checks');
    lines.push('');
    if (planPayload.integration_checks.length > 0) {
        for (const cmd of planPayload.integration_checks) {
            lines.push(`- \`${cmd}\``);
        }
    }
    else {
        lines.push('- (none)');
    }
    lines.push('');
    lines.push('## Open Assumptions');
    lines.push('');
    if (planPayload.open_assumptions.length > 0) {
        for (const a of planPayload.open_assumptions) {
            lines.push(`- ${a}`);
        }
    }
    else {
        lines.push('- (none)');
    }
    lines.push('');
    const planPath = path.join(runDir, 'PLAN.md');
    writeFileAtomicSync(planPath, lines.join('\n'));
    return planPath;
}
export function readPlanMarkdown(runDir) {
    const planPath = path.join(runDir, 'PLAN.md');
    if (!fs.existsSync(planPath))
        return '';
    try {
        return fs.readFileSync(planPath, 'utf8');
    }
    catch {
        return '';
    }
}
export function appendDecisionLog(runDir, deviation) {
    const decisionsPath = path.join(runDir, 'DECISIONS.md');
    const existing = fs.existsSync(decisionsPath)
        ? fs.readFileSync(decisionsPath, 'utf8')
        : '# Architectural Decisions & Deviations\n\n';
    const entry = [
        `## ${deviation.id} (${deviation.timestamp})${deviation.phase_id ? ` — Phase ${deviation.phase_id}` : ''}`,
        '',
        `- **Reason:** ${deviation.reason}`,
        `- **Resolution:** ${deviation.resolution}`,
        '',
    ].join('\n');
    writeFileAtomicSync(decisionsPath, existing + entry);
    return decisionsPath;
}
export function readDecisionsMarkdown(runDir) {
    const decisionsPath = path.join(runDir, 'DECISIONS.md');
    if (!fs.existsSync(decisionsPath))
        return '';
    try {
        return fs.readFileSync(decisionsPath, 'utf8');
    }
    catch {
        return '';
    }
}
export function writeJsonArtifact(workspaceCwd, runDir, name, payload) {
    const safeName = name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const absPath = path.join(runDir, 'artifacts', `${safeName}.json`);
    writeFileAtomicSync(absPath, JSON.stringify(payload, null, 2) + '\n');
    return path.relative(workspaceCwd, absPath).replace(/\\/g, '/');
}
export function readArtifactText(workspaceCwd, relOrAbsPath) {
    const abs = path.isAbsolute(relOrAbsPath)
        ? relOrAbsPath
        : path.resolve(workspaceCwd, relOrAbsPath);
    if (!fs.existsSync(abs))
        return '';
    try {
        return fs.readFileSync(abs, 'utf8');
    }
    catch {
        return '';
    }
}
function extractTopLevelSymbols(content) {
    const symbols = [];
    const patterns = [
        /^\s*export\s+(?:async\s+)?(?:function|class|interface|type|enum|const)\s+([A-Za-z0-9_$]+)/gm,
        /^\s*(?:async\s+)?def\s+([A-Za-z0-9_]+)/gm,
        /^\s*class\s+([A-Za-z0-9_]+)/gm,
        /^\s*pub\s+(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z0-9_]+)/gm,
        /^\s*func\s+(?:\([^)]+\)\s*)?([A-Z][A-Za-z0-9_]*)/gm,
    ];
    for (const pat of patterns) {
        let m;
        while ((m = pat.exec(content)) !== null) {
            if (m[1] && !symbols.includes(m[1])) {
                symbols.push(m[1]);
                if (symbols.length >= 10)
                    return symbols;
            }
        }
    }
    return symbols;
}
/**
 * Deterministically scan workspace files and exported symbols, writing
 * `workspace-tree.txt` inside `runDir` and returning a compact digest string.
 */
export function generateWorkspaceTreeDigest(workspaceCwd, runDir, maxFiles = 200) {
    const lines = [];
    const walk = (dir) => {
        if (lines.length >= maxFiles)
            return;
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        }
        catch {
            return;
        }
        for (const entry of entries) {
            if (lines.length >= maxFiles)
                break;
            const lowerName = entry.name.toLowerCase();
            if (SKIP_DIGEST_DIRS.has(entry.name) ||
                lowerName.endsWith('.egg-info') ||
                lowerName.endsWith('.dist-info')) {
                continue;
            }
            const abs = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(abs);
            }
            else if (entry.isFile()) {
                const rel = path.relative(workspaceCwd, abs).replace(/\\/g, '/');
                const ext = path.extname(entry.name).toLowerCase();
                let symNote = '';
                if (SYMBOL_EXTRACT_EXTS.has(ext)) {
                    try {
                        const stat = fs.statSync(abs);
                        if (stat.size <= 64 * 1024) {
                            const syms = extractTopLevelSymbols(fs.readFileSync(abs, 'utf8'));
                            if (syms.length > 0) {
                                symNote = ` [${syms.join(', ')}]`;
                            }
                        }
                    }
                    catch {
                        // ignore unreadable file
                    }
                }
                lines.push(`${rel}${symNote}`);
            }
        }
    };
    walk(workspaceCwd);
    const digest = lines.length > 0
        ? lines.join('\n')
        : '(empty workspace — greenfield directory)';
    const outPath = path.join(runDir, 'workspace-tree.txt');
    writeFileAtomicSync(outPath, digest + '\n');
    return {
        path: path.relative(workspaceCwd, outPath).replace(/\\/g, '/'),
        digest,
    };
}
