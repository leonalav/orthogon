import { execFile, spawn } from 'node:child_process';
import { partitionToolCalls } from '../agent.js';
import { ProviderBudgetExceededError, ProviderStreamError, runInjectedProviderAttempt, streamChatCompletion, } from '../llm.js';
import { resolveModelPricing } from '../pricing.js';
import { buildConversationReadEvidence } from '../tools/fileState.js';
import { repairAndValidateToolCall } from '../tools/inputRepair.js';
import { finalizeToolOutput } from '../tools/output.js';
import { ToolRegistry } from '../tools/registry.js';
import { isToolConcurrencySafe, } from '../tools/types.js';
import { editTool, globTool, grepTool, lspTool, patchTool, readTool, shellTool, taskOutputTool, taskStopTool, webfetchTool, websearchTool, writeTool, } from '../tools/builtin/index.js';
import { calculateTurnCostUsd } from '../usage.js';
import { compactRoleMessages } from '../compaction.js';
import { ROLE_TURN_CAPS } from './circuitBreaker.js';
import { validateOrchestratorDecision, validateCoderPassOverPayload, validateEscalateBlockerPayload, validateOrchestratorPlanPayload, } from './schema.js';
/** Error carrying the exact agent role that stopped so callers can pause and resume it deterministically. */
export class RoleExecutionError extends Error {
    role;
    retryable;
    causeMessage;
    constructor(role, causeMessage, retryable) {
        super(causeMessage);
        this.name = 'RoleExecutionError';
        this.role = role;
        this.retryable = retryable;
        this.causeMessage = causeMessage;
    }
}
export function isRetryableRoleError(err) {
    if (err instanceof ProviderBudgetExceededError)
        return false;
    if (err instanceof ProviderStreamError && err.retryable)
        return true;
    const msg = err instanceof Error ? err.message : String(err);
    return /upstream_error|overloaded_error|rate[_\s-]*limit|too many requests|server_error|internal_error|service_unavailable|temporarily unavailable|try again|timed?\s*out|econnreset|etimedout|fetch failed|socket|terminated|bad gateway|gateway timeout|finish_reason=error|finishReason=ERROR|\b(429|500|502|503|504|529)\b/i.test(msg);
}
function killProcessTree(pid) {
    if (!Number.isFinite(pid) || pid <= 0)
        return;
    if (process.platform === 'win32') {
        try {
            execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => {
                // ignore cleanup errors
            });
        }
        catch {
            // ignore
        }
        return;
    }
    try {
        process.kill(-pid, 'SIGKILL');
    }
    catch {
        try {
            process.kill(pid, 'SIGKILL');
        }
        catch {
            // ignore
        }
    }
}
export async function runDeterministicChecks(commands, workspaceCwd, signal, timeoutMs = 300_000, exact) {
    const results = [];
    for (const rawCmd of commands) {
        const command = rawCmd.trim();
        if (!command)
            continue;
        if (signal.aborted) {
            results.push({
                command,
                exitCode: 130,
                stdout: '',
                stderr: 'Aborted before check ran',
                durationMs: 0,
                passed: false,
                aborted: true,
            });
            break;
        }
        const start = Date.now();
        const out = await new Promise((resolve) => {
            const shellExe = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh';
            const shellArgs = process.platform === 'win32'
                ? ['-NoProfile', '-NonInteractive', '-Command', command]
                : ['-c', command];
            const child = spawn(exact?.executable ?? shellExe, exact ? [...exact.args] : shellArgs, {
                cwd: workspaceCwd,
                env: exact?.env,
                detached: process.platform !== 'win32',
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            let stdout = '';
            let stderr = '';
            const boundedAppend = (current, chunk) => {
                const joined = current + chunk.toString('utf8');
                return joined.length <= 256_000 ? joined : joined.slice(0, 128_000) + '\n[stream middle omitted]\n' + joined.slice(-128_000);
            };
            let settled = false;
            let aborted = false;
            const finish = (exitCode) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                signal.removeEventListener('abort', onAbort);
                resolve({
                    command,
                    exitCode,
                    stdout: finalizeToolOutput({ toolName: 'shell', callId: `gate_${start}_stdout`, sessionId: 'deterministic',
                        output: stdout, maxChars: 8000, maxLines: 120, mode: 'head-tail' }).content,
                    stderr: finalizeToolOutput({ toolName: 'shell', callId: `gate_${start}_stderr`, sessionId: 'deterministic',
                        output: stderr, maxChars: 8000, maxLines: 120, mode: 'head-tail' }).content,
                    durationMs: Date.now() - start,
                    passed: !aborted && exitCode === 0,
                    aborted,
                });
            };
            const onAbort = () => {
                aborted = true;
                if (child.pid)
                    killProcessTree(child.pid);
                finish(130);
            };
            const timer = setTimeout(() => {
                stderr += `\n[Timed out after ${timeoutMs}ms]`;
                if (child.pid)
                    killProcessTree(child.pid);
                finish(124);
            }, timeoutMs);
            signal.addEventListener('abort', onAbort, { once: true });
            child.stdout?.on('data', (chunk) => {
                stdout = boundedAppend(stdout, chunk);
            });
            child.stderr?.on('data', (chunk) => {
                stderr = boundedAppend(stderr, chunk);
            });
            child.on('error', (err) => {
                stderr += `\n${err.message}`;
                finish(1);
            });
            child.on('close', (code) => {
                finish(code ?? 1);
            });
        });
        results.push(out);
        if (out.aborted)
            break;
    }
    return results;
}
/** Explorer: strictly read-only codebase inspection tools. */
export function createExplorerRegistry() {
    return new ToolRegistry()
        .register(readTool)
        .register(globTool)
        .register(grepTool)
        .register(lspTool);
}
/** Researcher: read-only workspace inspection + external web lookup tools. */
export function createResearcherRegistry() {
    return new ToolRegistry()
        .register(webfetchTool)
        .register(websearchTool)
        .register(readTool)
        .register(globTool)
        .register(grepTool);
}
/** Verifier: strictly read-only inspection tools (no write, no shell). */
export function createVerifierRegistry() {
    return new ToolRegistry()
        .register(readTool)
        .register(globTool)
        .register(grepTool)
        .register(lspTool);
}
/** Plan Reviewer: targeted inspection only. No shell, writes or extra discovery agents. */
export function createPlanReviewerRegistry() {
    return new ToolRegistry().register(readTool);
}
/** Orchestrator / Planner: read-only spot-check + delegation + submit_plan (NO write tools). */
export function createOrchestratorRegistry(handlers) {
    const reg = new ToolRegistry()
        .register(readTool)
        .register(globTool)
        .register(grepTool)
        .register(lspTool);
    if (handlers.onDispatchExplorer) {
        const dispatchExplorer = {
            name: 'dispatch_explorer',
            description: 'Delegate targeted codebase discovery to the read-only Explorer agent.',
            activityKind: 'search',
            isReadOnly: () => true,
            inputSchema: {
                type: 'object',
                additionalProperties: false,
                required: ['query'],
                properties: {
                    query: { type: 'string', description: 'Specific architectural/file question to answer.' },
                },
            },
            execute: async (input) => {
                const query = String(input.query ?? '').trim();
                const report = await handlers.onDispatchExplorer(query);
                return {
                    output: report,
                    activityTitle: 'Codebase discovery completed',
                };
            },
        };
        reg.register(dispatchExplorer);
    }
    if (handlers.onDispatchResearcher) {
        const dispatchResearcher = {
            name: 'dispatch_researcher',
            description: 'Delegate package/API verification to the Researcher agent.',
            activityKind: 'search',
            isReadOnly: () => true,
            inputSchema: {
                type: 'object',
                additionalProperties: false,
                required: ['topic'],
                properties: {
                    topic: { type: 'string', description: 'Libraries, versions, or APIs to verify.' },
                },
            },
            execute: async (input) => {
                const topic = String(input.topic ?? '').trim();
                const report = await handlers.onDispatchResearcher(topic);
                return {
                    output: report,
                    activityTitle: 'Dependency & API research completed',
                };
            },
        };
        reg.register(dispatchResearcher);
    }
    const submitPlan = {
        name: 'submit_plan',
        description: 'Submit the validated OrchestratorPlanPayload JSON for review/execution.',
        activityKind: 'thinking',
        isReadOnly: () => true,
        inputSchema: {
            type: 'object',
            required: [
                'sizing_tier',
                'execution_strategy',
                'rationale',
                'locked_contract_paths',
                'phases',
                'integration_checks',
                'open_assumptions',
            ],
            properties: {
                sizing_tier: { type: 'string', enum: ['small', 'medium', 'large'] },
                execution_strategy: { type: 'string', enum: ['per_phase', 'per_plan'] },
                rationale: { type: 'string' },
                locked_contract_paths: { type: 'array', items: { type: 'string' } },
                phases: { type: 'array', items: { type: 'object', required: ['kind'],
                        properties: { kind: { type: 'string', enum: ['mutation', 'read_only'] } } } },
                scaffolded_paths: { type: 'array', items: { type: 'object', required: ['path', 'owner_phase_id'],
                        properties: { path: { type: 'string' }, owner_phase_id: { type: 'string' } } } },
                authorized_test_edits: { type: 'array', items: { type: 'string' } },
                integration_checks: { type: 'array', items: { type: 'string' } },
                open_assumptions: { type: 'array', items: { type: 'string' } },
            },
        },
        execute: async (input) => {
            const check = validateOrchestratorPlanPayload(input, {
                allowUnlockedPaths: handlers.allowUnlockedPaths,
                workspaceRoot: handlers.workspaceRoot,
            });
            if (!check.ok) {
                return {
                    output: `Invalid plan payload: ${check.errors.join('; ')}`,
                    isError: true,
                    activityTitle: 'Execution plan validation failed',
                };
            }
            handlers.onSubmitPlan(check.value);
            return {
                output: 'Plan accepted by harness.',
                activityTitle: `Submitted ${check.value.phases.length}-phase plan (${check.value.sizing_tier})`,
            };
        },
    };
    reg.register(submitPlan);
    if (handlers.onDecision)
        reg.register({
            name: 'submit_decision', description: 'Choose retry_phase, replan, or halt immediately for required owner input.',
            activityKind: 'thinking', isReadOnly: () => true,
            inputSchema: { type: 'object', required: ['nextAction'], properties: {
                    nextAction: { type: 'string', enum: ['retry_phase', 'replan', 'block_needs_user'] },
                    userQuestion: { type: 'string' }, missingInputs: { type: 'array', items: { type: 'string' } },
                    plan: { type: 'object' },
                } },
            execute: async (input) => {
                const checked = validateOrchestratorDecision(input, { allowUnlockedPaths: handlers.allowUnlockedPaths, workspaceRoot: handlers.workspaceRoot });
                if (!checked.ok)
                    return { output: checked.errors.join('; '), isError: true, activityTitle: 'Invalid decision' };
                handlers.onDecision(checked.value);
                return { output: 'Decision accepted by harness.', activityTitle: 'Submitted orchestration decision' };
            },
        });
    return reg;
}
/** Coder / Executor: full read/write/shell tools + pass_over + escalate_blocker. */
export function createCoderRegistry(handlers) {
    const authoritative = new Set(handlers.authoritativeChecks?.map((command) => command.trim()));
    const coderShell = authoritative.size === 0 ? shellTool : {
        ...shellTool,
        description: shellTool.description + ' Use for focused diagnostics only. Configured authoritative checks run after pass_over.',
        validateInput: (input, ctx) => authoritative.has(String(input.command ?? '').trim())
            ? 'The harness owns this exact check and runs it after pass_over. Use a different focused diagnostic or hand off the change.'
            : shellTool.validateInput?.(input, ctx) ?? null,
    };
    const passOverTool = {
        name: 'pass_over',
        description: 'Hand off completed edits to the harness, which runs the authoritative deterministic checks before independent verification.',
        activityKind: 'thinking',
        isReadOnly: () => false,
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['implemented_criteria', 'commands_run', 'notes_for_verifier'],
            properties: {
                implemented_criteria: { type: 'object' },
                commands_run: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            command: { type: 'string' },
                            exit_code: { type: 'number' },
                        },
                    },
                },
                notes_for_verifier: { type: 'string' },
            },
        },
        execute: async (input) => {
            const check = validateCoderPassOverPayload(input);
            if (!check.ok) {
                return {
                    output: `Invalid handoff payload: ${check.errors.join('; ')}`,
                    isError: true,
                    activityTitle: 'Phase handoff validation failed',
                };
            }
            handlers.onPassOver(check.value);
            return {
                output: 'Handed off to independent Verifier.',
                activityTitle: 'Handed off phase to Verifier',
            };
        },
    };
    const escalateBlockerTool = {
        name: 'escalate_blocker',
        description: 'Escalate immediately to Orchestrator if a locked contract, upstream assumption, or dependency is broken.',
        activityKind: 'thinking',
        isReadOnly: () => false,
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['reason', 'affected_contracts', 'suggested_change'],
            properties: {
                reason: { type: 'string' },
                affected_contracts: { type: 'array', items: { type: 'string' } },
                suggested_change: { type: 'string' },
            },
        },
        execute: async (input) => {
            const check = validateEscalateBlockerPayload(input);
            if (!check.ok) {
                return {
                    output: `Invalid escalation payload: ${check.errors.join('; ')}`,
                    isError: true,
                    activityTitle: 'Blocker escalation validation failed',
                };
            }
            handlers.onEscalateBlocker(check.value);
            return {
                output: 'Blocker escalated to Orchestrator.',
                activityTitle: 'Escalated blocker to Orchestrator',
            };
        },
    };
    return new ToolRegistry()
        .register(readTool)
        .register(editTool)
        .register(writeTool)
        .register(patchTool)
        .register(globTool)
        .register(grepTool)
        .register(lspTool)
        .register(coderShell)
        .register(taskOutputTool)
        .register(taskStopTool)
        .register(passOverTool)
        .register(escalateBlockerTool);
}
/**
 * Extract JSON from raw model text (handling optional ```json fences or surrounding prose).
 */
export function extractJsonFromText(raw) {
    const trimmed = raw.trim();
    if (!trimmed) {
        return { ok: false, error: 'Empty response when JSON was expected.' };
    }
    const tryParse = (candidate) => {
        try {
            return { ok: true, value: JSON.parse(candidate) };
        }
        catch {
            return null;
        }
    };
    const direct = tryParse(trimmed);
    if (direct)
        return direct;
    const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenceMatch && fenceMatch[1]) {
        const fenced = tryParse(fenceMatch[1].trim());
        if (fenced)
            return fenced;
    }
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
        const sliced = tryParse(trimmed.slice(firstBrace, lastBrace + 1));
        if (sliced)
            return sliced;
    }
    return { ok: false, error: 'Response did not contain valid JSON.' };
}
const FORMAL_TOOL_LABELS = {
    read: 'Read file',
    write: 'Write file',
    edit: 'Edit file',
    patch: 'Apply patch',
    glob: 'Find files',
    grep: 'Search files',
    lsp: 'LSP lookup',
    shell: 'Run shell command',
    task_output: 'Check background task',
    task_stop: 'Stop background task',
    webfetch: 'Fetch web page',
    websearch: 'Web search',
    dispatch_explorer: 'Delegate codebase discovery',
    dispatch_researcher: 'Delegate dependency research',
    submit_plan: 'Submit execution plan',
    pass_over: 'Hand off phase to Verifier',
    escalate_blocker: 'Escalate blocker to Orchestrator',
};
export function formatFormalToolName(toolName) {
    const mapped = FORMAL_TOOL_LABELS[toolName];
    if (mapped)
        return mapped;
    const words = toolName.replace(/[_-]+/g, ' ').trim();
    if (!words)
        return 'Tool operation';
    return words.charAt(0).toUpperCase() + words.slice(1);
}
function normalizeInline(raw) {
    const s = typeof raw === 'string' ? raw : raw === undefined || raw === null ? '' : String(raw);
    return s.replace(/\s+/g, ' ').trim();
}
/**
 * Format a tool invocation into a clean, formal human-readable label matching
 * `ActivityBlock` conventions—never exposing raw file contents, timeout flags, JSON blobs, or cut-off names.
 */
export function formatFormalToolStart(toolName, input, _tool) {
    const pathArg = normalizeInline(input.path ?? input.file_path ?? input.target ?? '');
    switch (toolName) {
        case 'read': {
            const start = typeof input.start_line === 'number' ? input.start_line : undefined;
            const end = typeof input.end_line === 'number' ? input.end_line : undefined;
            const range = start !== undefined && end !== undefined
                ? ` (lines ${start}-${end})`
                : start !== undefined
                    ? ` (from line ${start})`
                    : '';
            return `◇ Read ${pathArg || 'workspace'}${range}`;
        }
        case 'write':
            return `◈ Write ${pathArg || 'file'}`;
        case 'edit':
            return `◈ Edit ${pathArg || 'file'}`;
        case 'patch':
            return `◈ Apply patch`;
        case 'glob':
            return `◎ Find files ${normalizeInline(input.pattern ?? '*')}`;
        case 'grep': {
            const pat = normalizeInline(input.pattern ?? input.query ?? '');
            const scope = pathArg ? ` in ${pathArg}` : '';
            return `◎ Search "${pat}"${scope}`;
        }
        case 'lsp':
            return `❖ LSP ${normalizeInline(input.operation ?? 'lookup')}${pathArg ? ` ${pathArg}` : ''}`;
        case 'shell':
            return `▸ Run ${normalizeInline(input.command ?? '')}`;
        case 'task_output':
            return `▸ Check background task ${normalizeInline(input.task_id ?? '')}`;
        case 'task_stop':
            return `▸ Stop background task ${normalizeInline(input.task_id ?? '')}`;
        case 'webfetch':
            return `◎ Fetch ${normalizeInline(input.url ?? '')}`;
        case 'websearch':
            return `◎ Web search "${normalizeInline(input.query ?? '')}"`;
        case 'dispatch_explorer':
            return `◎ Delegate codebase discovery`;
        case 'dispatch_researcher':
            return `◎ Delegate dependency research`;
        case 'submit_plan':
            return `▸ Submit execution plan`;
        case 'pass_over':
            return `▸ Hand off phase to Verifier`;
        case 'escalate_blocker':
            return `▲ Escalate blocker to Orchestrator`;
        default:
            return `▸ ${formatFormalToolName(toolName)}`;
    }
}
export function formatFormalToolResult(toolName, raw) {
    const title = raw.activityTitle?.trim() || formatFormalToolName(toolName);
    const stats = raw.diffStats
        ? ` (+${raw.diffStats.added}/-${raw.diffStats.removed})`
        : '';
    return `${raw.isError ? '✕' : '✓'} ${title}${stats}`;
}
/**
 * Formats expanded tool output lines for Coder/Executor inspection (toggled with Ctrl+O).
 */
export function formatCoderToolOutputPreview(toolName, input, rawOutput) {
    const trimmed = rawOutput.trim();
    if (toolName === 'write' && typeof input.content === 'string' && input.content.trim()) {
        const contentLines = input.content.replace(/\r\n/g, '\n').split('\n');
        const previewLines = contentLines.slice(0, 16);
        if (contentLines.length > 16) {
            previewLines.push(`… (+${contentLines.length - 16} more lines)`);
        }
        return trimmed ? `${trimmed}\n${previewLines.join('\n')}` : previewLines.join('\n');
    }
    if ((toolName === 'edit' || toolName === 'patch') && !trimmed.includes('\n')) {
        const snippet = typeof input.new_string === 'string'
            ? input.new_string
            : typeof input.patch === 'string'
                ? input.patch
                : '';
        if (snippet.trim()) {
            const snipLines = snippet.replace(/\r\n/g, '\n').split('\n').slice(0, 12);
            return trimmed ? `${trimmed}\n${snipLines.join('\n')}` : snipLines.join('\n');
        }
    }
    return trimmed;
}
export async function runRoleSession(params) {
    const { binding, config, effort, systemPrompt, userPrompt, warmMessages, registry: baseRegistry, workspaceCwd, fileState, signal, maxSteps = 20, idleTimeoutMs = 90_000, suppressRawTextStream = false, shouldStopAfterToolBatch, onStepCheckpoint, onMessagesUpdated, onToolOutput, onBeforeFileMutate, onLog, onUsage, } = params;
    const registry = baseRegistry.withAdditionalTools(params.pdfScope?.tools ?? []);
    const llmRunner = params.llmRunner ?? streamChatCompletion;
    // The built-in runner owns each fetch admission, including its internal resends.
    const runAttempt = llmRunner === streamChatCompletion
        ? llmRunner
        : (request) => runInjectedProviderAttempt(llmRunner, request);
    const turnCap = Math.min(maxSteps, ROLE_TURN_CAPS[params.role] ?? maxSteps);
    const contextWindow = config.modelOverrides?.[binding.modelRef.key]?.contextWindow ??
        config.modelOverrides?.[binding.modelRef.modelId]?.contextWindow ??
        binding.provider.modelMetadata?.[binding.modelRef.modelId]?.contextWindow ?? 128_000;
    const resolvedPricing = resolveModelPricing({
        config,
        provider: binding.provider,
        modelId: binding.modelRef.modelId,
        modelKey: binding.modelRef.key,
    });
    // Warm sessions append userPrompt to existing history (preserving system prefix & KV cache);
    // fresh sessions ALWAYS start with an isolated [system, user] array.
    const pdfInstructions = params.pdfScope?.instructions;
    const prefix = pdfInstructions ? systemPrompt + '\n\n' + pdfInstructions : systemPrompt;
    const messages = warmMessages ?? [{ role: 'system', content: prefix }];
    if (messages.length === 0) {
        messages.push({ role: 'system', content: prefix });
    }
    else if (warmMessages && pdfInstructions && !messages.some(message => message.role === 'system' && message.content.includes(pdfInstructions))) {
        messages.push({ role: 'system', content: pdfInstructions });
    }
    if (userPrompt.trim() || params.promptImages?.length) {
        messages.push({ role: 'user', content: userPrompt,
            ...(params.promptImages?.length ? { attachments: params.promptImages } : {}) });
    }
    const usageAcc = {
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        latencyMs: 0,
        costUsd: 0,
        totalTokens: 0,
    };
    const toolCtx = {
        workspaceCwd,
        isSshWorkspace: false,
        sessionId: `orch_${Date.now()}`,
        mode: 'CODE',
        signal,
        fileState,
        registry,
        onBeforeFileMutate,
    };
    let finalText = '';
    let aborted = false;
    let stepsExecuted = 0;
    for (let step = 0; step < turnCap; step++) {
        if (signal.aborted) {
            aborted = true;
            break;
        }
        const compacted = compactRoleMessages(messages, contextWindow);
        messages.splice(0, messages.length, ...compacted);
        if (turnCap >= 2 && step === turnCap - 2)
            messages.push({ role: 'system', content: `Harness notice: ${turnCap - step} turns remain. Finalize your handoff now, or emit a structured escalation identifying the missing input. Finish any edits and verification before the turn cap.` });
        toolCtx.hasReadEvidence = buildConversationReadEvidence(messages);
        const toolDefs = registry.listAll().map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
        }));
        const callStart = Date.now();
        let thinkBuf = '';
        let textBuf = '';
        let announcedCompiling = false;
        const flushLines = (kind, rawBuf) => {
            const parts = rawBuf.split(/\r?\n/);
            const complete = parts.slice(0, -1);
            for (const line of complete) {
                const clean = line.trim();
                if (clean) {
                    onLog?.(`${kind === 'thought' ? '◌ Thought:' : '◌'} ${clean}`);
                }
            }
            return parts[parts.length - 1] ?? '';
        };
        const maxIdleRetries = 2;
        let res;
        for (let attempt = 0; attempt <= maxIdleRetries; attempt++) {
            if (signal.aborted) {
                aborted = true;
                break;
            }
            const attemptController = new AbortController();
            let timedOutByWatchdog = false;
            let idleTimer = null;
            const resetIdleTimer = () => {
                if (idleTimer)
                    clearTimeout(idleTimer);
                if (idleTimeoutMs > 0) {
                    idleTimer = setTimeout(() => {
                        timedOutByWatchdog = true;
                        attemptController.abort();
                    }, idleTimeoutMs);
                }
            };
            const onParentAbort = () => attemptController.abort();
            signal.addEventListener('abort', onParentAbort, { once: true });
            resetIdleTimer();
            try {
                res = await runAttempt({
                    provider: binding.provider,
                    modelId: binding.modelRef.modelId,
                    messages,
                    effort,
                    tools: toolDefs,
                    signal: attemptController.signal,
                    ...(params.attemptBudget ? { attemptBudget: params.attemptBudget } : {}),
                    ...(params.pleInference ? { pleInference: true } : {}),
                    ...(!params.llmRunner
                        ? {
                            maxRetries: params.maxRetries ?? 4,
                            retryBaseDelayMs: params.retryBaseDelayMs ?? 1500,
                            maxRetryWaitMs: params.maxRetryWaitMs ?? 15_000,
                        }
                        : {}),
                    onToolCallStart: () => {
                        resetIdleTimer();
                    },
                    onRetry: (info) => {
                        resetIdleTimer();
                        params.onModelError?.({
                            attempt: info.attempt,
                            maxRetries: info.maxRetries,
                            waitMs: info.waitMs,
                            error: info.error,
                            retryable: true,
                        });
                        onLog?.(`◌ API error (${normalizeInline(info.error)}) — retrying (${info.attempt}/${info.maxRetries}) in ${(info.waitMs / 1000).toFixed(1)}s…`);
                    },
                    onThinkingDelta: (delta) => {
                        resetIdleTimer();
                        thinkBuf += delta;
                        if (thinkBuf.includes('\n')) {
                            thinkBuf = flushLines('thought', thinkBuf);
                        }
                    },
                    onTextDelta: (delta) => {
                        resetIdleTimer();
                        if (suppressRawTextStream) {
                            if (!announcedCompiling && delta.trim().length > 0) {
                                announcedCompiling = true;
                                onLog?.('◌ Compiling structured report…');
                            }
                            return;
                        }
                        textBuf += delta;
                        if (textBuf.includes('\n')) {
                            textBuf = flushLines('output', textBuf);
                        }
                    },
                });
                break;
            }
            catch (err) {
                if (err instanceof ProviderBudgetExceededError)
                    throw err;
                if (signal.aborted) {
                    aborted = true;
                    break;
                }
                const errMsg = err instanceof Error ? err.message : String(err);
                const retryable = isRetryableRoleError(err);
                if (timedOutByWatchdog && attempt < maxIdleRetries) {
                    thinkBuf = '';
                    textBuf = '';
                    announcedCompiling = false;
                    const stallMsg = `Connection stalled after ${Math.round(idleTimeoutMs / 1000)}s`;
                    params.onModelError?.({ attempt: attempt + 1, maxRetries: maxIdleRetries, waitMs: 0, error: stallMsg, retryable: true });
                    onLog?.(`◌ ${stallMsg} — retrying request (${attempt + 1}/${maxIdleRetries})…`);
                    continue;
                }
                if (retryable && attempt < maxIdleRetries) {
                    thinkBuf = '';
                    textBuf = '';
                    announcedCompiling = false;
                    const waitMs = params.llmRunner ? 20 : Math.min(params.maxRetryWaitMs ?? 15_000, 1500 * (attempt + 1));
                    params.onModelError?.({ attempt: attempt + 1, maxRetries: maxIdleRetries, waitMs, error: errMsg, retryable: true });
                    onLog?.(`◌ API error (${normalizeInline(errMsg)}) — retrying (${attempt + 1}/${maxIdleRetries})…`);
                    await new Promise((resolve) => {
                        if (signal.aborted) {
                            resolve();
                            return;
                        }
                        const t = setTimeout(() => {
                            signal.removeEventListener('abort', onStop);
                            resolve();
                        }, waitMs);
                        const onStop = () => {
                            clearTimeout(t);
                            resolve();
                        };
                        signal.addEventListener('abort', onStop, { once: true });
                    });
                    if (signal.aborted) {
                        aborted = true;
                        break;
                    }
                    continue;
                }
                params.onModelError?.({ error: errMsg, retryable });
                onLog?.(`✕ API error: ${normalizeInline(errMsg)}`);
                const lastMsg = messages[messages.length - 1];
                if (!lastMsg || lastMsg.role !== 'assistant' || !lastMsg.toolCalls?.length) {
                    onMessagesUpdated?.(messages);
                }
                throw new RoleExecutionError(params.role, errMsg, retryable);
            }
            finally {
                if (idleTimer)
                    clearTimeout(idleTimer);
                signal.removeEventListener('abort', onParentAbort);
            }
        }
        if (aborted)
            break;
        if (thinkBuf.trim()) {
            onLog?.(`◌ Thought: ${normalizeInline(thinkBuf)}`);
        }
        else if (res.thinking && !thinkBuf) {
            onLog?.(`◌ Thought: ${normalizeInline(res.thinking)}`);
        }
        if (!suppressRawTextStream && textBuf.trim()) {
            onLog?.(`◌ ${normalizeInline(textBuf)}`);
        }
        const latency = Date.now() - callStart;
        stepsExecuted++;
        usageAcc.calls += 1;
        usageAcc.inputTokens += res.usage.inputTokens;
        usageAcc.outputTokens += res.usage.outputTokens + res.usage.reasoningTokens;
        usageAcc.cachedInputTokens += res.usage.cacheReadTokens;
        usageAcc.latencyMs += latency;
        const stepTokens = res.usage.inputTokens +
            res.usage.cacheReadTokens +
            res.usage.cacheWriteTokens +
            res.usage.outputTokens +
            res.usage.reasoningTokens;
        const calculatedCost = calculateTurnCostUsd(res.usage, resolvedPricing).costUsd;
        const stepCost = calculatedCost ?? 0;
        usageAcc.hasUnknownCost = usageAcc.hasUnknownCost || calculatedCost === null;
        usageAcc.totalTokens += stepTokens;
        usageAcc.costUsd += stepCost;
        onUsage?.({ tokens: stepTokens, costUsd: stepCost });
        finalText = res.text;
        if (signal.aborted) {
            aborted = true;
            break;
        }
        if (res.toolCalls.length === 0) {
            messages.push({ role: 'assistant', content: res.text });
            break;
        }
        messages.push({
            role: 'assistant',
            content: res.text || '',
            ...(res.thinking ? { thinking: res.thinking } : {}),
            toolCalls: res.toolCalls,
        });
        const prepared = res.toolCalls.map((call) => {
            const rep = repairAndValidateToolCall(call, registry);
            if (!rep.ok) {
                return { call, validationError: rep.error, isConcurrencySafe: true };
            }
            const semErr = rep.tool.validateInput?.(rep.input, toolCtx) ?? null;
            if (semErr) {
                return {
                    call,
                    tool: rep.tool,
                    input: rep.input,
                    validationError: semErr,
                    isConcurrencySafe: true,
                };
            }
            return {
                call,
                tool: rep.tool,
                input: rep.input,
                isConcurrencySafe: isToolConcurrencySafe(rep.tool, rep.input),
            };
        });
        const batches = partitionToolCalls(prepared);
        const resultsByCallId = new Map();
        const execItem = async (item) => {
            const { call, tool, input, validationError } = item;
            if (signal.aborted) {
                aborted = true;
                resultsByCallId.set(call.id, {
                    role: 'tool',
                    toolCallId: call.id,
                    toolName: call.name,
                    content: '[Aborted by user]',
                    isError: true,
                });
                return;
            }
            if (validationError || !tool || !input) {
                resultsByCallId.set(call.id, {
                    role: 'tool',
                    toolCallId: call.id,
                    toolName: call.name,
                    content: validationError ?? 'Invalid tool arguments.',
                    isError: true,
                });
                return;
            }
            const startLabel = formatFormalToolStart(tool.name, input, tool);
            onLog?.(startLabel);
            try {
                const raw = await tool.execute(input, toolCtx);
                const finalized = raw.skipOutputTruncation
                    ? { content: raw.output }
                    : finalizeToolOutput({
                        toolName: tool.name,
                        callId: call.id,
                        sessionId: toolCtx.sessionId,
                        output: raw.output,
                        maxChars: tool.maxResultChars,
                        mode: tool.truncationMode,
                    });
                const resultLabel = formatFormalToolResult(tool.name, raw);
                onLog?.(resultLabel);
                if (onToolOutput) {
                    const preview = formatCoderToolOutputPreview(tool.name, input, finalized.content);
                    if (preview) {
                        onToolOutput({ toolName: tool.name, summary: resultLabel, output: preview });
                    }
                }
                resultsByCallId.set(call.id, {
                    role: 'tool',
                    toolCallId: call.id,
                    toolName: tool.name,
                    content: finalized.content,
                    ...(raw.isError ? { isError: true } : {}),
                    ...(tool === readTool && !raw.isError && raw.readEvidence && finalized.content === raw.output
                        ? { readEvidence: raw.readEvidence } : {}),
                });
            }
            catch (err) {
                if (err instanceof ProviderBudgetExceededError)
                    throw err;
                const errMsg = err instanceof Error ? err.message : String(err);
                const formalName = formatFormalToolName(tool.name);
                onLog?.(`✕ ${formalName} failed: ${normalizeInline(errMsg)}`);
                onToolOutput?.({ toolName: tool.name, summary: `✕ ${formalName}`, output: errMsg });
                resultsByCallId.set(call.id, {
                    role: 'tool',
                    toolCallId: call.id,
                    toolName: tool.name,
                    content: `Tool execution error: ${errMsg}`,
                    isError: true,
                });
            }
        };
        for (const batch of batches) {
            if (batch.concurrent) {
                // Parallel delegated roles may still be settling admitted attempts when a sibling is denied.
                const outcomes = await Promise.allSettled(batch.items.map(execItem));
                const failure = outcomes.find((outcome) => outcome.status === 'rejected' && outcome.reason instanceof ProviderBudgetExceededError)
                    ?? outcomes.find((outcome) => outcome.status === 'rejected');
                if (failure?.status === 'rejected')
                    throw failure.reason;
            }
            else {
                for (const item of batch.items) {
                    await execItem(item);
                }
            }
        }
        for (const call of res.toolCalls) {
            const msg = resultsByCallId.get(call.id) ?? {
                role: 'tool',
                toolCallId: call.id,
                toolName: call.name,
                content: '[Missing tool result]',
                isError: true,
            };
            messages.push(msg);
        }
        if (res.toolCalls.length > 0) {
            const lastTc = res.toolCalls[res.toolCalls.length - 1];
            const lastTool = registry.get(lastTc.name);
            onStepCheckpoint?.(formatFormalToolStart(lastTc.name, lastTc.arguments, lastTool));
            onMessagesUpdated?.(messages);
        }
        if (aborted || shouldStopAfterToolBatch?.()) {
            break;
        }
    }
    return {
        finalText,
        aborted,
        stepsExecuted,
        usage: usageAcc,
        messages,
    };
}
/**
 * Execute a structured-JSON role session with at most 1 repair turn on parse or schema failure.
 */
export async function runStructuredJsonRole(params) {
    const session = await runRoleSession({
        role: params.role,
        binding: params.binding,
        config: params.config,
        effort: params.effort,
        systemPrompt: params.systemPrompt,
        userPrompt: params.userPrompt,
        pdfScope: params.pdfScope,
        promptImages: params.promptImages,
        registry: params.registry,
        workspaceCwd: params.workspaceCwd,
        fileState: params.fileState,
        signal: params.signal,
        llmRunner: params.llmRunner,
        attemptBudget: params.attemptBudget,
        // Reserve the last role-budget turn for a structured handoff repair.
        maxSteps: Math.min(params.maxSteps ?? 12, Math.max(1, (ROLE_TURN_CAPS[params.role] ?? 13) - 1)),
        idleTimeoutMs: params.idleTimeoutMs ?? 90_000,
        suppressRawTextStream: true,
        onLog: params.onLog,
        onMessagesUpdated: params.onMessagesUpdated,
        onUsage: params.onUsage,
    });
    if (session.aborted) {
        return { ok: false, error: 'Aborted by user.', usage: session.usage, aborted: true };
    }
    const validateText = (text) => {
        const parsed = extractJsonFromText(text);
        if (!parsed.ok)
            return parsed;
        const checked = params.validator(parsed.value);
        if (!checked.ok) {
            return { ok: false, error: checked.errors.join('; ') };
        }
        return { ok: true, value: checked.value };
    };
    const firstAttempt = validateText(session.finalText);
    if (firstAttempt.ok) {
        return { ok: true, value: firstAttempt.value, usage: session.usage, aborted: false };
    }
    // Strictly at most 1 lightweight repair turn
    params.onLog?.(`JSON repair turn (${firstAttempt.error})`);
    const repairSession = await runRoleSession({
        role: params.role,
        binding: params.binding,
        config: params.config,
        effort: params.effort,
        systemPrompt: params.systemPrompt,
        userPrompt: `Your previous response failed JSON/schema validation with error:\n${firstAttempt.error}\n\nReturn ONLY a single valid JSON object fixing those exact errors.`,
        warmMessages: session.messages,
        registry: new ToolRegistry(),
        workspaceCwd: params.workspaceCwd,
        fileState: params.fileState,
        signal: params.signal,
        llmRunner: params.llmRunner,
        attemptBudget: params.attemptBudget,
        maxSteps: 1,
        idleTimeoutMs: params.idleTimeoutMs ?? 90_000,
        suppressRawTextStream: true,
        onLog: params.onLog,
        onMessagesUpdated: params.onMessagesUpdated,
        onUsage: params.onUsage,
    });
    const combinedUsage = {
        hasUnknownCost: session.usage.hasUnknownCost || repairSession.usage.hasUnknownCost,
        calls: session.usage.calls + repairSession.usage.calls,
        inputTokens: session.usage.inputTokens + repairSession.usage.inputTokens,
        outputTokens: session.usage.outputTokens + repairSession.usage.outputTokens,
        cachedInputTokens: session.usage.cachedInputTokens + repairSession.usage.cachedInputTokens,
        latencyMs: session.usage.latencyMs + repairSession.usage.latencyMs,
        costUsd: session.usage.costUsd + repairSession.usage.costUsd,
        totalTokens: session.usage.totalTokens + repairSession.usage.totalTokens,
    };
    if (repairSession.aborted) {
        return { ok: false, error: 'Aborted by user.', usage: combinedUsage, aborted: true };
    }
    const secondAttempt = validateText(repairSession.finalText);
    if (secondAttempt.ok) {
        return { ok: true, value: secondAttempt.value, usage: combinedUsage, aborted: false };
    }
    return {
        ok: false,
        error: `Structured output validation failed after repair: ${secondAttempt.error}`,
        usage: combinedUsage,
        aborted: false,
    };
}
