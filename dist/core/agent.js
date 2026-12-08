import { compactConversation, estimateLlmMessageListTokens, MAX_COMPACT_FAILURES, microCompactMessages, shouldAutoCompact, } from './compaction.js';
import { runHooks } from './hooks.js';
import { discoverNestedInstructionsForFile, discoverProjectInstructions, } from './instructions.js';
import { isContextOverflowError, isTransientNetworkError, ProviderStreamError, streamChatCompletion, } from './llm.js';
import { indexPdfAttachments, isPdfAttachment, openPdfAttachmentScope } from './pdfAttachments.js';
import { loadMemoryIndex } from './memory.js';
import { createLlmClassifierRunner, evaluatePermission, recordUserApproval, } from './permissions.js';
import { buildConversationReadEvidence } from './tools/fileState.js';
import { parseMultiFilePatch } from './tools/builtin/patch.js';
import { repairAndValidateToolCall } from './tools/inputRepair.js';
import { finalizeToolOutput } from './tools/output.js';
import { resolveToolPath, toDisplayRelPath } from './tools/paths.js';
import { isToolConcurrencySafe, } from './tools/types.js';
import { estimateTextTokens, } from './usage.js';
import { createWordPacer } from './wordPacer.js';
export const MAX_AGENT_STEPS = 25;
export const MAX_TOOL_CONCURRENCY = 6;
export const MAX_OUTPUT_CONTINUATIONS = 2;
export const DEFAULT_HISTORY_TOKEN_BUDGET = 60_000;
export const DEFAULT_HISTORY_MAX_TURNS = 32;
/** Error carrying partial tool messages, streamed text, and activity when an agent turn fails mid-flight. */
export class AgentTurnError extends Error {
    partialText;
    toolMessages;
    activity;
    retryable;
    constructor(params) {
        super(params.message);
        this.name = 'AgentTurnError';
        this.partialText = params.partialText;
        this.toolMessages = params.toolMessages;
        this.activity = params.activity;
        this.retryable = params.retryable;
    }
}
/** Build the coding-agent system prompt tailored to OS, shell, workspace, mode, skill, instructions, memory, and @files. */
export function buildAgentSystemPrompt(params) {
    const { workspace, mode, readFiles, skillContent, enabledSkills, instructions, memoryIndex, deferredTools, } = params;
    const shellEnv = process.platform === 'win32'
        ? 'Windows (PowerShell via powershell.exe)'
        : `${process.platform} (bash/sh)`;
    const modeGuidance = mode === 'PLAN'
        ? 'Current mode: PLAN (read-only analysis & planning). You may inspect files, search code, and browse web docs, but cannot edit files or run shell commands.'
        : mode === 'ORCHESTRATOR'
            ? 'Current mode: ORCHESTRATOR (hierarchical coordination). Read-only in single-turn chat; invoke /orchestrator <goal> to launch the multi-agent engine.'
            : mode === 'ASK'
                ? 'Current mode: ASK (read-only Q&A). You may inspect files, search code, and browse web docs, but cannot mutate files or run shell commands.'
                : 'Current mode: CODE (autonomous engineering). Inspect before editing, make targeted edits, verify changes with builds/tests when appropriate, and keep answers concise.';
    const sshNote = workspace.ssh
        ? ` [SSH connected: ${workspace.ssh.user}@${workspace.ssh.host}:${workspace.ssh.remotePath}]`
        : '';
    const parts = [
        'You are Orthogonalis, a precise architectural CLI coding agent.',
        modeGuidance,
        `Workspace: ${workspace.displayPath}${workspace.gitBranch && workspace.gitBranch !== 'ssh-preview' ? ` (branch: ${workspace.gitBranch})` : ''}${sshNote}.`,
        `Host OS & shell: ${shellEnv}.`,
        'Tool usage guidelines: Always read a file before calling edit or write on it. Prefer glob/grep/read over shell for inspection. Never fabricate file contents or command results—cite only what you observed.',
    ];
    if (instructions && instructions.length > 0) {
        const instrText = instructions
            .map((inst) => `### ${inst.relLabel} (${inst.scope})\n${inst.content}`)
            .join('\n\n');
        parts.push(`Project & user instructions:\n${instrText}`);
    }
    if (memoryIndex && memoryIndex.trim()) {
        parts.push(`Persistent project memory (MEMORY.md; use the memory tool to read/write topic files):\n${memoryIndex.trim()}`);
    }
    if (enabledSkills && enabledSkills.length > 0) {
        const skillList = enabledSkills
            .slice(0, 20)
            .map((s) => `- /${s.slug}: ${s.description}`)
            .join('\n');
        parts.push(`Enabled user skills (call the skill tool with name="<slug>" or follow when relevant):\n${skillList}`);
    }
    if (deferredTools && deferredTools.length > 0) {
        const deferredList = deferredTools
            .slice(0, 40)
            .map((d) => `- ${d.name}: ${d.description.slice(0, 90)}`)
            .join('\n');
        parts.push(`Deferred tools (call tool_search to activate before invoking):\n${deferredList}`);
    }
    if (skillContent) {
        parts.push(`Active skill instructions:\n${skillContent.slice(0, 4000)}`);
    }
    if (readFiles.length > 0) {
        const fileContext = readFiles
            .map((f) => `--- ${f.relPath} (${f.lines} lines) ---\n${f.snippet}`)
            .join('\n\n');
        parts.push(`Referenced @file snippets:\n${fileContext}`);
    }
    return parts.join('\n\n');
}
function isSyntheticPlaceholderText(raw) {
    const trimmed = raw.trim();
    return (trimmed === '(empty response)' ||
        trimmed === '[Generation stopped by user]' ||
        trimmed.startsWith('Error: '));
}
/**
 * Reconstruct prior conversation messages from persisted ChatEntry items,
 * cutting strictly on whole user+assistant turn boundaries so assistant(toolCalls)
 * and their matching tool results are never separated.
 */
export function reconstructHistoryMessages(priorEntries, maxTurnsOrOpts) {
    const opts = typeof maxTurnsOrOpts === 'number'
        ? { maxTurns: maxTurnsOrOpts }
        : (maxTurnsOrOpts ?? {});
    const maxTurns = opts.maxTurns ?? DEFAULT_HISTORY_MAX_TURNS;
    const maxHistoryTokens = opts.maxHistoryTokens ?? DEFAULT_HISTORY_TOKEN_BUDGET;
    let effectiveEntries = priorEntries;
    const hasCompaction = Boolean(opts.compactionSummary?.trim());
    if (hasCompaction && opts.compactedThroughEntryId) {
        const idx = priorEntries.findIndex((e) => e.id === opts.compactedThroughEntryId);
        if (idx >= 0) {
            effectiveEntries = priorEntries.slice(idx + 1);
        }
        else {
            effectiveEntries = [];
        }
    }
    const turns = [];
    let currentTurn = [];
    for (const entry of effectiveEntries) {
        if (entry.role === 'system') {
            if (currentTurn.length === 1 &&
                currentTurn[0].role === 'user' &&
                /error|interrupted|stopped|aborted|blocked|failed/i.test(entry.text)) {
                currentTurn[0] = {
                    ...currentTurn[0],
                    content: `${currentTurn[0].content}\n[Previous attempt note: ${entry.text.trim().slice(0, 300)}]`,
                };
            }
            continue;
        }
        if (entry.role === 'user') {
            if (entry.turnKind === 'command')
                continue;
            if (currentTurn.length > 0) {
                turns.push(currentTurn);
            }
            currentTurn = [{ role: 'user', content: entry.text }];
            continue;
        }
        if (entry.role === 'assistant') {
            const hasTools = Boolean(entry.toolMessages && entry.toolMessages.length > 0);
            if (hasTools) {
                currentTurn.push(...entry.toolMessages);
            }
            if (entry.text.trim() && (hasTools || !isSyntheticPlaceholderText(entry.text))) {
                currentTurn.push({ role: 'assistant', content: entry.text });
            }
        }
    }
    if (currentTurn.length > 0) {
        turns.push(currentTurn);
    }
    const selectedReversed = [];
    let tokenBudgetUsed = 0;
    const boundedTurns = turns.slice(-maxTurns);
    for (let i = boundedTurns.length - 1; i >= 0; i--) {
        const turn = boundedTurns[i];
        const turnTokens = estimateLlmMessageListTokens(turn);
        if (selectedReversed.length > 0 && tokenBudgetUsed + turnTokens > maxHistoryTokens) {
            break;
        }
        selectedReversed.push(turn);
        tokenBudgetUsed += turnTokens;
    }
    const recentMessages = selectedReversed.reverse().flat();
    if (hasCompaction && opts.compactionSummary) {
        const guardedRecent = recentMessages.length > 0 && recentMessages[0].role === 'assistant'
            ? [
                { role: 'user', content: '[Continued turn after compaction]' },
                ...recentMessages,
            ]
            : recentMessages;
        return [
            {
                role: 'user',
                content: `[Compacted earlier session context]\n${opts.compactionSummary.trim()}`,
            },
            {
                role: 'assistant',
                content: 'Understood. Continuing with the compacted context.',
            },
            ...guardedRecent,
        ];
    }
    return recentMessages;
}
/** Partition prepared tool calls into contiguous parallel (concurrency-safe) and serial batches. */
export function partitionToolCalls(items) {
    const batches = [];
    for (const item of items) {
        if (item.isConcurrencySafe) {
            const prev = batches[batches.length - 1];
            if (prev && prev.concurrent && prev.items.length < MAX_TOOL_CONCURRENCY) {
                prev.items.push(item);
            }
            else {
                batches.push({ concurrent: true, items: [item] });
            }
        }
        else {
            batches.push({ concurrent: false, items: [item] });
        }
    }
    return batches;
}
/** Produce a compact single-line ActivityBlock summary from completed steps. */
export function summarizeActivitySteps(steps, _elapsedSec, aborted) {
    if (aborted)
        return 'Stopped';
    let reads = 0;
    let searches = 0;
    let edits = 0;
    let runs = 0;
    for (const st of steps) {
        if (st.kind === 'read')
            reads++;
        else if (st.kind === 'search')
            searches++;
        else if (st.kind === 'edit')
            edits++;
        else if (st.kind === 'run')
            runs++;
    }
    const parts = [];
    if (reads > 0)
        parts.push(`Read ${reads}`);
    if (searches > 0)
        parts.push(`Searched ${searches}`);
    if (edits > 0)
        parts.push(`Edited ${edits}`);
    if (runs > 0)
        parts.push(`Ran ${runs}`);
    if (parts.length === 0)
        return 'Thought';
    return parts.join(' · ');
}
function estimateToolMessagesTokens(messages) {
    let total = 0;
    for (const m of messages) {
        if (m.role === 'tool') {
            total += estimateTextTokens(m.content);
        }
        else if (m.role === 'assistant' && m.toolCalls?.length) {
            total += estimateTextTokens(m.toolCalls.map((tc) => `${tc.name}${tc.rawArguments}`).join('\n'));
        }
    }
    return total;
}
/** Execute a full multi-step agent turn with tool calling, permissions, live activity, and abort safety. */
export async function runAgentTurn(params) {
    const { provider, modelId, effort, mode, workspace, sessionId, priorEntries, userPrompt, attachments: submittedAttachments, skillLoaded, enabledSkills, readFiles, registry: baseRegistry, fileState, permissionConfig, permissionSessionState, classifierModel, contextWindow, compactionSummary, compactedThroughEntryId, onCompacted, signal, onTextDelta, onActivityUpdate, onStepUsage, onToolMutated, onBeforeFileMutate, onRequestApproval, processManager, lspManager, sandboxMode, sshClient, onAskUser, drainSteeringMessages, } = params;
    const pdfIds = await indexPdfAttachments(submittedAttachments);
    const priorPdfIds = priorEntries.flatMap(entry => (entry.attachments ?? []).filter(isPdfAttachment).map(item => item.id));
    const pdfScope = openPdfAttachmentScope([...pdfIds, ...priorPdfIds.slice(-16)]);
    const registry = baseRegistry.withAdditionalTools(pdfScope.tools);
    const attachments = submittedAttachments?.filter(item => !isPdfAttachment(item));
    const llmRunner = params.llmRunner ?? streamChatCompletion;
    const classifierRunner = params.classifierRunner ??
        createLlmClassifierRunner(classifierModel ?? { provider, modelId });
    const discoveredInstructions = workspace.ssh
        ? []
        : discoverProjectInstructions(workspace.cwd);
    const loadedInstructionPaths = new Set(discoveredInstructions.map((i) => process.platform === 'win32' ? i.path.toLowerCase() : i.path));
    const memoryState = workspace.ssh ? { indexContent: '', files: [] } : loadMemoryIndex(workspace.cwd);
    const deferredTools = registry.listDeferredSummary();
    const systemPrompt = [buildAgentSystemPrompt({
            workspace,
            mode,
            readFiles,
            skillContent: skillLoaded?.content,
            enabledSkills,
            instructions: discoveredInstructions,
            memoryIndex: memoryState.indexContent,
            deferredTools,
        }), pdfScope.instructions].filter(Boolean).join('\n\n');
    const effectiveContextWindow = contextWindow ?? 128_000;
    const historyMsgs = reconstructHistoryMessages(priorEntries, {
        compactionSummary,
        compactedThroughEntryId,
        maxHistoryTokens: Math.max(DEFAULT_HISTORY_TOKEN_BUDGET, Math.floor(effectiveContextWindow * 0.6)),
        maxTurns: Math.max(DEFAULT_HISTORY_MAX_TURNS, 64),
    });
    const baseSysTokens = estimateTextTokens(buildAgentSystemPrompt({
        workspace,
        mode,
        readFiles: [],
        skillContent: skillLoaded?.content,
        enabledSkills,
        instructions: discoveredInstructions,
        memoryIndex: memoryState.indexContent,
        deferredTools,
    }));
    const fileTokens = estimateTextTokens(readFiles.map((f) => f.snippet).join('\n'));
    let workingMessages = [
        { role: 'system', content: systemPrompt },
        ...historyMsgs,
        {
            role: 'user',
            content: userPrompt,
            ...(attachments && attachments.length > 0 ? { attachments } : {}),
        },
    ];
    const turnToolMessages = [];
    let consecutiveCompactFailures = 0;
    let outputContinuations = 0;
    let accumulatedFinalPrefix = '';
    const steps = [
        {
            kind: 'thinking',
            title: `Reasoning in ${mode} mode (effort: ${effort})`,
            detail: `Model: ${modelId}`,
            duration: '…',
            status: 'running',
        },
    ];
    if (skillLoaded) {
        steps.push({
            kind: 'read',
            title: `${skillLoaded.path} (${skillLoaded.lines} lines)`,
            detail: `Skill /${skillLoaded.slug}`,
            duration: '6ms',
            status: 'done',
        });
    }
    for (const rf of readFiles) {
        steps.push({
            kind: 'read',
            title: `${rf.relPath} (${rf.lines} lines)`,
            duration: '10ms',
            status: 'done',
        });
    }
    const startedAt = Date.now();
    steps[0].startedAtMs = startedAt;
    const emitActivity = (summary) => {
        onActivityUpdate?.({
            summary,
            totalDuration: `${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
            startedAtMs: startedAt,
            steps: steps.map((s) => ({ ...s })),
        });
    };
    emitActivity(readFiles.length > 0 ? `Thinking · Read ${readFiles.length}` : 'Thinking…');
    const wordPacer = createWordPacer({
        signal,
        onUpdate: (displayed) => {
            onTextDelta?.(displayed);
        },
    });
    const toolCtx = {
        workspaceCwd: workspace.cwd,
        isSshWorkspace: Boolean(workspace.ssh),
        sessionId,
        mode,
        signal,
        fileState,
        registry,
        processManager,
        lspManager,
        sandboxMode,
        sshClient,
        onAskUser,
        onFileReadDiscoverInstructions: workspace.ssh
            ? undefined
            : (absPath) => {
                const found = discoverNestedInstructionsForFile(absPath, workspace.cwd, loadedInstructionPaths);
                if (found.length === 0)
                    return null;
                return found
                    .map((f) => `[Project instructions loaded from ${f.relLabel}]\n${f.content}`)
                    .join('\n\n');
            },
        onBeforeFileMutate,
    };
    const recentClassifierContext = [
        ...priorEntries
            .filter((e) => e.role === 'user' && e.turnKind !== 'command')
            .slice(-3)
            .map((e) => ({ role: 'user', summary: e.text.slice(0, 200) })),
        { role: 'user', summary: userPrompt.slice(0, 300) },
    ];
    let finalText = '';
    let accThinking = '';
    let aborted = false;
    let lastStepStreamText = '';
    try {
        for (let stepNum = 0; stepNum <= MAX_AGENT_STEPS; stepNum++) {
            const toolDefs = registry.toLlmDefinitions(mode);
            if (signal.aborted) {
                aborted = true;
                break;
            }
            const isWrapUpStep = stepNum === MAX_AGENT_STEPS;
            if (isWrapUpStep) {
                workingMessages.push({
                    role: 'user',
                    content: 'You have reached the maximum tool steps for this turn. Summarize what you accomplished and what remains without calling more tools.',
                });
            }
            const runAutoCompaction = async () => {
                if (consecutiveCompactFailures >= MAX_COMPACT_FAILURES)
                    return false;
                const compactStepIdx = steps.length;
                steps.push({
                    kind: 'thinking',
                    title: 'Compacting conversation context',
                    detail: 'Summarizing earlier turns & tool output…',
                    duration: '…',
                    startedAtMs: Date.now(),
                    status: 'running',
                });
                emitActivity('Compacting context…');
                try {
                    const cmp = await compactConversation({
                        provider,
                        modelId,
                        effort,
                        messages: workingMessages,
                        llmRunner,
                        signal,
                    });
                    const latestUserMsg = {
                        role: 'user',
                        content: userPrompt,
                        ...(attachments && attachments.length > 0 ? { attachments } : {}),
                    };
                    workingMessages = [
                        workingMessages[0],
                        {
                            role: 'user',
                            content: `[Compacted session context]\n${cmp.summary}`,
                        },
                        {
                            role: 'assistant',
                            content: 'Understood. Continuing from the compacted engineering summary.',
                        },
                        latestUserMsg,
                    ];
                    consecutiveCompactFailures = 0;
                    steps[compactStepIdx] = {
                        ...steps[compactStepIdx],
                        status: 'done',
                        startedAtMs: undefined,
                        duration: 'done',
                        detail: `${cmp.originalTokens} → ${cmp.compactedTokens} tokens`,
                    };
                    emitActivity('Context compacted');
                    onCompacted?.({
                        summary: cmp.summary,
                        originalTokens: cmp.originalTokens,
                        compactedTokens: cmp.compactedTokens,
                        auto: true,
                    });
                    return true;
                }
                catch {
                    consecutiveCompactFailures++;
                    steps[compactStepIdx] = {
                        ...steps[compactStepIdx],
                        status: 'error',
                        startedAtMs: undefined,
                        duration: '0ms',
                        detail: 'Compaction failed; continuing with existing context',
                    };
                    return false;
                }
            };
            const estTokens = estimateLlmMessageListTokens(workingMessages);
            if (estTokens >= Math.floor(effectiveContextWindow * 0.55)) {
                const mc = microCompactMessages(workingMessages);
                if (mc.clearedCount > 0) {
                    workingMessages = mc.messages;
                }
            }
            if (stepNum > 0 && shouldAutoCompact(estimateLlmMessageListTokens(workingMessages), effectiveContextWindow)) {
                await runAutoCompaction();
            }
            const stepStart = Date.now();
            let stepStreamText = '';
            lastStepStreamText = '';
            steps[0] = {
                ...steps[0],
                status: 'running',
                startedAtMs: stepStart,
                title: `Reasoning in ${mode} mode (step ${stepNum + 1})`,
            };
            emitActivity(`Thinking (step ${stepNum + 1})…`);
            let result;
            let llmSucceeded = false;
            let overflowCompacted = false;
            let transientRetries = 0;
            const maxTransientRetries = 2;
            while (!llmSucceeded) {
                try {
                    stepStreamText = '';
                    lastStepStreamText = '';
                    toolCtx.hasReadEvidence = buildConversationReadEvidence(workingMessages);
                    result = await llmRunner({
                        provider,
                        modelId,
                        messages: workingMessages,
                        effort,
                        tools: isWrapUpStep ? [] : toolDefs,
                        signal,
                        onThinkingDelta: (delta) => {
                            accThinking += delta;
                            steps[0] = {
                                ...steps[0],
                                detail: accThinking.trim().slice(-140) || steps[0].detail,
                            };
                            emitActivity(`Thinking (step ${stepNum + 1})…`);
                        },
                        onTextDelta: (delta) => {
                            stepStreamText += delta;
                            lastStepStreamText = stepStreamText;
                            wordPacer.pushTarget(accumulatedFinalPrefix + stepStreamText);
                        },
                        onRetry: (info) => {
                            steps[0] = {
                                ...steps[0],
                                detail: `Retrying (${info.attempt}/${info.maxRetries}): ${info.error.slice(0, 100)}`,
                            };
                            emitActivity(`API error — retrying (${info.attempt}/${info.maxRetries})…`);
                        },
                    });
                    llmSucceeded = true;
                }
                catch (err) {
                    if (signal.aborted) {
                        aborted = true;
                        finalText = accumulatedFinalPrefix + (stepStreamText || '');
                        break;
                    }
                    if (!overflowCompacted && isContextOverflowError(err)) {
                        overflowCompacted = true;
                        const compacted = await runAutoCompaction();
                        if (compacted)
                            continue;
                    }
                    const isRetryable = (err instanceof ProviderStreamError && err.retryable) || isTransientNetworkError(err);
                    if (isRetryable && transientRetries < maxTransientRetries) {
                        transientRetries++;
                        stepStreamText = '';
                        lastStepStreamText = '';
                        if (accumulatedFinalPrefix) {
                            wordPacer.pushTarget(accumulatedFinalPrefix);
                        }
                        const errMsg = err instanceof Error ? err.message : String(err);
                        steps[0] = {
                            ...steps[0],
                            detail: `Stream interrupted (${errMsg.slice(0, 60)}) — retrying (${transientRetries}/${maxTransientRetries})…`,
                        };
                        emitActivity(`Stream interrupted — retrying (${transientRetries}/${maxTransientRetries})…`);
                        const waitMs = params.llmRunner ? 20 : 1200 * transientRetries;
                        await new Promise((resolve) => {
                            if (signal.aborted) {
                                resolve();
                                return;
                            }
                            const timer = setTimeout(() => {
                                signal.removeEventListener('abort', onStop);
                                resolve();
                            }, waitMs);
                            const onStop = () => {
                                clearTimeout(timer);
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
                    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
                    const message = err instanceof Error ? err.message : String(err);
                    const partialText = accumulatedFinalPrefix + (lastStepStreamText || '');
                    const failedSteps = steps.map((st, idx) => idx === 0
                        ? { ...st, duration: `${elapsedSec}s`, startedAtMs: undefined, status: 'error' }
                        : { ...st, startedAtMs: undefined });
                    const failedActivity = {
                        summary: 'Request failed',
                        totalDuration: `${elapsedSec}s`,
                        steps: failedSteps,
                    };
                    throw new AgentTurnError({
                        message,
                        partialText,
                        toolMessages: turnToolMessages,
                        activity: failedActivity,
                        retryable: isRetryable,
                    });
                }
            }
            if (aborted || !llmSucceeded) {
                break;
            }
            const stepElapsed = ((Date.now() - stepStart) / 1000).toFixed(1);
            if (result.thinking && !accThinking) {
                accThinking = result.thinking;
            }
            steps[0] = {
                ...steps[0],
                status: 'done',
                startedAtMs: undefined,
                duration: `${stepElapsed}s`,
                detail: accThinking
                    ? accThinking.replace(/\s+/g, ' ').trim().slice(0, 120)
                    : `Model: ${modelId}`,
            };
            const convoTokens = estimateTextTokens(historyMsgs
                .map((m) => (m.role === 'user' || m.role === 'assistant' ? m.content : ''))
                .join('\n') +
                '\n' +
                userPrompt);
            const toolTokens = estimateToolMessagesTokens(turnToolMessages);
            onStepUsage?.(result.usage, {
                systemTokens: baseSysTokens,
                fileTokens,
                conversationTokens: convoTokens,
                toolTokens,
                outputTokens: result.usage.outputTokens + result.usage.reasoningTokens,
            });
            const stepText = result.text || stepStreamText;
            finalText = accumulatedFinalPrefix + stepText;
            if (!isWrapUpStep &&
                result.toolCalls.length === 0 &&
                result.stopReason === 'max_tokens' &&
                outputContinuations < MAX_OUTPUT_CONTINUATIONS) {
                outputContinuations++;
                accumulatedFinalPrefix = finalText;
                workingMessages.push({
                    role: 'assistant',
                    content: stepText,
                });
                workingMessages.push({
                    role: 'user',
                    content: 'Continue from where you left off without repeating earlier text.',
                });
                continue;
            }
            if (isWrapUpStep || result.toolCalls.length === 0) {
                if (finalText) {
                    wordPacer.pushTarget(finalText);
                    await wordPacer.drain();
                }
                break;
            }
            accumulatedFinalPrefix = '';
            if (finalText) {
                wordPacer.pushTarget(finalText);
                wordPacer.flushNow();
            }
            // Assistant emitted tool calls
            const assistantMsg = {
                role: 'assistant',
                content: result.text || '',
                ...(result.thinking ? { thinking: result.thinking } : {}),
                toolCalls: result.toolCalls,
            };
            workingMessages.push(assistantMsg);
            turnToolMessages.push(assistantMsg);
            const prepared = result.toolCalls.map((call) => {
                const rep = repairAndValidateToolCall(call, registry);
                if (!rep.ok) {
                    return {
                        call,
                        validationError: rep.error,
                        isConcurrencySafe: true,
                    };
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
            let rejectedBatch = false;
            const recordToolOutcome = (call, content, isError, toolAttachments, readEvidence) => {
                const msg = {
                    role: 'tool',
                    toolCallId: call.id,
                    toolName: call.name,
                    content,
                    ...(isError ? { isError: true } : {}),
                    ...(toolAttachments && toolAttachments.length > 0 ? { attachments: toolAttachments } : {}),
                    ...(!isError && readEvidence ? { readEvidence } : {}),
                };
                resultsByCallId.set(call.id, msg);
                recentClassifierContext.push({
                    role: 'tool',
                    summary: `${call.name}: ${content.slice(0, 120)}`,
                });
                if (recentClassifierContext.length > 10) {
                    recentClassifierContext.splice(0, recentClassifierContext.length - 10);
                }
            };
            const executePreparedItem = async (item) => {
                const { call, tool, input, validationError } = item;
                if (signal.aborted) {
                    aborted = true;
                    return;
                }
                if (rejectedBatch) {
                    recordToolOutcome(call, '[Skipped after earlier tool rejection]', true);
                    return;
                }
                if (validationError || !tool || !input) {
                    steps.push({
                        kind: tool?.activityKind ?? 'run',
                        title: `${call.name} (invalid arguments)`,
                        detail: validationError ?? 'Invalid parameters',
                        duration: '0ms',
                        status: 'error',
                    });
                    emitActivity(`Running ${call.name}…`);
                    recordToolOutcome(call, validationError ?? 'Invalid tool arguments.', true);
                    return;
                }
                const stepIndex = steps.length;
                const preview = tool.formatApprovalPreview?.(input, toolCtx) ?? {
                    target: call.name,
                };
                steps.push({
                    kind: tool.activityKind,
                    title: preview.target,
                    detail: permissionConfig.tier === 'automatic'
                        ? 'Checking safety…'
                        : preview.detail,
                    duration: '…',
                    startedAtMs: Date.now(),
                    status: 'running',
                });
                emitActivity(`Running ${tool.name}…`);
                const perm = await evaluatePermission({
                    tool,
                    input,
                    ctx: toolCtx,
                    config: permissionConfig,
                    sessionState: permissionSessionState,
                    recentHistory: recentClassifierContext.slice(-8),
                    classifierRunner,
                });
                if (perm.classifierUsage) {
                    onStepUsage?.(perm.classifierUsage, {
                        systemTokens: baseSysTokens,
                        fileTokens,
                        conversationTokens: convoTokens,
                        toolTokens,
                        outputTokens: perm.classifierUsage.outputTokens + perm.classifierUsage.reasoningTokens,
                    });
                }
                if (perm.behavior === 'deny') {
                    steps[stepIndex] = {
                        ...steps[stepIndex],
                        detail: perm.reason,
                        duration: '0ms',
                        startedAtMs: undefined,
                        status: 'error',
                    };
                    emitActivity(`Blocked ${tool.name}`);
                    recordToolOutcome(call, perm.reason, true);
                    return;
                }
                if (perm.behavior === 'ask') {
                    steps[stepIndex] = {
                        ...steps[stepIndex],
                        detail: 'Waiting for user approval…',
                    };
                    emitActivity(`Awaiting approval: ${tool.name}`);
                    const resp = await onRequestApproval({
                        callId: call.id,
                        toolName: tool.name,
                        activityKind: tool.activityKind,
                        preview,
                        reason: perm.reason,
                        source: perm.source,
                        suggestedSessionRule: perm.suggestedSessionRule,
                    });
                    if (resp.action === 'abort' || signal.aborted) {
                        aborted = true;
                        steps[stepIndex] = {
                            ...steps[stepIndex],
                            detail: 'Aborted by user',
                            duration: '0ms',
                            startedAtMs: undefined,
                            status: 'error',
                        };
                        recordToolOutcome(call, '[Aborted by user]', true);
                        return;
                    }
                    if (resp.action === 'reject') {
                        rejectedBatch = true;
                        const msg = resp.feedback?.trim()
                            ? `User rejected this action with feedback: ${resp.feedback.trim()}`
                            : 'User rejected this action.';
                        steps[stepIndex] = {
                            ...steps[stepIndex],
                            detail: msg,
                            duration: '0ms',
                            startedAtMs: undefined,
                            status: 'error',
                        };
                        emitActivity(`Rejected ${tool.name}`);
                        recordToolOutcome(call, msg, true);
                        return;
                    }
                    if (resp.action === 'allow-session' && resp.rule.trim()) {
                        if (!permissionSessionState.sessionAllowRules.includes(resp.rule.trim())) {
                            permissionSessionState.sessionAllowRules.push(resp.rule.trim());
                        }
                    }
                    recordUserApproval(permissionSessionState);
                }
                if (!workspace.ssh) {
                    const preHook = await runHooks('PreToolUse', { sessionId, toolName: tool.name, input }, workspace.cwd, signal);
                    if (preHook.blocked) {
                        const blockMsg = preHook.reason || `PreToolUse hook blocked ${tool.name}`;
                        steps[stepIndex] = {
                            ...steps[stepIndex],
                            kind: 'hook',
                            title: `${tool.name} (hook blocked)`,
                            detail: blockMsg,
                            duration: '0ms',
                            startedAtMs: undefined,
                            status: 'error',
                        };
                        emitActivity(`Hook blocked ${tool.name}`);
                        recordToolOutcome(call, blockMsg, true);
                        return;
                    }
                }
                const execStart = Date.now();
                steps[stepIndex] = {
                    ...steps[stepIndex],
                    detail: preview.detail,
                    status: 'running',
                };
                emitActivity(`Running ${tool.name}…`);
                try {
                    const execRes = await tool.execute(input, toolCtx);
                    const durMs = Date.now() - execStart;
                    const durLabel = durMs < 1000 ? `${durMs}ms` : `${(durMs / 1000).toFixed(1)}s`;
                    let outputBody = execRes.output;
                    let lspDiagSummary;
                    if (!execRes.isError &&
                        !workspace.ssh &&
                        lspManager &&
                        (tool.name === 'edit' || tool.name === 'write' || tool.name === 'patch')) {
                        const mutatedPaths = [];
                        if (tool.name === 'patch') {
                            for (const p of parseMultiFilePatch(String(input.patch ?? ''))) {
                                if (p.kind === 'add' || p.kind === 'update') {
                                    mutatedPaths.push(resolveToolPath(p.relPath, workspace.cwd));
                                }
                            }
                        }
                        else if (typeof input.path === 'string' && input.path.trim()) {
                            mutatedPaths.push(resolveToolPath(input.path.trim(), workspace.cwd));
                        }
                        const diagLines = [];
                        let errCount = 0;
                        let warnCount = 0;
                        for (const abs of mutatedPaths.slice(0, 4)) {
                            if (!lspManager.hasServerForFile(abs))
                                continue;
                            const diags = await lspManager.syncFileAndGetDiagnostics(abs, 500);
                            const rel = toDisplayRelPath(abs, workspace.cwd);
                            for (const d of diags) {
                                if (d.severity === 'error')
                                    errCount++;
                                else if (d.severity === 'warning')
                                    warnCount++;
                                if ((d.severity === 'error' || d.severity === 'warning') && diagLines.length < 10) {
                                    diagLines.push(`${rel}:${d.line}:${d.character} [${d.severity}] ${d.message}`);
                                }
                            }
                        }
                        if (diagLines.length > 0) {
                            outputBody = `${outputBody}\n\n[LSP diagnostics]\n${diagLines.join('\n')}`;
                            lspDiagSummary = `${errCount} error${errCount === 1 ? '' : 's'}${warnCount > 0 ? `, ${warnCount} warning${warnCount === 1 ? '' : 's'}` : ''}`;
                        }
                    }
                    if (!workspace.ssh) {
                        const postEvent = execRes.isError ? 'PostToolUseFailure' : 'PostToolUse';
                        const postHook = await runHooks(postEvent, {
                            sessionId,
                            toolName: tool.name,
                            input,
                            isError: Boolean(execRes.isError),
                            outputPreview: outputBody.slice(0, 1000),
                        }, workspace.cwd, signal);
                        if (postHook.additionalContext.length > 0) {
                            outputBody = `${outputBody}\n\n[Hook context]\n${postHook.additionalContext.join('\n')}`;
                        }
                    }
                    const finalOut = execRes.skipOutputTruncation
                        ? { content: outputBody || `(${tool.name} completed with no output)` }
                        : finalizeToolOutput({
                            toolName: tool.name,
                            callId: call.id,
                            sessionId,
                            output: outputBody,
                            maxChars: tool.maxResultChars,
                            mode: tool.truncationMode,
                        });
                    steps[stepIndex] = {
                        kind: tool.activityKind,
                        title: execRes.activityTitle,
                        detail: lspDiagSummary ?? execRes.activityDetail ?? preview.detail,
                        duration: durLabel,
                        startedAtMs: undefined,
                        diffStats: execRes.diffStats,
                        status: execRes.isError ? 'error' : 'done',
                    };
                    emitActivity(`Ran ${tool.name}`);
                    if (!execRes.isError &&
                        (tool.name === 'edit' ||
                            tool.name === 'write' ||
                            tool.name === 'patch' ||
                            tool.name === 'notebook_edit')) {
                        onToolMutated?.(tool.name);
                    }
                    recordToolOutcome(call, finalOut.content, Boolean(execRes.isError), execRes.attachments, tool.name === 'read' && finalOut.content === execRes.output ? execRes.readEvidence : undefined);
                }
                catch (err) {
                    const durMs = Date.now() - execStart;
                    const errText = `Tool "${tool.name}" failed: ${err instanceof Error ? err.message : String(err)}`;
                    if (!workspace.ssh) {
                        await runHooks('PostToolUseFailure', { sessionId, toolName: tool.name, input, isError: true, outputPreview: errText }, workspace.cwd, signal).catch(() => { });
                    }
                    steps[stepIndex] = {
                        ...steps[stepIndex],
                        detail: errText.slice(0, 120),
                        duration: `${durMs}ms`,
                        startedAtMs: undefined,
                        status: 'error',
                    };
                    emitActivity(`${tool.name} failed`);
                    recordToolOutcome(call, errText, true);
                }
            };
            for (const batch of batches) {
                if (aborted || signal.aborted) {
                    aborted = true;
                    break;
                }
                if (batch.concurrent) {
                    await Promise.all(batch.items.map((it) => executePreparedItem(it)));
                }
                else {
                    for (const it of batch.items) {
                        await executePreparedItem(it);
                        if (aborted || signal.aborted) {
                            aborted = true;
                            break;
                        }
                    }
                }
            }
            // Guarantee 1-to-1 tool result message for EVERY toolCall in original block order
            for (const call of result.toolCalls) {
                const existing = resultsByCallId.get(call.id);
                const msg = existing ?? {
                    role: 'tool',
                    toolCallId: call.id,
                    toolName: call.name,
                    content: aborted
                        ? '[Aborted by user]'
                        : '[Skipped after earlier tool rejection]',
                    isError: true,
                };
                workingMessages.push(msg);
                turnToolMessages.push(msg);
            }
            if (aborted) {
                break;
            }
            const steering = drainSteeringMessages?.() ?? [];
            for (const msg of steering) {
                const clean = msg.trim();
                if (!clean)
                    continue;
                const steerMsg = { role: 'user', content: `[User steering] ${clean}` };
                workingMessages.push(steerMsg);
                turnToolMessages.push(steerMsg);
                steps.push({
                    kind: 'thinking',
                    title: 'User steering applied',
                    detail: clean.slice(0, 100),
                    duration: '0ms',
                    status: 'done',
                });
                emitActivity('Applied user steering…');
            }
        }
    }
    finally {
        wordPacer.dispose();
    }
    const totalElapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    if (steps[0]?.status === 'running') {
        steps[0] = {
            ...steps[0],
            status: 'done',
            startedAtMs: undefined,
            duration: `${totalElapsed}s`,
        };
    }
    const finalActivity = {
        summary: summarizeActivitySteps(steps, totalElapsed, aborted),
        totalDuration: `${totalElapsed}s`,
        steps,
    };
    onActivityUpdate?.(finalActivity);
    return {
        text: finalText || (aborted ? '[Generation stopped by user]' : '(empty response)'),
        thinking: accThinking,
        activity: finalActivity,
        toolMessages: turnToolMessages,
        aborted,
    };
}
