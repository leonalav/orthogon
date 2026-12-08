import { jsx as _jsx } from "react/jsx-runtime";
import fs from 'node:fs';
import path from 'node:path';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApp, useInput, useStdout } from 'ink';
import { AgentTurnError, reconstructHistoryMessages, runAgentTurn, } from './core/agent.js';
import { compactConversation } from './core/compaction.js';
import { collectRecentAssistantReplies, copyTextToClipboard, DEFAULT_RESPONSE_FILENAME, extractCodeBlocks, parseCopyArgs, writeCopyFallbackFile, } from './core/clipboard.js';
import { getSlashCommands } from './core/commands.js';
import { addPermissionAllowRule, addPermissionDenyRule, addRecentWorkspace, getActiveModel, getAllSelectedModels, removeModelOverride, removePermissionRule, saveConfig, setActiveModel, setClassifierModelKey, setCopyFullResponse, setEffortLevel, setModelOverride, setOrchestratorModelBindings, setPermissionTier, setPlanModelBindings, setSandboxMode, upsertProviderConfig, } from './core/config.js';
import { parseModeCommandArgs } from './core/orchestrator/commandParser.js';
import { validateModeModelConfig } from './core/orchestrator/configGate.js';
import { AgentInterruptedError, buildFinalRunReport, ModeConfigGateError, resumeAgentRun, runAgentEngine, } from './core/orchestrator/engine.js';
import { applyOrchestratorEvent, createInitialTreeViewState, OrchestratorEventBus, } from './core/orchestrator/events.js';
import { buildOrchestratorConversationContext, classifyOrchestratorFollowUp, findLatestSessionOrchestratorRunId, mergeOrchestratorUsageIntoSession, pickOrchestratorResumeRunId, resolveSessionResumeTarget, } from './core/orchestrator/sessionSync.js';
import { findLatestInterruptedRun, getRunDir, listRunStates, loadContinuationCheckpoint, loadRunState, NON_TERMINAL_FSM_STATES, saveRunState, } from './core/orchestrator/stateStore.js';
import { computePhaseDiff } from './core/orchestrator/workspaceGuard.js';
import { getEnabledInstalledSkills, getEnabledMcpServers, splitCommandArgs } from './core/customize.js';
import { getSupportedEfforts, parseEffortArg, reconcileEffort, } from './core/effort.js';
import { createEmptyFileHistoryState, createTurnMutationTracker, fileHistoryMakeTurnSnapshot, fileHistoryRewind, pruneUnreferencedBackups, truncateFileHistoryAfterRevert, } from './core/fileHistory.js';
import { listWorkspaceFilesAsync } from './core/files.js';
import { generateSessionTitle, } from './core/llm.js';
import { loadHooksConfig, runHooks } from './core/hooks.js';
import { discoverProjectInstructions } from './core/instructions.js';
import { LspManager } from './core/lsp.js';
import { McpRuntimeManager } from './core/mcpClient.js';
import { toAttachmentSummary, } from './core/media.js';
import { isPdfAttachment } from './core/pdfAttachments.js';
import { getProjectMemoryDir, listMemoryFiles } from './core/memory.js';
import { BackgroundProcessManager, } from './core/processManager.js';
import { SshWorkspaceClient } from './core/sshTransport.js';
import { createWorktree, listWorktrees, removeWorktree } from './core/worktree.js';
import { createPermissionSessionState, parsePermissionTierArg, PERMISSION_TIER_META, resetPermissionSessionState, } from './core/permissions.js';
import { refreshPricingCatalog, resolveModelPricing, } from './core/pricing.js';
import { createNewSession, deleteSession, deriveFallbackTitle, isRevertibleUserEntry, listSessions, loadSession, matchesSessionWorkspace, saveSessionAsync, } from './core/sessions.js';
import { createDefaultToolRegistry } from './core/tools/builtin/index.js';
import { FileStateCache } from './core/tools/fileState.js';
import { computeContextPercent, createEmptySessionUsage, formatTokenCount, recordTurnUsage, } from './core/usage.js';
import { createSshWorkspaceInfo, expandTilde, inspectWorkspace, } from './core/workspace.js';
import { createAgentInspectorState, } from './ui/components/AgentInspectorView.js';
import { CTRL_C_EXIT_WINDOW_MS, isWithinCtrlCExitWindow, } from './ui/components/Composer.js';
import { describeLogoCapabilities, detectLogoProtocol, parseLogoMode, } from './ui/logo/capabilities.js';
import { KITTY_CLEAR_IMAGES } from './ui/logo/protocols.js';
import { ConfigureScreen } from './ui/screens/ConfigureScreen.js';
import { CostScreen } from './ui/screens/CostScreen.js';
import { CustomizeScreen } from './ui/screens/CustomizeScreen.js';
import { LoadingScreen } from './ui/screens/LoadingScreen.js';
import { ModeConfigWizardScreen } from './ui/screens/ModeConfigWizardScreen.js';
import { ModelScreen } from './ui/screens/ModelScreen.js';
import { PermissionsScreen } from './ui/screens/PermissionsScreen.js';
import { ReceptionScreen } from './ui/screens/ReceptionScreen.js';
import { ResumeScreen } from './ui/screens/ResumeScreen.js';
import { SessionScreen } from './ui/screens/SessionScreen.js';
import { UsageScreen } from './ui/screens/UsageScreen.js';
import { EngineerModeScreen } from './ui/screens/EngineerModeScreen.js';
import { isEngineerRunCommand, runEngineerEntry } from './core/engineer/entry.js';
import { WorkspaceScreen } from './ui/screens/WorkspaceScreen.js';
const MODE_ORDER = ['CODE', 'PLAN', 'ASK'];
function readMentionedFiles(prompt, workspace) {
    if (workspace.ssh)
        return [];
    const mentions = Array.from(prompt.matchAll(/@([^\s]+)/g)).map((m) => m[1]);
    const unique = Array.from(new Set(mentions)).slice(0, 3);
    const results = [];
    for (const rel of unique) {
        const abs = path.resolve(workspace.cwd, rel);
        try {
            const stat = fs.statSync(abs);
            if (!stat.isFile() || stat.size > 128 * 1024)
                continue;
            const content = fs.readFileSync(abs, 'utf8');
            const lines = content ? content.split(/\r?\n/).length : 0;
            results.push({
                relPath: rel,
                lines,
                snippet: content.slice(0, 6000),
            });
        }
        catch {
            // skip unreadable/missing path
        }
    }
    return results;
}
function buildInitialActivity(mode, effort, modelId, readFiles, skillLoaded) {
    const steps = [
        {
            kind: 'thinking',
            title: `Reasoning in ${mode} mode (effort: ${effort})`,
            detail: modelId ? `Model: ${modelId}` : 'No model configured',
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
    return {
        summary: readFiles.length > 0
            ? `Thinking · Read ${readFiles.length} file${readFiles.length === 1 ? '' : 's'}`
            : 'Thinking…',
        totalDuration: 'live',
        steps,
    };
}
function restoreTtyInput() {
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
        try {
            process.stdin.setRawMode(true);
            process.stdin.resume();
        }
        catch {
            // Ignore TTY restore errors
        }
    }
}
export const App = ({ workspace: initialWorkspace, initialConfig, initialLogoMode = 'auto', skipSplash = false, fast = false, holdLoading = false, initialSessionId, openResumeScreen = false, initialResumeQuery = '', }) => {
    const { exit } = useApp();
    const { stdout } = useStdout();
    const [workspace, setWorkspace] = useState(initialWorkspace);
    const [screen, setScreen] = useState(skipSplash ? 'fresh' : 'loading');
    const [engineerView, setEngineerView] = useState({ running: false });
    const engineerAbort = useRef(null);
    const [returnScreen, setReturnScreen] = useState('fresh');
    const [config, setConfig] = useState(initialConfig);
    const [customizeRevision, setCustomizeRevision] = useState(0);
    const [pricingRevision, setPricingRevision] = useState(0);
    const [filesRevision, setFilesRevision] = useState(0);
    const [effortOpen, setEffortOpen] = useState(false);
    const [resumeInitialQuery, setResumeInitialQuery] = useState(initialResumeQuery);
    const [orchestratorCostSynced, setOrchestratorCostSynced] = useState(false);
    const [pendingApproval, setPendingApproval] = useState(null);
    const approvalResolverRef = useRef(null);
    const [pendingQuestion, setPendingQuestion] = useState(null);
    const questionResolverRef = useRef(null);
    const [pendingPlanApproval, setPendingPlanApproval] = useState(null);
    const planApprovalResolverRef = useRef(null);
    const [pendingInterruptResume, setPendingInterruptResume] = useState(null);
    const [orchestratorTree, setOrchestratorTree] = useState(null);
    const [orchestratorTreeCollapsed, setOrchestratorTreeCollapsed] = useState(false);
    const [inspectedRole, setInspectedRole] = useState(null);
    const [inspectorState, setInspectorState] = useState(null);
    const [modeConfigState, setModeConfigState] = useState(null);
    const [tasksOpen, setTasksOpen] = useState(false);
    const [backgroundTasks, setBackgroundTasks] = useState([]);
    const pendingSteeringRef = useRef([]);
    const [queuedSteeringCount, setQueuedSteeringCount] = useState(0);
    const processManagerRef = useRef(null);
    if (!processManagerRef.current) {
        processManagerRef.current = new BackgroundProcessManager();
    }
    const lspManagerRef = useRef(null);
    if (!lspManagerRef.current) {
        lspManagerRef.current = new LspManager(initialWorkspace.cwd);
    }
    const sshClientRef = useRef(initialWorkspace.ssh ? new SshWorkspaceClient(initialWorkspace.ssh) : null);
    const [revertState, setRevertState] = useState(null);
    const [copyState, setCopyState] = useState(null);
    const [composerSeed, setComposerSeed] = useState(null);
    const seedNonceRef = useRef(1);
    const [clearDraftNonce, setClearDraftNonce] = useState(0);
    const composerHasDraftRef = useRef(false);
    const handleHasDraftChange = useCallback((hasDraft) => {
        composerHasDraftRef.current = hasDraft;
    }, []);
    const lastCtrlCAtRef = useRef(0);
    const ctrlCTimerRef = useRef(null);
    const [ctrlCExitHint, setCtrlCExitHint] = useState(false);
    const [mode, setMode] = useState('CODE');
    const [logoModeOverride, setLogoModeOverride] = useState(initialLogoMode);
    const [dims, setDims] = useState(() => ({
        cols: stdout?.columns ?? 80,
        rows: stdout?.rows ?? 24,
    }));
    const slashCommands = useMemo(() => getSlashCommands(workspace.cwd), [workspace.cwd, customizeRevision]);
    const [workspaceFiles, setWorkspaceFiles] = useState([]);
    useEffect(() => {
        if (workspace.ssh) {
            setWorkspaceFiles([]);
            return;
        }
        let cancelled = false;
        void listWorkspaceFilesAsync(workspace.cwd).then((files) => {
            if (!cancelled)
                setWorkspaceFiles(files);
        });
        return () => {
            cancelled = true;
        };
    }, [workspace.cwd, workspace.ssh, filesRevision]);
    const toolRegistry = useMemo(() => createDefaultToolRegistry(), []);
    const mcpManagerRef = useRef(null);
    const [mcpStatuses, setMcpStatuses] = useState([]);
    const fileStateRef = useRef(new FileStateCache(100));
    const permSessionRef = useRef(createPermissionSessionState());
    const syncMcpRuntime = useCallback(async () => {
        const mgr = mcpManagerRef.current ?? (mcpManagerRef.current = new McpRuntimeManager());
        const statuses = await mgr.syncServers(getEnabledMcpServers());
        const rawTools = mgr.getTools();
        const shouldDefer = rawTools.length > 10;
        toolRegistry.replaceDynamicTools(shouldDefer ? rawTools.map((t) => ({ ...t, deferred: true })) : rawTools);
        setMcpStatuses(statuses);
        return statuses;
    }, [toolRegistry]);
    const workspaceMetaCounts = useMemo(() => {
        if (workspace.ssh)
            return { instructions: 0, memories: 0 };
        return {
            instructions: discoverProjectInstructions(workspace.cwd).length,
            memories: listMemoryFiles(workspace.cwd).length,
        };
    }, [workspace.cwd, workspace.ssh, filesRevision]);
    useEffect(() => {
        if (workspace.ssh)
            return;
        void runHooks('SessionStart', { cwd: workspace.cwd }, workspace.cwd).catch(() => { });
    }, [workspace.cwd, workspace.ssh]);
    useEffect(() => {
        void syncMcpRuntime();
    }, [customizeRevision, syncMcpRuntime]);
    useEffect(() => {
        const mgr = processManagerRef.current;
        if (mgr) {
            mgr.setOnChange(() => {
                setBackgroundTasks(mgr.list());
            });
        }
        return () => {
            void mcpManagerRef.current?.dispose();
            processManagerRef.current?.stopAll();
            lspManagerRef.current?.dispose();
        };
    }, []);
    const protocol = useMemo(() => detectLogoProtocol(logoModeOverride), [logoModeOverride]);
    const activeModel = useMemo(() => getActiveModel(config), [config]);
    const activeModelLabel = activeModel ? activeModel.modelId : null;
    const activeProvider = useMemo(() => activeModel
        ? config.providers.find((p) => p.id === activeModel.providerId) ?? null
        : null, [activeModel, config.providers]);
    const supportedEfforts = useMemo(() => getSupportedEfforts(activeProvider?.kind ?? null, activeModel?.modelId ?? null), [activeModel?.modelId, activeProvider?.kind]);
    const effectiveEffort = useMemo(() => reconcileEffort(config.effort, supportedEfforts), [config.effort, supportedEfforts]);
    const resolvedPricing = useMemo(() => resolveModelPricing({
        config,
        provider: activeProvider,
        modelId: activeModelLabel,
        modelKey: activeModel?.key ?? null,
    }), [activeModel?.key, activeModelLabel, activeProvider, config, pricingRevision]);
    useEffect(() => {
        refreshPricingCatalog()
            .then((res) => {
            if (res.updated)
                setPricingRevision((n) => n + 1);
        })
            .catch(() => {
            // Offline / background refresh failure is silent
        });
    }, []);
    const [session, setSession] = useState(() => createNewSession({
        workspacePath: initialWorkspace.ssh ? initialWorkspace.displayPath : initialWorkspace.cwd,
        modelId: activeModelLabel,
        providerName: activeModel?.providerName ?? null,
        mode: 'CODE',
        effort: effectiveEffort,
    }));
    const sessionRef = useRef(session);
    useEffect(() => {
        sessionRef.current = session;
    }, [session]);
    const [isStreaming, setIsStreaming] = useState(false);
    const isStreamingRef = useRef(false);
    const [isNamingTitle, setIsNamingTitle] = useState(false);
    const streamAbortRef = useRef(null);
    useEffect(() => {
        if (!stdout)
            return;
        const onResize = () => {
            setDims({
                cols: stdout.columns ?? 80,
                rows: stdout.rows ?? 24,
            });
        };
        stdout.on('resize', onResize);
        return () => {
            stdout.off('resize', onResize);
        };
    }, [stdout]);
    const clearNativeGraphics = useCallback(() => {
        if (!stdout || !stdout.isTTY || protocol === 'braille')
            return;
        try {
            if (protocol === 'kitty') {
                stdout.write(KITTY_CLEAR_IMAGES);
            }
            stdout.write('\x1b[2J\x1b[H');
        }
        catch {
            // Ignore cleanup errors
        }
    }, [protocol, stdout]);
    useEffect(() => {
        return () => {
            if (ctrlCTimerRef.current) {
                clearTimeout(ctrlCTimerRef.current);
            }
        };
    }, []);
    const abortActiveStream = useCallback(() => {
        setRevertState(null);
        setCopyState(null);
        setTasksOpen(false);
        setPendingInterruptResume(null);
        pendingSteeringRef.current = [];
        setQueuedSteeringCount(0);
        if (questionResolverRef.current) {
            const resolveQuestion = questionResolverRef.current;
            questionResolverRef.current = null;
            setPendingQuestion(null);
            resolveQuestion({ selected: [], cancelled: true });
        }
        if (approvalResolverRef.current) {
            const resolveApproval = approvalResolverRef.current;
            approvalResolverRef.current = null;
            setPendingApproval(null);
            resolveApproval({ action: 'abort' });
        }
        if (planApprovalResolverRef.current) {
            const resolvePlan = planApprovalResolverRef.current;
            planApprovalResolverRef.current = null;
            setPendingPlanApproval(null);
            resolvePlan({ action: 'cancel' });
        }
        if (streamAbortRef.current) {
            streamAbortRef.current.abort();
            streamAbortRef.current = null;
        }
        isStreamingRef.current = false;
    }, []);
    const handleResolveApproval = useCallback((res) => {
        const resolver = approvalResolverRef.current;
        approvalResolverRef.current = null;
        setPendingApproval(null);
        resolver?.(res);
    }, []);
    const handleResolveQuestion = useCallback((res) => {
        const resolver = questionResolverRef.current;
        questionResolverRef.current = null;
        setPendingQuestion(null);
        resolver?.(res);
    }, []);
    const handleResolvePlanApproval = useCallback((decision) => {
        const resolver = planApprovalResolverRef.current;
        planApprovalResolverRef.current = null;
        setPendingPlanApproval(null);
        resolver?.(decision);
    }, []);
    const handleQueueSteering = useCallback((text) => {
        const clean = text.trim();
        if (!clean)
            return;
        pendingSteeringRef.current.push(clean);
        setQueuedSteeringCount(pendingSteeringRef.current.length);
    }, []);
    useInput((input, key) => {
        if (key.ctrl && input.toLowerCase() === 'c') {
            const now = Date.now();
            if (isWithinCtrlCExitWindow(lastCtrlCAtRef.current, now)) {
                lastCtrlCAtRef.current = 0;
                if (ctrlCTimerRef.current) {
                    clearTimeout(ctrlCTimerRef.current);
                    ctrlCTimerRef.current = null;
                }
                setCtrlCExitHint(false);
                abortActiveStream();
                clearNativeGraphics();
                exit();
                return;
            }
            lastCtrlCAtRef.current = now;
            setCtrlCExitHint(true);
            if (ctrlCTimerRef.current) {
                clearTimeout(ctrlCTimerRef.current);
            }
            ctrlCTimerRef.current = setTimeout(() => {
                ctrlCTimerRef.current = null;
                lastCtrlCAtRef.current = 0;
                setCtrlCExitHint(false);
            }, CTRL_C_EXIT_WINDOW_MS);
            if (composerHasDraftRef.current) {
                composerHasDraftRef.current = false;
                setClearDraftNonce((n) => n + 1);
            }
            if (streamAbortRef.current ||
                questionResolverRef.current ||
                approvalResolverRef.current ||
                planApprovalResolverRef.current ||
                isStreaming) {
                abortActiveStream();
            }
            setEffortOpen(false);
            setRevertState(null);
            setCopyState(null);
            setTasksOpen(false);
            setPendingInterruptResume(null);
            setInspectorState(null);
            setInspectedRole(null);
            return;
        }
        if (lastCtrlCAtRef.current !== 0) {
            lastCtrlCAtRef.current = 0;
            if (ctrlCTimerRef.current) {
                clearTimeout(ctrlCTimerRef.current);
                ctrlCTimerRef.current = null;
            }
            setCtrlCExitHint(false);
        }
    }, { isActive: true });
    const handleLoadingComplete = useCallback(() => {
        clearNativeGraphics();
        setScreen('fresh');
    }, [clearNativeGraphics]);
    const handleCycleMode = useCallback(() => {
        setMode((prev) => MODE_ORDER[(MODE_ORDER.indexOf(prev) + 1) % MODE_ORDER.length]);
    }, []);
    const startBrandNewSession = useCallback(() => {
        abortActiveStream();
        clearNativeGraphics();
        fileStateRef.current.clear();
        resetPermissionSessionState(permSessionRef.current);
        setIsStreaming(false);
        setIsNamingTitle(false);
        setEffortOpen(false);
        setRevertState(null);
        setCopyState(null);
        setPendingInterruptResume(null);
        setPendingPlanApproval(null);
        setOrchestratorTree(null);
        setOrchestratorTreeCollapsed(false);
        setInspectorState(null);
        setInspectedRole(null);
        setOrchestratorCostSynced(false);
        const fresh = createNewSession({
            workspacePath: workspace.ssh ? workspace.displayPath : workspace.cwd,
            modelId: activeModelLabel,
            providerName: activeModel?.providerName ?? null,
            mode,
            effort: effectiveEffort,
        });
        sessionRef.current = fresh;
        setSession(fresh);
        setScreen('fresh');
    }, [
        abortActiveStream,
        activeModel?.providerName,
        activeModelLabel,
        clearNativeGraphics,
        effectiveEffort,
        mode,
        workspace.displayPath,
        workspace.cwd,
        workspace.ssh,
    ]);
    const appendEntries = useCallback((...newItems) => {
        const next = {
            ...sessionRef.current,
            entries: [...sessionRef.current.entries, ...newItems],
        };
        sessionRef.current = next;
        setSession(next);
        setScreen('session');
        void saveSessionAsync(next);
    }, []);
    const openModeConfigWizard = useCallback((targetMode, opts) => {
        clearNativeGraphics();
        setEffortOpen(false);
        setRevertState(null);
        setCopyState(null);
        if (screen === 'fresh' || screen === 'session') {
            setReturnScreen(screen);
        }
        setModeConfigState({
            mode: targetMode,
            notice: opts?.notice ?? null,
            pendingGoal: opts?.pendingGoal,
            pendingAutoApprove: opts?.pendingAutoApprove,
            pendingResumeRunId: opts?.pendingResumeRunId,
            pendingAttachments: opts?.pendingAttachments,
        });
        setScreen('mode-config');
    }, [clearNativeGraphics, screen]);
    const launchModeEngineRun = useCallback(async (runMode, opts, configOverride) => {
        if (isStreamingRef.current)
            return;
        const activeCfg = configOverride ?? config;
        if (workspace.ssh) {
            appendEntries({
                id: `s-${Date.now()}`,
                role: 'system',
                text: `/${runMode} multi-agent engine requires a local workspace.`,
            });
            return;
        }
        const gate = validateModeModelConfig(activeCfg, runMode);
        if (!gate.ok) {
            openModeConfigWizard(runMode, {
                notice: gate.notice,
                pendingGoal: opts.goal ?? opts.resolveFollowUpInput,
                pendingAutoApprove: opts.autoApprove,
                pendingResumeRunId: opts.resumeRunId,
                pendingAttachments: opts.attachments,
            });
            return;
        }
        isStreamingRef.current = true;
        const controller = new AbortController();
        streamAbortRef.current = controller;
        const nextAgentMode = runMode === 'orchestrator' ? 'ORCHESTRATOR' : 'PLAN';
        setMode(nextAgentMode);
        setIsStreaming(true);
        setPendingInterruptResume(null);
        setOrchestratorTreeCollapsed(false);
        setInspectorState(null);
        setInspectedRole(null);
        setOrchestratorCostSynced(false);
        const bus = new OrchestratorEventBus();
        let activeRunId = opts.resumeRunId ?? null;
        let latestTree = createInitialTreeViewState({
            runId: opts.resumeRunId ?? `${runMode}_starting`,
            mode: runMode,
            models: gate.frozenAliases,
        });
        setOrchestratorTree(latestTree);
        setScreen('session');
        let flushTimer = null;
        const scheduleFlush = () => {
            if (flushTimer)
                return;
            flushTimer = setTimeout(() => {
                flushTimer = null;
                setOrchestratorTree(latestTree);
            }, 120);
        };
        let freshUserEntryId = null;
        const activeSessionId = sessionRef.current.id;
        const unsubscribe = bus.subscribe((ev) => {
            if (ev.type === 'run_started') {
                activeRunId = ev.runId;
                if (freshUserEntryId) {
                    const runId = ev.runId;
                    const targetId = freshUserEntryId;
                    const cur = sessionRef.current;
                    if (cur.id === activeSessionId) {
                        const updated = {
                            ...cur,
                            entries: cur.entries.map((e) => e.id === targetId ? { ...e, orchestratorRunId: runId } : e),
                        };
                        sessionRef.current = updated;
                        setSession(updated);
                        void saveSessionAsync(updated);
                    }
                }
            }
            latestTree = applyOrchestratorEvent(latestTree, ev);
            scheduleFlush();
        });
        const syncRunUsageToSession = (runState) => {
            if (sessionRef.current.id !== activeSessionId)
                return;
            const merged = mergeOrchestratorUsageIntoSession(sessionRef.current, runState);
            sessionRef.current = merged;
            setSession(merged);
            setOrchestratorCostSynced(true);
            void saveSessionAsync(merged);
        };
        const approvePlan = (req) => new Promise((resolve) => {
            planApprovalResolverRef.current = resolve;
            setPendingPlanApproval(req);
        });
        try {
            // Let Ink paint the active Orchestrator state immediately before any disk I/O
            await new Promise((r) => setImmediate(r));
            if (controller.signal.aborted)
                return;
            let effectiveGoal = opts.goal;
            let effectiveConversationContext = opts.conversationContext;
            let effectiveResumeRunId = opts.resumeRunId;
            let effectiveAutoResume = opts.autoResume;
            let ownerReply;
            const attachmentSummaries = opts.attachments?.map(toAttachmentSummary);
            if (opts.resolveFollowUpInput !== undefined) {
                const sessionRunId = findLatestSessionOrchestratorRunId(sessionRef.current.entries);
                const latestRun = (sessionRunId ? loadRunState(getRunDir(workspace.cwd, sessionRunId)) : null) ??
                    findLatestInterruptedRun(workspace.cwd);
                const decision = classifyOrchestratorFollowUp({
                    input: opts.resolveFollowUpInput,
                    latestRun,
                });
                if (decision.kind === 'resume_run') {
                    effectiveResumeRunId = decision.runId;
                    ownerReply = decision.userReply;
                    effectiveAutoResume = true;
                    activeRunId = decision.runId;
                }
                else {
                    effectiveGoal = decision.goal;
                    effectiveConversationContext = buildOrchestratorConversationContext(sessionRef.current.entries, workspace.cwd);
                }
            }
            if (effectiveAutoResume && effectiveResumeRunId) {
                if (attachmentSummaries?.length) {
                    appendEntries({ id: 'u-' + Date.now(), role: 'user', text: ownerReply ?? '',
                        turnKind: 'prompt', attachments: attachmentSummaries });
                }
                const roleNote = opts.resumedRole ? ` on ${opts.resumedRole.toUpperCase()}` : '';
                appendEntries({
                    id: `s-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    role: 'system',
                    text: `Resuming /${runMode} run \`${effectiveResumeRunId}\`${roleNote}${opts.resumedFromFsmState ? ` (${opts.resumedFromFsmState})` : ''}…`,
                });
            }
            else if (effectiveResumeRunId) {
                const userEntry = {
                    id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    role: 'user',
                    text: `/${runMode} resume ${effectiveResumeRunId}`,
                    createdAt: new Date().toISOString(),
                    turnKind: 'command',
                    attachments: attachmentSummaries,
                };
                appendEntries(userEntry);
            }
            else {
                const userPromptText = `/${runMode}${opts.autoApprove ? ' --auto' : ''} ${effectiveGoal ?? ''}`.trim();
                const userEntry = {
                    id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    role: 'user',
                    text: userPromptText,
                    createdAt: new Date().toISOString(),
                    turnKind: 'prompt',
                    attachments: attachmentSummaries,
                };
                freshUserEntryId = userEntry.id;
                appendEntries(userEntry);
            }
            // Persist active mode & fallback title asynchronously so UI thread never blocks
            const curAfterAppend = sessionRef.current;
            const shouldFallbackTitle = !curAfterAppend.titleGenerated &&
                (curAfterAppend.title === 'New Chat' || curAfterAppend.title === 'Untitled Chat') &&
                Boolean(effectiveGoal?.trim());
            const syncedModeRec = {
                ...curAfterAppend,
                mode: nextAgentMode,
                ...(shouldFallbackTitle ? { title: deriveFallbackTitle(effectiveGoal) } : {}),
            };
            sessionRef.current = syncedModeRec;
            setSession(syncedModeRec);
            void saveSessionAsync(syncedModeRec);
            if (freshUserEntryId && !workspace.ssh) {
                try {
                    const snapshotted = await fileHistoryMakeTurnSnapshot({
                        sessionId: activeSessionId,
                        state: sessionRef.current.fileHistory ?? createEmptyFileHistoryState(),
                        userEntryId: freshUserEntryId,
                        workspaceCwd: workspace.cwd,
                        captureWorkspaceTree: true,
                        signal: controller.signal,
                    });
                    if (sessionRef.current.id === activeSessionId) {
                        const nextRec = { ...sessionRef.current, fileHistory: snapshotted };
                        sessionRef.current = nextRec;
                        setSession((prev) => prev.id === activeSessionId ? { ...prev, fileHistory: snapshotted } : prev);
                    }
                }
                catch {
                    // Non-fatal: snapshot errors must not block the orchestrator turn
                }
            }
            if (controller.signal.aborted)
                return;
            const trackMutation = !workspace.ssh
                ? createTurnMutationTracker({
                    sessionId: activeSessionId,
                    workspaceCwd: workspace.cwd,
                    getState: () => sessionRef.current.fileHistory ?? createEmptyFileHistoryState(),
                    setState: (nextFh) => {
                        if (sessionRef.current.id !== activeSessionId)
                            return;
                        sessionRef.current = { ...sessionRef.current, fileHistory: nextFh };
                        setSession((prev) => prev.id === activeSessionId ? { ...prev, fileHistory: nextFh } : prev);
                    },
                })
                : undefined;
            const finalState = effectiveResumeRunId
                ? await resumeAgentRun({
                    runId: effectiveResumeRunId,
                    userReply: ownerReply,
                    attachments: opts.attachments,
                    budgetOverride: opts.budgetOverride,
                    config: activeCfg,
                    workspaceCwd: workspace.cwd,
                    effort: effectiveEffort,
                    signal: controller.signal,
                    eventBus: bus,
                    sessionId: activeSessionId,
                    onBeforeFileMutate: trackMutation,
                    onApprovePlan: approvePlan,
                })
                : await runAgentEngine({
                    mode: runMode,
                    userGoal: effectiveGoal ?? '',
                    conversationContext: effectiveConversationContext,
                    attachments: opts.attachments,
                    config: activeCfg,
                    workspaceCwd: workspace.cwd,
                    effort: effectiveEffort,
                    autoApprove: Boolean(opts.autoApprove),
                    signal: controller.signal,
                    eventBus: bus,
                    sessionId: activeSessionId,
                    onBeforeFileMutate: trackMutation,
                    onApprovePlan: approvePlan,
                });
            if (flushTimer) {
                clearTimeout(flushTimer);
                flushTimer = null;
            }
            setOrchestratorTree(latestTree);
            let changedFiles = [];
            try {
                const diff = await computePhaseDiff(workspace.cwd, getRunDir(workspace.cwd, finalState.run_id), finalState.workspace.vcs_mode, finalState.workspace.run_base_ref);
                changedFiles = diff.changedFiles;
            }
            catch {
                changedFiles = finalState.phases.flatMap((p) => p.attempt_history.flatMap((a) => a.changed_files ?? []));
            }
            // Return focus to main chat so completion summary is visible without exiting inspector
            setInspectorState(null);
            setInspectedRole(null);
            if (finalState.fsm_state === 'COMPLETED') {
                setOrchestratorTreeCollapsed(true);
            }
            appendEntries({
                id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                role: 'assistant',
                orchestratorRunId: finalState.run_id,
                text: buildFinalRunReport(finalState, changedFiles),
            });
            syncRunUsageToSession(finalState);
            setFilesRevision((n) => n + 1);
        }
        catch (err) {
            if (flushTimer) {
                clearTimeout(flushTimer);
                flushTimer = null;
            }
            setOrchestratorTree(latestTree);
            setInspectorState(null);
            setInspectedRole(null);
            const failedRunId = err instanceof AgentInterruptedError ? err.runId : activeRunId;
            if (failedRunId) {
                const persistedRun = loadRunState(getRunDir(workspace.cwd, failedRunId));
                if (persistedRun) {
                    syncRunUsageToSession(persistedRun);
                }
            }
            if (err instanceof ModeConfigGateError) {
                openModeConfigWizard(err.mode, {
                    notice: err.message,
                    pendingGoal: opts.goal ?? opts.resolveFollowUpInput,
                    pendingAutoApprove: opts.autoApprove,
                    pendingResumeRunId: opts.resumeRunId,
                });
            }
            else if (err instanceof AgentInterruptedError) {
                appendEntries({
                    id: `s-${Date.now()}`,
                    role: 'system',
                    orchestratorRunId: err.runId,
                    text: `Agent got interrupted: ${err.causeMessage}. Resume?`,
                });
                setPendingInterruptResume({
                    runId: err.runId,
                    mode: err.mode,
                    role: err.role,
                    fsmState: err.fsmState,
                    phaseId: err.phaseId,
                    error: err.causeMessage,
                });
            }
            else {
                appendEntries({
                    id: `s-${Date.now()}`,
                    role: 'system',
                    ...(failedRunId ? { orchestratorRunId: failedRunId } : {}),
                    text: `Agent got interrupted: ${err instanceof Error ? err.message : String(err)}.`,
                });
            }
        }
        finally {
            unsubscribe();
            if (flushTimer)
                clearTimeout(flushTimer);
            isStreamingRef.current = false;
            setIsStreaming(false);
            streamAbortRef.current = null;
            restoreTtyInput();
        }
    }, [appendEntries, config, effectiveEffort, openModeConfigWizard, workspace.cwd, workspace.ssh]);
    const cliSessionHandledRef = useRef(false);
    const autoResumedWorkspacesRef = useRef(new Set());
    useEffect(() => {
        if ((initialSessionId || openResumeScreen) && !cliSessionHandledRef.current) {
            return;
        }
        if (screen === 'loading' || screen === 'mode-config' || workspace.ssh || isStreaming) {
            return;
        }
        if (autoResumedWorkspacesRef.current.has(workspace.cwd)) {
            return;
        }
        autoResumedWorkspacesRef.current.add(workspace.cwd);
        const interrupted = findLatestInterruptedRun(workspace.cwd);
        if (!interrupted)
            return;
        const cp = loadContinuationCheckpoint(getRunDir(workspace.cwd, interrupted.run_id));
        let restoredSession = null;
        if (cp?.sessionId) {
            restoredSession = loadSession(cp.sessionId);
        }
        if (!restoredSession) {
            const wsMatch = listSessions().find((s) => matchesSessionWorkspace(s, workspace.cwd));
            if (wsMatch) {
                restoredSession = loadSession(wsMatch.id);
            }
        }
        if (restoredSession) {
            sessionRef.current = restoredSession;
            setSession(restoredSession);
            setMode(restoredSession.mode);
        }
        const validResumeRole = (raw) => {
            const roles = [
                'orchestrator',
                'planner',
                'explorer',
                'researcher',
                'plan_reviewer',
                'coder',
                'executor',
                'verifier',
            ];
            return raw && roles.includes(raw) ? raw : undefined;
        };
        void launchModeEngineRun(interrupted.mode, {
            resumeRunId: interrupted.run_id,
            autoResume: true,
            resumedFromFsmState: interrupted.fsm_state,
            resumedRole: validResumeRole(cp?.activeRole),
        });
    }, [
        initialSessionId,
        isStreaming,
        launchModeEngineRun,
        openResumeScreen,
        screen,
        workspace.cwd,
        workspace.displayPath,
        workspace.ssh,
    ]);
    const handleRespondInterruptResume = useCallback((resume) => {
        const req = pendingInterruptResume;
        setPendingInterruptResume(null);
        if (!req)
            return;
        if (!resume) {
            appendEntries({
                id: `s-${Date.now()}`,
                role: 'system',
                text: `Stopped at ${req.role.toUpperCase()} for /${req.mode} run \`${req.runId}\`. Run \`/${req.mode} resume ${req.runId}\` to continue later.`,
            });
            return;
        }
        void launchModeEngineRun(req.mode, {
            resumeRunId: req.runId,
            autoResume: true,
            resumedFromFsmState: req.fsmState,
            resumedRole: req.role,
        });
    }, [appendEntries, launchModeEngineRun, pendingInterruptResume]);
    const handleSaveModeBindings = useCallback((targetMode, bindings) => {
        const updated = saveConfig(targetMode === 'orchestrator'
            ? setOrchestratorModelBindings(config, bindings)
            : setPlanModelBindings(config, bindings));
        setConfig(updated);
        const pending = modeConfigState;
        setModeConfigState(null);
        if (pending && (pending.pendingGoal || pending.pendingResumeRunId)) {
            void launchModeEngineRun(targetMode, {
                goal: pending.pendingGoal,
                autoApprove: pending.pendingAutoApprove,
                resumeRunId: pending.pendingResumeRunId,
                attachments: pending.pendingAttachments,
            }, updated);
            return;
        }
        if (returnScreen === 'session') {
            appendEntries({
                id: `s-${Date.now()}`,
                role: 'system',
                text: `Saved /${targetMode} role model bindings to isolated namespace (modes.${targetMode}.models).`,
            });
            return;
        }
        setScreen(returnScreen === 'mode-config' ? 'fresh' : returnScreen);
    }, [appendEntries, config, launchModeEngineRun, modeConfigState, returnScreen]);
    const toggleLatestActivity = useCallback(() => {
        if (orchestratorTree) {
            setOrchestratorTreeCollapsed((c) => !c);
            return;
        }
        setSession((prev) => {
            let targetIdx = -1;
            for (let i = prev.entries.length - 1; i >= 0; i--) {
                if (prev.entries[i].role === 'assistant' && prev.entries[i].activity) {
                    targetIdx = i;
                    break;
                }
            }
            if (targetIdx < 0)
                return prev;
            const nextEntries = prev.entries.map((item, idx) => idx === targetIdx
                ? { ...item, activityCollapsed: !(item.activityCollapsed ?? true) }
                : item);
            return { ...prev, entries: nextEntries };
        });
    }, [orchestratorTree]);
    const toggleAllActivity = useCallback(() => {
        setSession((prev) => {
            const anyCollapsed = prev.entries.some((e) => e.role === 'assistant' && e.activity && (e.activityCollapsed ?? true));
            return {
                ...prev,
                entries: prev.entries.map((item) => item.role === 'assistant' && item.activity
                    ? { ...item, activityCollapsed: !anyCollapsed }
                    : item),
            };
        });
    }, []);
    const openModalScreen = useCallback((target) => {
        clearNativeGraphics();
        setEffortOpen(false);
        setRevertState(null);
        setCopyState(null);
        if (screen === 'fresh' || screen === 'session') {
            setReturnScreen(screen);
        }
        setScreen(target);
    }, [clearNativeGraphics, screen]);
    const handleSaveModelOverride = useCallback((modelKeyOrId, override) => {
        const updated = saveConfig(setModelOverride(config, modelKeyOrId, override));
        setConfig(updated);
        setPricingRevision((n) => n + 1);
    }, [config]);
    const handleClearModelOverride = useCallback((modelKeyOrId) => {
        const updated = saveConfig(removeModelOverride(config, modelKeyOrId));
        setConfig(updated);
        setPricingRevision((n) => n + 1);
    }, [config]);
    const handleRefreshPricing = useCallback(async () => {
        const res = await refreshPricingCatalog({ force: true });
        setPricingRevision((n) => n + 1);
        return { updated: res.updated, error: res.error };
    }, []);
    const handleResumeSession = useCallback((sessionId) => {
        abortActiveStream();
        const loaded = loadSession(sessionId);
        if (!loaded) {
            setScreen(returnScreen);
            return;
        }
        setIsStreaming(false);
        setIsNamingTitle(false);
        setOrchestratorTree(null);
        setOrchestratorTreeCollapsed(false);
        setInspectorState(null);
        setInspectedRole(null);
        setPendingPlanApproval(null);
        setPendingInterruptResume(null);
        setOrchestratorCostSynced(false);
        fileStateRef.current.clear();
        resetPermissionSessionState(permSessionRef.current);
        let targetCwd = workspace.cwd;
        if (!workspace.ssh &&
            loaded.workspacePath &&
            !matchesSessionWorkspace(loaded, workspace.cwd) &&
            fs.existsSync(expandTilde(loaded.workspacePath))) {
            try {
                if (fs.statSync(expandTilde(loaded.workspacePath)).isDirectory()) {
                    const nextWs = inspectWorkspace(loaded.workspacePath);
                    try {
                        process.chdir(nextWs.cwd);
                    }
                    catch {
                        // Ignore chdir errors
                    }
                    lspManagerRef.current?.setWorkspace(nextWs.cwd);
                    setWorkspace(nextWs);
                    targetCwd = nextWs.cwd;
                }
            }
            catch {
                // Keep current workspace if stored path is unreadable
            }
        }
        const resumeTarget = resolveSessionResumeTarget(loaded, targetCwd);
        if (resumeTarget.tree) {
            setOrchestratorTree(resumeTarget.tree);
            setOrchestratorTreeCollapsed(resumeTarget.runState?.fsm_state === 'COMPLETED');
            setOrchestratorCostSynced(true);
        }
        if (resumeTarget.interruptRequest) {
            setPendingInterruptResume(resumeTarget.interruptRequest);
        }
        sessionRef.current = loaded;
        setSession(loaded);
        setMode(resumeTarget.inferredMode);
        setScreen('session');
    }, [abortActiveStream, returnScreen, workspace.cwd, workspace.displayPath, workspace.ssh]);
    useEffect(() => {
        if (screen === 'loading' || cliSessionHandledRef.current)
            return;
        if (!initialSessionId && !openResumeScreen)
            return;
        cliSessionHandledRef.current = true;
        autoResumedWorkspacesRef.current.add(workspace.cwd);
        if (initialSessionId) {
            handleResumeSession(initialSessionId);
        }
        else if (openResumeScreen) {
            setReturnScreen('fresh');
            setScreen('resume');
        }
    }, [handleResumeSession, initialSessionId, openResumeScreen, screen, workspace.cwd]);
    const handleApplyEffort = useCallback((nextEffort) => {
        const updated = saveConfig(setEffortLevel(config, nextEffort));
        setConfig(updated);
        setEffortOpen(false);
    }, [config]);
    const handleSaveProvider = useCallback((provider) => {
        const updated = saveConfig(upsertProviderConfig(config, provider));
        setConfig(updated);
        const total = getAllSelectedModels(updated).length;
        if (returnScreen === 'mode-config') {
            setScreen('mode-config');
            return;
        }
        if (returnScreen === 'session') {
            appendEntries({
                id: `s-${Date.now()}`,
                role: 'system',
                text: `Saved ${provider.name}: ${provider.selectedModels.length} model${provider.selectedModels.length === 1 ? '' : 's'} selected (${total} total across providers).`,
            });
            return;
        }
        setScreen(returnScreen);
    }, [appendEntries, config, returnScreen]);
    const handleSelectModel = useCallback((model) => {
        const updated = saveConfig(setActiveModel(config, model.key));
        setConfig(updated);
        if (returnScreen === 'mode-config') {
            setScreen('mode-config');
            return;
        }
        if (returnScreen === 'session') {
            appendEntries({
                id: `s-${Date.now()}`,
                role: 'system',
                text: `Active model switched to ${model.modelId} (${model.providerName}).`,
            });
            return;
        }
        setScreen(returnScreen);
    }, [appendEntries, config, returnScreen]);
    const handleSelectLocalWorkspace = useCallback((dirPath) => {
        const nextWs = inspectWorkspace(dirPath);
        try {
            process.chdir(nextWs.cwd);
        }
        catch {
            // Ignore chdir errors
        }
        const updated = saveConfig(addRecentWorkspace(config, { kind: 'local', path: nextWs.cwd }));
        fileStateRef.current.clear();
        resetPermissionSessionState(permSessionRef.current);
        sshClientRef.current = null;
        lspManagerRef.current?.setWorkspace(nextWs.cwd);
        setConfig(updated);
        setWorkspace(nextWs);
        // Update the record before appendEntries or another asynchronous save can use it.
        const nextSession = { ...sessionRef.current, workspacePath: nextWs.cwd };
        sessionRef.current = nextSession;
        setSession(nextSession);
        void saveSessionAsync(nextSession);
        if (returnScreen === 'mode-config') {
            setScreen('mode-config');
            return;
        }
        if (returnScreen === 'session') {
            appendEntries({
                id: `s-${Date.now()}`,
                role: 'system',
                text: `Workspace switched to local directory ${nextWs.displayPath}${nextWs.gitBranch ? ` (${nextWs.gitBranch})` : ''}.`,
            });
            return;
        }
        setScreen(returnScreen);
    }, [appendEntries, config, returnScreen]);
    const handleConnectSshWorkspace = useCallback((target, probe) => {
        const nextWs = createSshWorkspaceInfo(target, probe);
        sshClientRef.current = new SshWorkspaceClient(nextWs.ssh);
        fileStateRef.current.clear();
        const updated = saveConfig(addRecentWorkspace(config, {
            kind: 'ssh',
            label: nextWs.displayPath,
            target: nextWs.ssh,
        }));
        setConfig(updated);
        setWorkspace(nextWs);
        const nextSession = { ...sessionRef.current, workspacePath: nextWs.displayPath };
        sessionRef.current = nextSession;
        setSession(nextSession);
        void saveSessionAsync(nextSession);
        if (returnScreen === 'mode-config') {
            setScreen('mode-config');
            return;
        }
        if (returnScreen === 'session') {
            appendEntries({
                id: `s-${Date.now()}`,
                role: 'system',
                text: `Connected SSH workspace: ${nextWs.displayPath}${nextWs.gitBranch && nextWs.gitBranch !== 'ssh-preview' ? ` (${nextWs.gitBranch})` : ''} [${target.authMethod}].`,
            });
            return;
        }
        setScreen(returnScreen);
    }, [appendEntries, config, returnScreen]);
    const handleSetSandboxMode = useCallback((nextMode) => {
        const updated = saveConfig(setSandboxMode(config, nextMode));
        setConfig(updated);
    }, [config]);
    const handleSetPermissionTier = useCallback((tier) => {
        const updated = saveConfig(setPermissionTier(config, tier));
        setConfig(updated);
    }, [config]);
    const handleSetClassifierModel = useCallback((modelKey) => {
        const updated = saveConfig(setClassifierModelKey(config, modelKey));
        setConfig(updated);
    }, [config]);
    const handleAddPermissionRule = useCallback((kind, rule) => {
        const updated = saveConfig(kind === 'allow'
            ? addPermissionAllowRule(config, rule)
            : addPermissionDenyRule(config, rule));
        setConfig(updated);
    }, [config]);
    const handleRemovePermissionRule = useCallback((kind, rule) => {
        const updated = saveConfig(removePermissionRule(config, kind, rule));
        setConfig(updated);
    }, [config]);
    const handleResetPermissionSession = useCallback(() => {
        resetPermissionSessionState(permSessionRef.current);
        setFilesRevision((n) => n + 1);
    }, []);
    const runModelTurn = useCallback(async (userPrompt, skillLoaded, attachments) => {
        if (isStreamingRef.current)
            return;
        isStreamingRef.current = true;
        const controller = new AbortController();
        streamAbortRef.current = controller;
        const userEntry = {
            id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            role: 'user',
            text: userPrompt,
            createdAt: new Date().toISOString(),
            turnKind: 'prompt',
            ...(attachments && attachments.length > 0
                ? { attachments: attachments.map(toAttachmentSummary) }
                : {}),
        };
        const readFiles = readMentionedFiles(userPrompt, workspace);
        if (!workspace.ssh) {
            const promptHook = await runHooks('UserPromptSubmit', { sessionId: sessionRef.current.id, prompt: userPrompt }, workspace.cwd).catch(() => ({ ran: 0, blocked: false, reason: undefined, additionalContext: [], errors: [] }));
            if (promptHook.blocked || controller.signal.aborted) {
                isStreamingRef.current = false;
                streamAbortRef.current = null;
                if (promptHook.blocked) {
                    appendEntries(userEntry, {
                        id: `s-${Date.now()}`,
                        role: 'system',
                        text: `Blocked by UserPromptSubmit hook: ${promptHook.reason || 'policy rejected prompt.'}`,
                    });
                }
                return;
            }
        }
        if (!activeProvider || !activeModel) {
            isStreamingRef.current = false;
            streamAbortRef.current = null;
            appendEntries(userEntry, {
                id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                role: 'assistant',
                activityCollapsed: true,
                activity: {
                    summary: 'No active model configured',
                    totalDuration: '0ms',
                    steps: [
                        {
                            kind: 'thinking',
                            title: 'Cannot start generation without a model',
                            detail: 'Run /configure to pick a provider and select models.',
                            duration: '0ms',
                            status: 'error',
                        },
                    ],
                },
                text: 'No model configured yet. Run /configure to connect Google AI, Anthropic, OpenAI, or a custom OpenAI-compatible endpoint.',
            });
            return;
        }
        const assistantId = `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const initialActivity = buildInitialActivity(mode, effectiveEffort, activeModel.modelId, readFiles, skillLoaded
            ? { slug: skillLoaded.slug, path: skillLoaded.path, lines: skillLoaded.lines }
            : undefined);
        const placeholderAssistant = {
            id: assistantId,
            role: 'assistant',
            activity: initialActivity,
            activityCollapsed: true,
            text: '',
        };
        const priorEntries = sessionRef.current.entries;
        const isFirstUserTurn = !priorEntries.some((e) => e.role === 'user');
        const fallbackTitle = isFirstUserTurn
            ? deriveFallbackTitle(userPrompt)
            : sessionRef.current.title;
        const activeSessionId = sessionRef.current.id;
        let startRecord = {
            ...sessionRef.current,
            title: fallbackTitle,
            modelId: activeModel.modelId,
            providerName: activeProvider.name,
            mode,
            effort: effectiveEffort,
            entries: [...priorEntries, userEntry, placeholderAssistant],
        };
        sessionRef.current = startRecord;
        setSession(startRecord);
        setRevertState(null);
        setCopyState(null);
        setScreen('session');
        setIsStreaming(true);
        if (!workspace.ssh) {
            try {
                const snapshotted = await fileHistoryMakeTurnSnapshot({
                    sessionId: activeSessionId,
                    state: startRecord.fileHistory ?? createEmptyFileHistoryState(),
                    userEntryId: userEntry.id,
                    workspaceCwd: workspace.cwd,
                    captureWorkspaceTree: true,
                    signal: controller.signal,
                });
                if (sessionRef.current.id === activeSessionId) {
                    startRecord = { ...sessionRef.current, fileHistory: snapshotted };
                    sessionRef.current = startRecord;
                    setSession((prev) => prev.id === activeSessionId ? { ...prev, fileHistory: snapshotted } : prev);
                }
            }
            catch {
                // Non-fatal: snapshot errors must never block the chat turn
            }
        }
        const trackMutation = !workspace.ssh
            ? createTurnMutationTracker({
                sessionId: activeSessionId,
                workspaceCwd: workspace.cwd,
                getState: () => sessionRef.current.fileHistory ?? createEmptyFileHistoryState(),
                setState: (nextFh) => {
                    if (sessionRef.current.id !== activeSessionId)
                        return;
                    sessionRef.current = { ...sessionRef.current, fileHistory: nextFh };
                    setSession((prev) => prev.id === activeSessionId ? { ...prev, fileHistory: nextFh } : prev);
                },
            })
            : undefined;
        const startedAt = Date.now();
        let liveUsage = startRecord.usage;
        const updateLiveEntry = (patchFn) => {
            setSession((prev) => {
                if (prev.id !== activeSessionId)
                    return prev;
                const next = {
                    ...prev,
                    entries: prev.entries.map((e) => (e.id === assistantId ? patchFn(e) : e)),
                };
                sessionRef.current = next;
                return next;
            });
        };
        const classifierModelRef = config.permissions.classifierModelKey
            ? getAllSelectedModels(config).find((m) => m.key === config.permissions.classifierModelKey) ?? activeModel
            : activeModel;
        const classifierProvider = config.providers.find((p) => p.id === classifierModelRef.providerId) ?? activeProvider;
        const classifierResolvedPricing = classifierModelRef.key === activeModel.key
            ? resolvedPricing
            : resolveModelPricing({
                config,
                provider: classifierProvider,
                modelId: classifierModelRef.modelId,
                modelKey: classifierModelRef.key,
            });
        try {
            const agentResult = await runAgentTurn({
                provider: activeProvider,
                modelId: activeModel.modelId,
                effort: effectiveEffort,
                mode,
                workspace,
                sessionId: activeSessionId,
                priorEntries,
                userPrompt,
                attachments,
                skillLoaded,
                enabledSkills: getEnabledInstalledSkills(),
                readFiles,
                registry: toolRegistry,
                fileState: fileStateRef.current,
                permissionConfig: config.permissions,
                permissionSessionState: permSessionRef.current,
                classifierModel: {
                    provider: classifierProvider,
                    modelId: classifierModelRef.modelId,
                },
                contextWindow: resolvedPricing.contextWindow,
                compactionSummary: startRecord.compactionSummary,
                compactedThroughEntryId: startRecord.compactedThroughEntryId,
                onCompacted: (info) => {
                    const cur = sessionRef.current;
                    if (cur.id !== activeSessionId)
                        return;
                    const saved = Math.max(0, info.originalTokens - info.compactedTokens);
                    const updatedRec = {
                        ...cur,
                        compactionSummary: info.summary,
                        compactedThroughEntryId: priorEntries[priorEntries.length - 1]?.id,
                        compactionCount: (cur.compactionCount ?? 0) + 1,
                        lastCompactionSavedTokens: saved,
                    };
                    sessionRef.current = updatedRec;
                    setSession((prev) => (prev.id === activeSessionId ? updatedRec : prev));
                },
                signal: controller.signal,
                onTextDelta: (fullStepText) => {
                    updateLiveEntry((entry) => ({ ...entry, text: fullStepText }));
                },
                onActivityUpdate: (activity) => {
                    updateLiveEntry((entry) => ({ ...entry, activity }));
                },
                onToolMutated: () => {
                    setFilesRevision((n) => n + 1);
                },
                onBeforeFileMutate: trackMutation,
                onStepUsage: (stepUsage, breakdown) => {
                    liveUsage = recordTurnUsage(liveUsage, {
                        usage: stepUsage,
                        breakdown,
                        modelId: activeModel.modelId,
                        providerName: activeProvider.name,
                        providerKind: activeProvider.kind,
                        resolved: resolvedPricing ?? classifierResolvedPricing,
                    });
                    const grandTokens = liveUsage.inputTokens +
                        liveUsage.cacheReadTokens +
                        liveUsage.cacheWriteTokens +
                        liveUsage.outputTokens +
                        liveUsage.reasoningTokens;
                    setSession((prev) => {
                        if (prev.id !== activeSessionId)
                            return prev;
                        const next = {
                            ...prev,
                            costUsd: liveUsage.totalCostUsd,
                            totalTokens: grandTokens,
                            usage: liveUsage,
                        };
                        sessionRef.current = next;
                        return next;
                    });
                },
                onRequestApproval: (req) => new Promise((resolve) => {
                    approvalResolverRef.current = resolve;
                    setPendingApproval(req);
                }),
                processManager: processManagerRef.current ?? undefined,
                lspManager: lspManagerRef.current ?? undefined,
                sandboxMode: config.permissions.sandboxMode ?? 'off',
                sshClient: sshClientRef.current ?? undefined,
                onAskUser: (req) => new Promise((resolve) => {
                    questionResolverRef.current = resolve;
                    setPendingQuestion(req);
                }),
                drainSteeringMessages: () => {
                    if (pendingSteeringRef.current.length === 0)
                        return [];
                    const drained = pendingSteeringRef.current.splice(0, pendingSteeringRef.current.length);
                    setQueuedSteeringCount(0);
                    return drained;
                },
            });
            const finalText = agentResult.text || '(empty response)';
            const grandTokens = liveUsage.inputTokens +
                liveUsage.cacheReadTokens +
                liveUsage.cacheWriteTokens +
                liveUsage.outputTokens +
                liveUsage.reasoningTokens;
            const finalizedEntries = sessionRef.current.entries.map((entry) => entry.id === assistantId
                ? {
                    ...entry,
                    text: finalText,
                    activeContextTokens: liveUsage.lastTurnActiveContextTokens,
                    activity: agentResult.activity,
                    ...(agentResult.toolMessages.length > 0
                        ? { toolMessages: agentResult.toolMessages }
                        : {}),
                }
                : entry);
            const nextRecord = {
                ...sessionRef.current,
                entries: finalizedEntries,
                costUsd: liveUsage.totalCostUsd,
                totalTokens: grandTokens,
                usage: liveUsage,
            };
            sessionRef.current = nextRecord;
            setSession(nextRecord);
            setIsStreaming(false);
            streamAbortRef.current = null;
            void saveSessionAsync(nextRecord);
            if (!workspace.ssh) {
                void runHooks('Stop', { sessionId: activeSessionId, aborted: agentResult.aborted }, workspace.cwd).catch(() => { });
            }
            if (!nextRecord.titleGenerated && !agentResult.aborted && finalText.trim().length > 0) {
                setIsNamingTitle(true);
                generateSessionTitle({
                    provider: activeProvider,
                    modelId: activeModel.modelId,
                    userPrompt,
                    assistantReply: finalText,
                })
                    .then((aiTitle) => {
                    setIsNamingTitle(false);
                    if (sessionRef.current.id !== activeSessionId)
                        return;
                    const named = {
                        ...sessionRef.current,
                        title: aiTitle,
                        titleGenerated: true,
                    };
                    sessionRef.current = named;
                    setSession(named);
                    void saveSessionAsync(named);
                })
                    .catch(() => {
                    setIsNamingTitle(false);
                });
            }
        }
        catch (err) {
            const aborted = controller.signal.aborted;
            const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
            const errMsg = aborted
                ? '[Generation stopped by user]'
                : `Error: ${err instanceof Error ? err.message : String(err)}`;
            const turnErr = err instanceof AgentTurnError ? err : null;
            const preservedText = turnErr && turnErr.partialText.trim().length > 0
                ? `${turnErr.partialText.trimEnd()}\n\n[${errMsg}]`
                : errMsg;
            const finalized = {
                ...sessionRef.current,
                entries: sessionRef.current.entries.map((entry) => {
                    if (entry.id !== assistantId)
                        return entry;
                    if (turnErr && !aborted) {
                        return {
                            ...entry,
                            text: preservedText,
                            activity: turnErr.activity,
                            ...(turnErr.toolMessages.length > 0
                                ? { toolMessages: turnErr.toolMessages }
                                : {}),
                        };
                    }
                    const nextSteps = (entry.activity?.steps ?? []).map((st, idx) => idx === 0
                        ? {
                            ...st,
                            duration: `${elapsedSec}s`,
                            startedAtMs: undefined,
                            status: aborted ? 'done' : 'error',
                        }
                        : { ...st, startedAtMs: undefined });
                    return {
                        ...entry,
                        text: preservedText,
                        activity: entry.activity
                            ? {
                                ...entry.activity,
                                summary: aborted ? 'Stopped' : 'Request failed',
                                totalDuration: `${elapsedSec}s`,
                                startedAtMs: undefined,
                                steps: nextSteps,
                            }
                            : undefined,
                    };
                }),
            };
            sessionRef.current = finalized;
            setSession(finalized);
            isStreamingRef.current = false;
            setIsStreaming(false);
            streamAbortRef.current = null;
            void saveSessionAsync(finalized);
        }
        finally {
            isStreamingRef.current = false;
            restoreTtyInput();
        }
    }, [
        activeModel,
        activeProvider,
        appendEntries,
        config,
        effectiveEffort,
        mode,
        resolvedPricing,
        toolRegistry,
        workspace,
    ]);
    const handleExecuteRevert = useCallback(async (targetEntry, action) => {
        if (streamAbortRef.current || approvalResolverRef.current) {
            abortActiveStream();
        }
        const cur = sessionRef.current;
        const targetIdx = cur.entries.findIndex((e) => e.id === targetEntry.id);
        if (targetIdx < 0) {
            setRevertState(null);
            return;
        }
        let restoredFileCount = 0;
        let skippedLarge = [];
        if (action === 'both' || action === 'code') {
            const res = await fileHistoryRewind({
                sessionId: cur.id,
                state: cur.fileHistory ?? createEmptyFileHistoryState(),
                userEntryId: targetEntry.id,
                workspaceCwd: workspace.cwd,
                isSshWorkspace: Boolean(workspace.ssh),
            });
            restoredFileCount = res.filesChanged.length;
            skippedLarge = res.skippedLarge;
            fileStateRef.current.clear();
            setFilesRevision((n) => n + 1);
        }
        if (action === 'code') {
            const snippet = targetEntry.text.replace(/\s+/g, ' ').trim().slice(0, 48);
            const largeNote = skippedLarge.length > 0 ? ` (${skippedLarge.length} large file(s) skipped)` : '';
            setRevertState(null);
            appendEntries({
                id: `s-${Date.now()}`,
                role: 'system',
                text: `Restored ${restoredFileCount} file${restoredFileCount === 1 ? '' : 's'} to before "${snippet}".${largeNote}`,
            });
            return;
        }
        const discardedEntries = cur.entries.slice(targetIdx);
        if (!workspace.ssh) {
            for (const entry of discardedEntries) {
                if (!entry.orchestratorRunId)
                    continue;
                const rDir = getRunDir(workspace.cwd, entry.orchestratorRunId);
                const rState = loadRunState(rDir);
                if (rState && NON_TERMINAL_FSM_STATES.has(rState.fsm_state)) {
                    saveRunState(rDir, { ...rState, fsm_state: 'ABORTED' });
                }
            }
        }
        const nextEntries = cur.entries.slice(0, targetIdx);
        let rewoundCtx = 0;
        for (let i = nextEntries.length - 1; i >= 0; i--) {
            if (nextEntries[i].role === 'assistant' &&
                typeof nextEntries[i].activeContextTokens === 'number') {
                rewoundCtx = nextEntries[i].activeContextTokens;
                break;
            }
        }
        const nextUsage = nextEntries.length === 0
            ? createEmptySessionUsage()
            : {
                ...cur.usage,
                lastTurnActiveContextTokens: rewoundCtx,
            };
        const compactionStillValid = Boolean(cur.compactedThroughEntryId &&
            nextEntries.some((e) => e.id === cur.compactedThroughEntryId));
        const nextFileHistory = truncateFileHistoryAfterRevert(cur.fileHistory ?? createEmptyFileHistoryState(), targetEntry.id, action === 'both');
        if (action === 'both') {
            void pruneUnreferencedBackups(cur.id, nextFileHistory).catch(() => { });
        }
        const nextRecord = {
            ...cur,
            title: nextEntries.length === 0 ? 'New Chat' : cur.title,
            titleGenerated: nextEntries.length === 0 ? false : cur.titleGenerated,
            costUsd: nextEntries.length === 0 ? 0 : cur.costUsd,
            totalTokens: nextEntries.length === 0 ? 0 : cur.totalTokens,
            entries: nextEntries,
            usage: nextUsage,
            fileHistory: nextFileHistory,
            compactionSummary: compactionStillValid ? cur.compactionSummary : undefined,
            compactedThroughEntryId: compactionStillValid ? cur.compactedThroughEntryId : undefined,
        };
        sessionRef.current = nextRecord;
        setSession(nextRecord);
        setOrchestratorTree(null);
        setOrchestratorTreeCollapsed(false);
        setInspectorState(null);
        setInspectedRole(null);
        setPendingPlanApproval(null);
        setRevertState(null);
        setComposerSeed({ text: targetEntry.text, nonce: ++seedNonceRef.current });
        setScreen('session');
        if (nextEntries.length === 0) {
            deleteSession(cur.id, { keepFileHistory: action === 'conversation' });
        }
        else {
            void saveSessionAsync(nextRecord);
        }
    }, [abortActiveStream, appendEntries, workspace.cwd, workspace.ssh]);
    const handleOpenRevertMenu = useCallback((arg) => {
        const revertible = sessionRef.current.entries.filter(isRevertibleUserEntry);
        if (revertible.length === 0) {
            appendEntries({
                id: `s-${Date.now()}`,
                role: 'system',
                text: 'Nothing to revert yet.',
            });
            return;
        }
        if (arg) {
            const n = Number(arg);
            if (!Number.isInteger(n) || n < 1) {
                appendEntries({
                    id: `s-${Date.now()}`,
                    role: 'system',
                    text: `Usage: /revert [N] where N is 1 (latest turn), 2, … Got "${arg}".`,
                });
                return;
            }
            if (n > revertible.length) {
                appendEntries({
                    id: `s-${Date.now()}`,
                    role: 'system',
                    text: `Only ${revertible.length} revertible ${revertible.length === 1 ? 'turn' : 'turns'} available.`,
                });
                return;
            }
            const target = revertible[revertible.length - n];
            setEffortOpen(false);
            setCopyState(null);
            setRevertState({ preselectedEntryId: target.id });
            setScreen('session');
            return;
        }
        setEffortOpen(false);
        setCopyState(null);
        setRevertState({ preselectedEntryId: null });
        setScreen('session');
    }, [appendEntries]);
    const handleExecuteCopy = useCallback(async (selection) => {
        setCopyState(null);
        if (selection.mode === 'write') {
            try {
                const outPath = await writeCopyFallbackFile(selection.text, selection.filename);
                appendEntries({
                    id: `s-${Date.now()}`,
                    role: 'system',
                    text: `Written to ${outPath}`,
                });
            }
            catch (err) {
                appendEntries({
                    id: `s-${Date.now()}`,
                    role: 'system',
                    text: `Failed to write copy file: ${err instanceof Error ? err.message : String(err)}`,
                });
            }
            return;
        }
        let prefSaved = false;
        if (selection.mode === 'always' && !config.copyFullResponse) {
            const updated = saveConfig(setCopyFullResponse(config, true));
            setConfig(updated);
            prefSaved = true;
        }
        const res = await copyTextToClipboard(selection.text, selection.filename);
        const summary = `Copied to clipboard (${res.charCount} chars, ${res.lineCount} lines)${res.fallbackPath ? ` · saved to ${res.fallbackPath}` : ''}${prefSaved ? ' · preference saved (copyFullResponse=true)' : ''}`;
        appendEntries({
            id: `s-${Date.now()}`,
            role: 'system',
            text: summary,
        });
    }, [appendEntries, config]);
    const handleManualCompact = useCallback(async (focus) => {
        const cur = sessionRef.current;
        if (isStreaming || cur.entries.length === 0) {
            appendEntries({
                id: `s-${Date.now()}`,
                role: 'system',
                text: isStreaming ? 'Cannot compact while streaming.' : 'Nothing to compact yet.',
            });
            return;
        }
        if (!activeProvider || !activeModel) {
            appendEntries({
                id: `s-${Date.now()}`,
                role: 'system',
                text: 'Configure a provider and model first to compact context.',
            });
            return;
        }
        const msgs = reconstructHistoryMessages(cur.entries, {
            compactionSummary: cur.compactionSummary,
            compactedThroughEntryId: cur.compactedThroughEntryId,
        });
        if (msgs.length === 0) {
            appendEntries({
                id: `s-${Date.now()}`,
                role: 'system',
                text: 'No conversation history to compact.',
            });
            return;
        }
        const lastEntryId = cur.entries[cur.entries.length - 1]?.id;
        if (!workspace.ssh) {
            await runHooks('PreCompact', { sessionId: cur.id, focus: focus ?? '' }, workspace.cwd).catch(() => { });
        }
        const res = await compactConversation({
            provider: activeProvider,
            modelId: activeModel.modelId,
            effort: effectiveEffort,
            messages: msgs,
            focus,
        });
        const saved = Math.max(0, res.originalTokens - res.compactedTokens);
        const banner = {
            id: `s-${Date.now()}`,
            role: 'system',
            text: `Compacted ${formatTokenCount(res.originalTokens)} → ${formatTokenCount(res.compactedTokens)} tokens${res.fallback ? ' (extractive fallback)' : ''}${focus ? ` · focus: ${focus}` : ''}.`,
        };
        const nextRec = {
            ...sessionRef.current,
            compactionSummary: res.summary,
            compactedThroughEntryId: lastEntryId,
            compactionCount: (sessionRef.current.compactionCount ?? 0) + 1,
            lastCompactionSavedTokens: saved,
            usage: {
                ...sessionRef.current.usage,
                lastTurnActiveContextTokens: res.compactedTokens,
            },
            entries: [...sessionRef.current.entries, banner],
        };
        sessionRef.current = nextRec;
        setSession(nextRec);
        setScreen('session');
        void saveSessionAsync(nextRec);
    }, [activeModel, activeProvider, appendEntries, effectiveEffort, isStreaming]);
    const handleSubmit = useCallback((rawInput, attachments) => {
        const hasPdf = Boolean(attachments?.some(isPdfAttachment));
        const trimmed = rawInput.trim() || (hasPdf ? 'Review the attached PDF files.' : '');
        if ((!trimmed && (!attachments || attachments.length === 0)) || isStreaming || isStreamingRef.current)
            return;
        const userEntry = {
            id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            role: 'user',
            text: trimmed,
            createdAt: new Date().toISOString(),
            turnKind: trimmed.startsWith('/') ? 'command' : 'prompt',
            attachments: attachments?.map(toAttachmentSummary),
        };
        if (trimmed.startsWith('/')) {
            const [cmdRaw, ...rest] = trimmed.slice(1).split(/\s+/);
            const cmd = cmdRaw.toLowerCase();
            const arg = rest.join(' ').trim();
            if (cmd === 'exit' || cmd === 'quit') {
                abortActiveStream();
                clearNativeGraphics();
                void mcpManagerRef.current?.dispose();
                processManagerRef.current?.stopAll();
                lspManagerRef.current?.dispose();
                exit();
                return;
            }
            if (cmd === 'new' || cmd === 'clear' || cmd === 'reset') {
                if (cmd !== 'new' && !workspace.ssh) {
                    const runId = findLatestSessionOrchestratorRunId(sessionRef.current.entries);
                    const run = runId ? loadRunState(getRunDir(workspace.cwd, runId)) : null;
                    if (run?.fsm_state === 'BLOCKED_NEEDS_USER') {
                        appendEntries(userEntry, { id: `s-${Date.now()}`, role: 'system',
                            text: 'This run is waiting for your reply. Use /cancel or /new to abandon it.' });
                        return;
                    }
                }
                startBrandNewSession();
                return;
            }
            if (cmd === 'cancel') {
                abortActiveStream();
                const runId = findLatestSessionOrchestratorRunId(sessionRef.current.entries);
                const dir = runId ? getRunDir(workspace.cwd, runId) : null;
                const run = dir ? loadRunState(dir) : null;
                if (run && dir && run.fsm_state !== 'COMPLETED')
                    saveRunState(dir, { ...run, fsm_state: 'ABORTED' });
                setMode('CODE');
                appendEntries(userEntry, { id: `s-${Date.now()}`, role: 'system', text: 'Cancelled the active run. Enter a new goal or use /new for a new chat.' });
                return;
            }
            if (cmd === 'resume' || cmd === 'history' || cmd === 'chats' || cmd === 'sessions') {
                if (arg) {
                    const all = listSessions();
                    const q = arg.toLowerCase();
                    const exact = all.filter((s) => s.id.toLowerCase() === q || s.title.toLowerCase() === q);
                    const partial = exact.length > 0
                        ? exact
                        : all.filter((s) => s.title.toLowerCase().includes(q));
                    if (partial.length === 1) {
                        handleResumeSession(partial[0].id);
                        return;
                    }
                }
                setResumeInitialQuery(arg);
                openModalScreen('resume');
                return;
            }
            if (cmd === 'splash') {
                clearNativeGraphics();
                setEffortOpen(false);
                setScreen('loading');
                return;
            }
            if (cmd === 'configure') {
                openModalScreen('configure');
                return;
            }
            if (cmd === 'customize' ||
                cmd === 'mcp' ||
                cmd === 'skill' ||
                cmd === 'skills' ||
                cmd === 'plugin' ||
                cmd === 'plugins') {
                openModalScreen('customize');
                return;
            }
            if (cmd === 'workspace') {
                openModalScreen('workspace');
                return;
            }
            if (cmd === 'worktree' || cmd === 'wt') {
                if (workspace.ssh) {
                    appendEntries(userEntry, {
                        id: `s-${Date.now()}`,
                        role: 'system',
                        text: 'Use shell git worktree commands when connected via SSH.',
                    });
                    return;
                }
                const [subRaw, ...subRest] = arg.split(/\s+/).filter(Boolean);
                const sub = (subRaw || 'list').toLowerCase();
                const subArg = subRest.join(' ').trim();
                if (sub === 'list') {
                    void listWorktrees(workspace.cwd).then((res) => {
                        appendEntries(userEntry, {
                            id: `s-${Date.now()}`,
                            role: 'system',
                            text: res.ok
                                ? `Git worktrees (${res.worktrees.length}):\n${res.worktrees.map((w) => `  - ${w.path} [${w.branch ?? 'detached'}]`).join('\n')}`
                                : `Worktree error: ${res.error}`,
                        });
                    });
                    return;
                }
                if (sub === 'create' && subArg) {
                    void createWorktree(workspace.cwd, subArg).then((res) => {
                        appendEntries(userEntry, {
                            id: `s-${Date.now()}`,
                            role: 'system',
                            text: res.ok
                                ? `Created worktree at ${res.worktreePath} (branch: ${res.branch}). Run /worktree switch ${res.worktreePath} to enter.`
                                : `Worktree create failed: ${res.error}`,
                        });
                    });
                    return;
                }
                if (sub === 'switch' && subArg) {
                    handleSelectLocalWorkspace(subArg);
                    return;
                }
                if (sub === 'remove' && subArg) {
                    void removeWorktree(workspace.cwd, subArg).then((res) => {
                        appendEntries(userEntry, {
                            id: `s-${Date.now()}`,
                            role: 'system',
                            text: res.ok ? `Removed worktree ${res.removedPath}.` : `Worktree remove failed: ${res.error}`,
                        });
                    });
                    return;
                }
                appendEntries(userEntry, {
                    id: `s-${Date.now()}`,
                    role: 'system',
                    text: 'Usage: /worktree [list | create <name> | switch <path> | remove <path>]',
                });
                return;
            }
            if (cmd === 'cost' || cmd === 'price' || cmd === 'pricing' || cmd === 'spend') {
                openModalScreen('cost');
                return;
            }
            if (cmd === 'usage' || cmd === 'context' || cmd === 'ctx' || cmd === 'tokens') {
                openModalScreen('usage');
                return;
            }
            if (cmd === 'compact' || cmd === 'summarize') {
                void handleManualCompact(arg || undefined);
                return;
            }
            if (cmd === 'memory' || cmd === 'instructions' || cmd === 'rules') {
                const instrs = workspace.ssh ? [] : discoverProjectInstructions(workspace.cwd);
                const memFiles = workspace.ssh ? [] : listMemoryFiles(workspace.cwd);
                const memDir = getProjectMemoryDir(workspace.cwd);
                const instrSummary = instrs.length > 0
                    ? instrs.map((i) => `  - ${i.relLabel} (${i.scope})`).join('\n')
                    : '  (none found)';
                const memSummary = memFiles.length > 0
                    ? memFiles.map((f) => `  - ${f}`).join('\n')
                    : '  (none yet — model can save notes with the memory tool)';
                appendEntries(userEntry, {
                    id: `s-${Date.now()}`,
                    role: 'system',
                    text: `Loaded instructions (${instrs.length}):\n${instrSummary}\n\nProject memory (${memDir}):\n${memSummary}`,
                });
                return;
            }
            if (cmd === 'tasks' || cmd === 'bg' || cmd === 'jobs') {
                setBackgroundTasks(processManagerRef.current?.list() ?? []);
                setEffortOpen(false);
                setRevertState(null);
                setCopyState(null);
                setTasksOpen(true);
                setScreen('session');
                return;
            }
            if (cmd === 'lsp') {
                const mgr = lspManagerRef.current;
                if (!mgr || workspace.ssh) {
                    appendEntries(userEntry, {
                        id: `s-${Date.now()}`,
                        role: 'system',
                        text: 'LSP is disabled in SSH workspace mode.',
                    });
                    return;
                }
                if (arg.toLowerCase() === 'restart') {
                    mgr.dispose();
                    mgr.setWorkspace(workspace.cwd);
                }
                const statuses = mgr.getStatuses();
                const lines = statuses.map((s) => `  - ${s.id} (${s.command}) [${s.extensions.join(', ')}]: ${s.state}${s.error ? ` — ${s.error}` : ''}`);
                appendEntries(userEntry, {
                    id: `s-${Date.now()}`,
                    role: 'system',
                    text: `${arg.toLowerCase() === 'restart' ? 'Restarted LSP manager.\n' : ''}LSP servers:\n${lines.join('\n')}`,
                });
                return;
            }
            if (cmd === 'hooks') {
                const hooksCfg = workspace.ssh ? {} : loadHooksConfig(workspace.cwd);
                const lines = [];
                for (const [ev, rules] of Object.entries(hooksCfg)) {
                    if (!rules || rules.length === 0)
                        continue;
                    for (const r of rules) {
                        lines.push(`  - ${ev}${r.matcher ? `[${r.matcher}]` : ''}: ${r.command}`);
                    }
                }
                appendEntries(userEntry, {
                    id: `s-${Date.now()}`,
                    role: 'system',
                    text: lines.length > 0
                        ? `Configured lifecycle hooks (${lines.length}):\n${lines.join('\n')}`
                        : 'No lifecycle hooks configured. Add rules in .orthogonalis/hooks.json or ~/.orthogonalis/hooks.json.',
                });
                return;
            }
            if (cmd === 'revert' || cmd === 'rewind' || cmd === 'undo') {
                handleOpenRevertMenu(arg || undefined);
                return;
            }
            if (cmd === 'copy' || cmd === 'cp' || cmd === 'yank') {
                const replies = collectRecentAssistantReplies(sessionRef.current.entries);
                if (replies.length === 0) {
                    appendEntries({
                        id: `s-${Date.now()}`,
                        role: 'system',
                        text: 'No assistant message to copy.',
                    });
                    return;
                }
                const parsed = parseCopyArgs(arg, replies.length);
                if (!parsed.ok) {
                    appendEntries({
                        id: `s-${Date.now()}`,
                        role: 'system',
                        text: parsed.error,
                    });
                    return;
                }
                const targetText = replies[parsed.age];
                const blocks = extractCodeBlocks(targetText);
                if (blocks.length === 0 || config.copyFullResponse || parsed.forceFull) {
                    void copyTextToClipboard(targetText, DEFAULT_RESPONSE_FILENAME).then((res) => {
                        appendEntries({
                            id: `s-${Date.now()}`,
                            role: 'system',
                            text: `Copied to clipboard (${res.charCount} chars, ${res.lineCount} lines)${res.fallbackPath ? ` · saved to ${res.fallbackPath}` : ''}`,
                        });
                    });
                    return;
                }
                setEffortOpen(false);
                setRevertState(null);
                setCopyState({
                    fullText: targetText,
                    codeBlocks: blocks,
                    messageAge: parsed.age,
                });
                setScreen('session');
                return;
            }
            if (cmd === 'effort') {
                if (arg) {
                    const parsed = parseEffortArg(arg);
                    if (parsed && supportedEfforts.includes(parsed)) {
                        const updated = saveConfig(setEffortLevel(config, parsed));
                        setConfig(updated);
                        return;
                    }
                }
                setEffortOpen(true);
                return;
            }
            if (cmd === 'permissions' ||
                cmd === 'perm' ||
                cmd === 'perms' ||
                cmd === 'trust' ||
                cmd === 'safety') {
                if (arg) {
                    const parsedTier = parsePermissionTierArg(arg);
                    if (parsedTier) {
                        const updated = saveConfig(setPermissionTier(config, parsedTier));
                        setConfig(updated);
                        if (screen === 'session') {
                            appendEntries(userEntry, {
                                id: `s-${Date.now()}`,
                                role: 'system',
                                text: `Permission tier set to ${PERMISSION_TIER_META[parsedTier].label}.`,
                            });
                        }
                        return;
                    }
                }
                openModalScreen('permissions');
                return;
            }
            if (cmd === 'engineer') {
                const args = splitCommandArgs(trimmed.slice(cmdRaw.length + 1));
                const respond = (text) => {
                    appendEntries(userEntry, { id: 's-' + Date.now(), role: 'system', text });
                };
                if (workspace.ssh) {
                    respond('Run /engineer in a terminal on the workspace host.');
                    return;
                }
                if (isEngineerRunCommand(args) && args.length) {
                    if (engineerAbort.current)
                        return;
                    const abort = new AbortController();
                    engineerAbort.current = abort;
                    clearNativeGraphics();
                    setReturnScreen(screen === 'session' ? 'session' : 'fresh');
                    setScreen('engineer');
                    setEngineerView({ running: true });
                    void runEngineerEntry(args, { cwd: workspace.cwd, config, attachments, signal: abort.signal,
                        onChange: (runId, state) => setEngineerView({ running: true, runId, state }),
                    }).then(state => setEngineerView({ running: false, runId: state.runId, state }), error => setEngineerView(previous => ({ ...previous, running: false,
                        error: error instanceof Error ? error.message : String(error) })))
                        .finally(() => { engineerAbort.current = null; });
                    return;
                }
                void import('./core/engineer/command.js')
                    .then(({ runEngineerCommand }) => runEngineerCommand(args, workspace.cwd, attachments))
                    .then(respond, error => respond(error instanceof Error ? error.message : String(error)));
                return;
            }
            if (cmd === 'plan' || cmd === 'orchestrator' || cmd === 'orch') {
                const targetMode = cmd === 'plan' ? 'plan' : 'orchestrator';
                const parsed = parseModeCommandArgs(targetMode, arg);
                if (parsed.kind === 'config') {
                    openModeConfigWizard(targetMode);
                    return;
                }
                if (parsed.kind === 'status') {
                    const runs = workspace.ssh ? [] : listRunStates(workspace.cwd);
                    appendEntries(userEntry, {
                        id: `s-${Date.now()}`,
                        role: 'system',
                        text: runs.length > 0
                            ? `Recent runs (${runs.length}):\n${runs
                                .slice(0, 8)
                                .map((r) => `  - ${r.run_id} [/${r.mode}] ${r.fsm_state} · ${r.phases.filter((p) => p.status === 'verified').length}/${r.phases.length} phases`)
                                .join('\n')}`
                            : 'No runs recorded in .agent/runs/ yet.',
                    });
                    return;
                }
                if (parsed.kind === 'invalid') {
                    appendEntries(userEntry, { id: `s-${Date.now()}`, role: 'system', text: parsed.message });
                    return;
                }
                if (parsed.kind === 'resume') {
                    const runs = workspace.ssh ? [] : listRunStates(workspace.cwd);
                    const targetRunId = pickOrchestratorResumeRunId({
                        explicitRunId: parsed.runId,
                        targetMode,
                        sessionEntries: sessionRef.current.entries,
                        workspaceRuns: runs,
                    });
                    if (!targetRunId) {
                        appendEntries(userEntry, {
                            id: `s-${Date.now()}`,
                            role: 'system',
                            text: `No resumable /${targetMode} run found in .agent/runs/.`,
                        });
                        return;
                    }
                    void launchModeEngineRun(targetMode, { resumeRunId: targetRunId, budgetOverride: parsed.budgetOverride, attachments });
                    return;
                }
                if (parsed.kind === 'inspect') {
                    const rawRole = (parsed.role ?? '').toLowerCase();
                    if (!rawRole || rawRole === 'off' || rawRole === 'none') {
                        setInspectedRole(null);
                        setInspectorState(null);
                        appendEntries(userEntry, {
                            id: `s-${Date.now()}`,
                            role: 'system',
                            text: 'Closed agent work inspector.',
                        });
                        return;
                    }
                    const validRoles = [
                        'orchestrator',
                        'planner',
                        'researcher',
                        'explorer',
                        'plan_reviewer',
                        'coder',
                        'executor',
                        'verifier',
                    ];
                    if (!validRoles.includes(rawRole)) {
                        appendEntries(userEntry, {
                            id: `s-${Date.now()}`,
                            role: 'system',
                            text: `Unknown role "${rawRole}". Valid roles: ${validRoles.join(', ')}, off.`,
                        });
                        return;
                    }
                    setOrchestratorTreeCollapsed(false);
                    setInspectedRole(rawRole);
                    if (orchestratorTree) {
                        setInspectorState(createAgentInspectorState(orchestratorTree.mode, rawRole));
                    }
                    appendEntries(userEntry, {
                        id: `s-${Date.now()}`,
                        role: 'system',
                        text: `Opened agent work view for "${rawRole}".`,
                    });
                    return;
                }
                if (parsed.kind === 'run') {
                    void launchModeEngineRun(targetMode, {
                        goal: parsed.goal,
                        resolveFollowUpInput: parsed.goal,
                        autoApprove: parsed.autoApprove,
                        attachments,
                    });
                    return;
                }
                if (hasPdf) {
                    void launchModeEngineRun(targetMode, { goal: 'Review the attached PDF files.', attachments });
                    return;
                }
                // Bare /orchestrator or /plan: enforce first-run config gate before entering mode
                const gate = validateModeModelConfig(config, targetMode);
                if (!gate.ok) {
                    openModeConfigWizard(targetMode, { notice: gate.notice });
                    return;
                }
                setMode(targetMode === 'orchestrator' ? 'ORCHESTRATOR' : 'PLAN');
                if (screen === 'session') {
                    appendEntries(userEntry, {
                        id: `s-${Date.now()}`,
                        role: 'system',
                        text: targetMode === 'orchestrator'
                            ? 'Switched to ORCHESTRATOR mode. Enter a goal or run /orchestrator <goal> [--auto] (or /orchestrator config).'
                            : 'Switched to PLAN mode. Run /plan <goal> [--auto] to execute Planner -> Executor -> Verifier (or /plan config).',
                    });
                }
                return;
            }
            if (cmd === 'code') {
                setMode('CODE');
                return;
            }
            if (cmd === 'ask') {
                setMode('ASK');
                return;
            }
            if (cmd === 'expand') {
                if (orchestratorTree) {
                    setOrchestratorTreeCollapsed(false);
                    return;
                }
                setSession((prev) => {
                    let targetIdx = -1;
                    for (let i = prev.entries.length - 1; i >= 0; i--) {
                        if (prev.entries[i].role === 'assistant' && prev.entries[i].activity) {
                            targetIdx = i;
                            break;
                        }
                    }
                    if (targetIdx < 0)
                        return prev;
                    return {
                        ...prev,
                        entries: prev.entries.map((item, idx) => idx === targetIdx ? { ...item, activityCollapsed: false } : item),
                    };
                });
                return;
            }
            if (cmd === 'collapse') {
                if (orchestratorTree) {
                    setOrchestratorTreeCollapsed(true);
                    return;
                }
                setSession((prev) => ({
                    ...prev,
                    entries: prev.entries.map((item) => item.role === 'assistant' && item.activity
                        ? { ...item, activityCollapsed: true }
                        : item),
                }));
                return;
            }
            if (cmd === 'model') {
                if (arg) {
                    const all = getAllSelectedModels(config);
                    const q = arg.toLowerCase();
                    const exact = all.filter((m) => m.modelId.toLowerCase() === q);
                    const partial = exact.length > 0
                        ? exact
                        : all.filter((m) => m.modelId.toLowerCase().includes(q));
                    if (partial.length === 1) {
                        const chosen = partial[0];
                        const updated = saveConfig(setActiveModel(config, chosen.key));
                        setConfig(updated);
                        appendEntries(userEntry, {
                            id: `s-${Date.now()}`,
                            role: 'system',
                            text: `Active model switched to ${chosen.modelId} (${chosen.providerName}).`,
                        });
                        return;
                    }
                }
                openModalScreen('model');
                return;
            }
            const installedSkill = getEnabledInstalledSkills().find((s) => s.slug === cmd);
            if (installedSkill) {
                let content = '';
                let lines = 0;
                try {
                    content = fs.readFileSync(installedSkill.skillPath, 'utf8');
                    lines = content.split(/\r?\n/).length;
                }
                catch {
                    content = '';
                }
                const prompt = arg || `Execute skill ${installedSkill.name}`;
                void runModelTurn(prompt, {
                    slug: installedSkill.slug,
                    path: installedSkill.skillPath,
                    lines,
                    content,
                });
                return;
            }
            if (cmd === 'logo') {
                if (arg) {
                    const parsed = parseLogoMode(arg);
                    if (!parsed) {
                        appendEntries(userEntry, {
                            id: `s-${Date.now()}`,
                            role: 'system',
                            text: `Unknown logo mode "${arg}". Use one of: auto, braille, kitty, sixel, iterm2.`,
                        });
                        return;
                    }
                    setLogoModeOverride(parsed);
                    const resolved = detectLogoProtocol(parsed);
                    appendEntries(userEntry, {
                        id: `s-${Date.now()}`,
                        role: 'system',
                        text: `Logo renderer set to "${parsed}" (${describeLogoCapabilities(resolved)}).`,
                    });
                    return;
                }
                appendEntries(userEntry, {
                    id: `s-${Date.now()}`,
                    role: 'system',
                    text: `Logo renderer: ${describeLogoCapabilities(protocol)}. Pass /logo <auto|braille|kitty|sixel|iterm2> to switch.`,
                });
                return;
            }
            if (cmd === 'help') {
                appendEntries(userEntry, {
                    id: `s-${Date.now()}`,
                    role: 'system',
                    text: 'Commands: /orchestrator [config|resume|status|--auto], /plan [config|resume|status|--auto], /new, /resume, /revert, /copy, /permissions, /cost, /usage, /customize, /configure, /model, /effort, /workspace, /code, /ask, /expand, /collapse, /splash, /clear, /help, /exit · Menus: / (commands) · @ (files) · Keys: Tab (mode), Ctrl+O (toggle activity), Ctrl+T (toggle all), Esc (stop streaming · 2× revert), Ctrl+L (new), Ctrl+C (clear/cancel · 2× exit).',
                });
                return;
            }
            appendEntries(userEntry, {
                id: `s-${Date.now()}`,
                role: 'system',
                text: `Unknown command "/${cmd}". Type / to browse commands or /help for shortcuts.`,
            });
            return;
        }
        if (!workspace.ssh) {
            const runId = findLatestSessionOrchestratorRunId(sessionRef.current.entries);
            const blocked = runId ? loadRunState(getRunDir(workspace.cwd, runId)) : null;
            if (blocked?.fsm_state === 'BLOCKED_NEEDS_USER') {
                void launchModeEngineRun(blocked.mode, { goal: trimmed, resolveFollowUpInput: trimmed, attachments });
                return;
            }
        }
        // Detect mid-query /<skill-slug> references so spawned skills load their instructions
        let inlineSkill;
        const skillTokens = Array.from(trimmed.matchAll(/(?:^|\s)\/([a-z0-9_-]+)/gi)).map((m) => m[1].toLowerCase());
        if (skillTokens.length > 0) {
            const enabledSkills = getEnabledInstalledSkills();
            for (const tok of skillTokens) {
                const matched = enabledSkills.find((s) => s.slug === tok);
                if (matched) {
                    try {
                        const content = fs.readFileSync(matched.skillPath, 'utf8');
                        inlineSkill = {
                            slug: matched.slug,
                            path: matched.skillPath,
                            lines: content.split(/\r?\n/).length,
                            content,
                        };
                        break;
                    }
                    catch {
                        // ignore unreadable skill
                    }
                }
            }
        }
        if (mode === 'ORCHESTRATOR' && (hasPdf || (!inlineSkill && !attachments?.length))) {
            if (workspace.ssh) {
                void launchModeEngineRun('orchestrator', { goal: trimmed, attachments });
                return;
            }
            void launchModeEngineRun('orchestrator', {
                goal: trimmed,
                resolveFollowUpInput: trimmed,
                attachments,
            });
            return;
        }
        void runModelTurn(trimmed, inlineSkill, attachments);
    }, [
        abortActiveStream,
        appendEntries,
        clearNativeGraphics,
        config,
        exit,
        handleManualCompact,
        handleResumeSession,
        handleSelectLocalWorkspace,
        isStreaming,
        launchModeEngineRun,
        mode,
        openModalScreen,
        openModeConfigWizard,
        orchestratorTree,
        protocol,
        runModelTurn,
        screen,
        startBrandNewSession,
        supportedEfforts,
        workspace.cwd,
        workspace.ssh,
    ]);
    if (screen === 'loading') {
        return (_jsx(LoadingScreen, { workspace: workspace, protocol: protocol, termCols: dims.cols, termRows: dims.rows, durationMs: fast ? 600 : 1800, hold: holdLoading, onComplete: handleLoadingComplete }));
    }
    if (screen === 'configure') {
        return (_jsx(ConfigureScreen, { config: config, termCols: dims.cols, termRows: dims.rows, onSaveProvider: handleSaveProvider, onCancel: () => setScreen(returnScreen) }));
    }
    if (screen === 'model') {
        return (_jsx(ModelScreen, { config: config, termCols: dims.cols, termRows: dims.rows, onSelectModel: handleSelectModel, onOpenConfigure: () => setScreen('configure'), onCancel: () => setScreen(returnScreen) }));
    }
    if (screen === 'workspace') {
        return (_jsx(WorkspaceScreen, { workspace: workspace, config: config, termCols: dims.cols, termRows: dims.rows, onSelectLocal: handleSelectLocalWorkspace, onConnectSsh: handleConnectSshWorkspace, onCancel: () => setScreen(returnScreen) }));
    }
    if (screen === 'customize') {
        return (_jsx(CustomizeScreen, { workspaceCwd: workspace.cwd, mcpStatuses: mcpStatuses, onRefreshMcp: syncMcpRuntime, termCols: dims.cols, termRows: dims.rows, onChanged: () => setCustomizeRevision((n) => n + 1), onClose: () => setScreen(returnScreen) }));
    }
    if (screen === 'permissions') {
        return (_jsx(PermissionsScreen, { config: config, sessionState: permSessionRef.current, termCols: dims.cols, termRows: dims.rows, onSetTier: handleSetPermissionTier, onSetSandboxMode: handleSetSandboxMode, onSetClassifierModel: handleSetClassifierModel, onAddRule: handleAddPermissionRule, onRemoveRule: handleRemovePermissionRule, onResetSession: handleResetPermissionSession, onClose: () => setScreen(returnScreen) }));
    }
    if (screen === 'mode-config' && modeConfigState) {
        return (_jsx(ModeConfigWizardScreen, { mode: modeConfigState.mode, config: config, hardBlockNotice: modeConfigState.notice, termCols: dims.cols, termRows: dims.rows, onSaveBindings: handleSaveModeBindings, onOpenConfigure: () => {
                setReturnScreen('mode-config');
                setScreen('configure');
            }, onCancel: () => {
                setModeConfigState(null);
                setScreen(returnScreen === 'mode-config' ? 'fresh' : returnScreen);
            } }));
    }
    if (screen === 'resume') {
        return (_jsx(ResumeScreen, { currentSessionId: session.id, initialQuery: resumeInitialQuery, termCols: dims.cols, termRows: dims.rows, onResume: handleResumeSession, onNewSession: startBrandNewSession, onCancel: () => setScreen(returnScreen) }));
    }
    if (screen === 'engineer') {
        return _jsx(EngineerModeScreen, { view: engineerView, onCancel: () => engineerAbort.current?.abort(), onClose: () => setScreen(returnScreen) });
    }
    if (screen === 'usage') {
        return (_jsx(UsageScreen, { usage: session.usage, resolvedPricing: resolvedPricing, modelId: activeModelLabel, providerKind: activeProvider?.kind ?? null, compactionCount: session.compactionCount ?? 0, lastCompactionSavedTokens: session.lastCompactionSavedTokens ?? 0, termCols: dims.cols, termRows: dims.rows, onCompact: () => {
                setScreen('session');
                void handleManualCompact();
            }, onOpenCost: () => setScreen('cost'), onClose: () => setScreen(returnScreen) }));
    }
    if (screen === 'cost') {
        return (_jsx(CostScreen, { usage: session.usage, resolvedPricing: resolvedPricing, modelId: activeModelLabel, modelKey: activeModel?.key ?? null, providerKind: activeProvider?.kind ?? null, termCols: dims.cols, termRows: dims.rows, onSaveOverride: handleSaveModelOverride, onClearOverride: handleClearModelOverride, onRefreshPricing: handleRefreshPricing, onOpenUsage: () => setScreen('usage'), onClose: () => setScreen(returnScreen) }));
    }
    const baseCostUsd = session.usage.turns > 0 && session.usage.hasUnknownCost && session.usage.totalCostUsd === 0
        ? null
        : session.usage.totalCostUsd;
    const liveOrchCostUsd = orchestratorTree && !orchestratorCostSynced ? orchestratorTree.totalCostUsd : 0;
    const displayCostUsd = baseCostUsd === null
        ? orchestratorTree
            ? liveOrchCostUsd
            : null
        : baseCostUsd + liveOrchCostUsd;
    if (screen === 'fresh') {
        return (_jsx(ReceptionScreen, { workspace: workspace, protocol: protocol, mode: mode, effort: effectiveEffort, permissionTier: config.permissions.tier, sandboxMode: config.permissions.sandboxMode ?? 'off', effortOpen: effortOpen, supportedEfforts: supportedEfforts, activeProviderKind: activeProvider?.kind ?? null, activeModelLabel: activeModelLabel, instructionCount: workspaceMetaCounts.instructions, memoryCount: workspaceMetaCounts.memories, costUsd: displayCostUsd, hasUnknownCost: session.usage.hasUnknownCost, termCols: dims.cols, termRows: dims.rows, slashCommands: slashCommands, workspaceFiles: workspaceFiles, clearDraftNonce: clearDraftNonce, ctrlCExitHint: ctrlCExitHint, onSubmit: handleSubmit, onCycleMode: handleCycleMode, onClearSession: startBrandNewSession, onApplyEffort: handleApplyEffort, onCancelEffort: () => setEffortOpen(false), onHasDraftChange: handleHasDraftChange }));
    }
    const contextPercent = computeContextPercent(session.usage.lastTurnActiveContextTokens, resolvedPricing.contextWindow);
    const bgTaskCount = backgroundTasks.filter((t) => t.status === 'running').length;
    return (_jsx(SessionScreen, { workspace: workspace, sessionTitle: session.title, isNamingTitle: isNamingTitle, isStreaming: isStreaming, mode: mode, effort: effectiveEffort, permissionTier: config.permissions.tier, sandboxMode: config.permissions.sandboxMode ?? 'off', effortOpen: effortOpen, pendingApproval: pendingApproval, pendingQuestion: pendingQuestion, orchestratorTree: orchestratorTree, orchestratorTreeCollapsed: orchestratorTreeCollapsed, inspectedRole: inspectedRole, inspectorState: inspectorState, pendingPlanApproval: pendingPlanApproval, pendingInterruptResume: pendingInterruptResume, tasksOpen: tasksOpen, backgroundTasks: backgroundTasks, bgTaskCount: bgTaskCount, queuedSteeringCount: queuedSteeringCount, revertState: revertState
            ? {
                sessionId: session.id,
                fileHistory: session.fileHistory ?? createEmptyFileHistoryState(),
                preselectedEntryId: revertState.preselectedEntryId,
            }
            : null, copyState: copyState, seedPrompt: composerSeed, clearDraftNonce: clearDraftNonce, ctrlCExitHint: ctrlCExitHint, supportedEfforts: supportedEfforts, activeProviderKind: activeProvider?.kind ?? null, activeModelLabel: activeModelLabel, entries: session.entries, contextPercent: contextPercent, costUsd: displayCostUsd, hasUnknownCost: session.usage.hasUnknownCost, termCols: dims.cols, termRows: dims.rows, slashCommands: slashCommands, workspaceFiles: workspaceFiles, onSubmit: handleSubmit, onQueueSteering: handleQueueSteering, onCycleMode: handleCycleMode, onClearSession: startBrandNewSession, onAbortStream: abortActiveStream, onToggleActivity: toggleLatestActivity, onToggleAllActivity: toggleAllActivity, onApplyEffort: handleApplyEffort, onCancelEffort: () => setEffortOpen(false), onResolveApproval: handleResolveApproval, onResolveQuestion: handleResolveQuestion, onResolvePlanApproval: handleResolvePlanApproval, onRespondInterruptResume: handleRespondInterruptResume, onOpenAgentInspector: (role) => {
            if (!orchestratorTree)
                return;
            setOrchestratorTreeCollapsed(false);
            setInspectedRole(role);
            setInspectorState(createAgentInspectorState(orchestratorTree.mode, role));
        }, onInspectorStateChange: setInspectorState, onCloseAgentInspector: () => setInspectorState(null), onReadTaskOutput: (taskId) => processManagerRef.current?.getOutput(taskId, 20)?.output ?? '', onStopTask: (taskId) => {
            processManagerRef.current?.stop(taskId);
            setBackgroundTasks(processManagerRef.current?.list() ?? []);
        }, onCloseTasks: () => setTasksOpen(false), onRevertExecute: handleExecuteRevert, onCancelRevert: () => setRevertState(null), onOpenRevert: () => handleOpenRevertMenu(), onHasDraftChange: handleHasDraftChange, onCopyExecute: handleExecuteCopy, onCancelCopy: () => setCopyState(null) }));
};
