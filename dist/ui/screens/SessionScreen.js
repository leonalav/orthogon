import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Box, measureElement, Text } from 'ink';
import { formatAttachmentChip } from '../../core/media.js';
import { ActivityBlock } from '../components/ActivityBlock.js';
import { AgentInspectorView, } from '../components/AgentInspectorView.js';
import { ApprovalBar } from '../components/ApprovalBar.js';
import { Composer, compressUserPromptLines, tokenizeInlineHighlights, } from '../components/Composer.js';
import { CopyBar } from '../components/CopyBar.js';
import { EffortBar } from '../components/EffortBar.js';
import { HeaderBar } from '../components/HeaderBar.js';
import { InterruptResumeBar, } from '../components/InterruptResumeBar.js';
import { MarkdownText } from '../components/MarkdownText.js';
import { getOrchestratorTreePanelMetrics, OrchestratorTreePanel, } from '../components/OrchestratorTreePanel.js';
import { PlanApprovalBar } from '../components/PlanApprovalBar.js';
import { QuestionBar } from '../components/QuestionBar.js';
import { RevertBar } from '../components/RevertBar.js';
import { Spinner } from '../components/Spinner.js';
import { StatusBar } from '../components/StatusBar.js';
import { TasksBar } from '../components/TasksBar.js';
import { getMouseWheelDirection, TerminalInputContext, useTerminalMouse } from '../terminalInput.js';
import { THEME } from '../theme.js';
const TranscriptEntry = React.memo(({ entry, isLatestActivity, isStreamingEntry, inlineTokens, termCols, userPromptsExpanded = false, }) => {
    if (entry.role === 'user') {
        const contentW = Math.max(16, termCols - 4);
        const compressed = compressUserPromptLines(entry.text, contentW, 2, userPromptsExpanded);
        return (_jsxs(Box, { flexDirection: "column", flexShrink: 0, children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.accent, children: "\u258E" }), _jsx(Text, { color: THEME.accent, bold: true, children: "You" })] }), _jsxs(Box, { paddingLeft: 2, flexDirection: "column", children: [compressed.lines.map((line, lIdx) => {
                            const lineSegs = tokenizeInlineHighlights(line.text, inlineTokens);
                            return (_jsx(Text, { children: lineSegs.map((seg, idx) => (_jsx(Text, { color: seg.highlight ? THEME.accent : THEME.inkPrimary, children: seg.text }, `ut-${lIdx}-${idx}`))) }, `ul-${lIdx}`));
                        }), compressed.isCompressed ? (_jsx(Text, { color: THEME.accent, bold: true, children: `[Pasted text +${compressed.hiddenLines} lines]` })) : null, entry.attachments && entry.attachments.length > 0 ? (_jsx(Text, { color: THEME.accent, children: `📎 ${entry.attachments.map((a, i) => formatAttachmentChip(a, i)).join(' ')}` })) : null] })] }));
    }
    if (entry.role === 'system') {
        return (_jsx(Box, { paddingLeft: 2, flexDirection: "column", flexShrink: 0, children: _jsx(Text, { color: THEME.inkSecondary, children: entry.text }) }));
    }
    const contentWidth = Math.max(20, termCols - 6);
    return (_jsxs(Box, { flexDirection: "column", flexShrink: 0, children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.accent, children: "\u2756" }), _jsx(Text, { color: THEME.inkPrimary, bold: true, children: "Agent" }), isStreamingEntry ? (_jsxs(Box, { gap: 1, children: [_jsx(Spinner, {}), _jsx(Text, { color: THEME.inkMuted, children: "streaming \u00B7 Esc to stop" })] })) : null] }), entry.activity ? (_jsx(ActivityBlock, { activity: entry.activity, collapsed: entry.activityCollapsed ?? true, width: Math.max(24, termCols - 4), isLatest: isLatestActivity })) : null, entry.text ? (_jsx(Box, { paddingLeft: 2, flexDirection: "column", children: _jsx(MarkdownText, { text: entry.text, width: contentWidth }) })) : isStreamingEntry ? (_jsx(Box, { paddingLeft: 2, children: _jsx(Text, { color: THEME.inkMuted, children: "Thinking\u2026" }) })) : null] }));
});
export function computeTranscriptWindowSize(scrollOffset, totalEntries) {
    const base = scrollOffset > 0 ? 16 + Math.ceil(scrollOffset / 2) : 16;
    return Math.max(0, Math.min(totalEntries, base));
}
export const SessionScreen = ({ workspace, sessionTitle, isNamingTitle = false, isStreaming = false, mode, effort, permissionTier = 'request-review', sandboxMode = 'off', effortOpen, pendingApproval = null, pendingQuestion = null, orchestratorTree = null, orchestratorTreeCollapsed = false, inspectedRole = null, inspectorState = null, pendingPlanApproval = null, pendingInterruptResume = null, tasksOpen = false, backgroundTasks = [], bgTaskCount = 0, queuedSteeringCount = 0, revertState = null, copyState = null, seedPrompt = null, clearDraftNonce = 0, ctrlCExitHint = false, supportedEfforts, activeProviderKind, activeModelLabel, entries, contextPercent, costUsd, hasUnknownCost = false, termCols, termRows, slashCommands, workspaceFiles, onSubmit, onQueueSteering, onCycleMode, onClearSession, onAbortStream, onToggleActivity, onToggleAllActivity, onApplyEffort, onCancelEffort, onResolveApproval, onResolveQuestion, onResolvePlanApproval, onRespondInterruptResume, onOpenAgentInspector, onInspectorStateChange, onCloseAgentInspector, onReadTaskOutput, onStopTask, onCloseTasks, onRevertExecute, onCancelRevert, onOpenRevert, onHasDraftChange, onCopyExecute, onCancelCopy, }) => {
    const [scrollOffset, setScrollOffset] = useState(0);
    const viewportRef = useRef(null);
    const contentRef = useRef(null);
    const windowInfoRef = useRef({ entryWindowSize: 0, totalEntries: 0 });
    const lastEntryId = entries[entries.length - 1]?.id ?? '';
    useEffect(() => {
        setScrollOffset(0);
    }, [entries.length, lastEntryId]);
    const handleScrollTranscript = useCallback((deltaLines) => {
        setScrollOffset((prev) => {
            const nextRaw = prev + deltaLines;
            if (nextRaw <= 0)
                return 0;
            const { entryWindowSize: mounted, totalEntries } = windowInfoRef.current;
            const allMounted = mounted >= totalEntries;
            if (allMounted && viewportRef.current && contentRef.current) {
                const vpH = measureElement(viewportRef.current).height;
                const contentH = measureElement(contentRef.current).height;
                if (vpH > 0 && contentH > 0) {
                    const extraRow = prev === 0 && deltaLines > 0 ? 1 : 0;
                    const maxScroll = Math.max(0, contentH - Math.max(1, vpH - extraRow));
                    return Math.max(0, Math.min(maxScroll, nextRaw));
                }
            }
            return Math.max(0, Math.min(2000, nextRaw));
        });
    }, []);
    const maxTitleLen = Math.max(16, termCols - 38);
    const displayTitle = sessionTitle.length > maxTitleLen
        ? sessionTitle.slice(0, maxTitleLen - 1) + '…'
        : sessionTitle;
    const headerLeft = isNamingTitle ? `${displayTitle} · naming…` : displayTitle;
    const branchTag = workspace.ssh
        ? `⇄ ${workspace.ssh.host}`
        : workspace.gitBranch
            ? workspace.gitBranch
            : workspace.dirName;
    const headerRight = activeModelLabel
        ? `${activeModelLabel} · ctx ${contextPercent}%`
        : `ctx ${contextPercent}% · ${branchTag}`;
    const latestActivityId = useMemo(() => {
        for (let i = entries.length - 1; i >= 0; i--) {
            if (entries[i].role === 'assistant' && entries[i].activity) {
                return entries[i].id;
            }
        }
        return null;
    }, [entries]);
    // Keep default transcript rendering capped at 16 entries; expand up to all entries while scrolled up.
    const entryWindowSize = computeTranscriptWindowSize(scrollOffset, entries.length);
    windowInfoRef.current = { entryWindowSize, totalEntries: entries.length };
    const visibleEntries = useMemo(() => (entryWindowSize > 0 ? entries.slice(-entryWindowSize) : []), [entries, entryWindowSize]);
    const inlineTokens = useMemo(() => new Set(slashCommands
        .filter((c) => c.category !== 'CONFIG' && c.category !== 'MODE' && c.category !== 'SESSION')
        .map((c) => `/${c.name}`)), [slashCommands]);
    const frameRows = Math.max(10, termRows - 1);
    const inspectorOpen = Boolean(orchestratorTree && inspectorState && onInspectorStateChange && onCloseAgentInspector);
    const composerActive = !inspectorOpen &&
        !effortOpen &&
        !pendingApproval &&
        !pendingQuestion &&
        !pendingPlanApproval &&
        !pendingInterruptResume &&
        !tasksOpen &&
        !revertState &&
        !copyState;
    const terminalBridge = useContext(TerminalInputContext);
    useEffect(() => {
        if (!terminalBridge)
            return;
        terminalBridge.setMouseTracking(true);
        return () => {
            terminalBridge.setMouseTracking(false);
        };
    }, [terminalBridge]);
    const treePanelWidth = Math.max(36, termCols - 2);
    const treeMetrics = useMemo(() => {
        if (!orchestratorTree || inspectorOpen)
            return null;
        return getOrchestratorTreePanelMetrics(orchestratorTree, treePanelWidth, orchestratorTreeCollapsed, inspectedRole);
    }, [inspectorOpen, inspectedRole, orchestratorTree, orchestratorTreeCollapsed, treePanelWidth]);
    useTerminalMouse(useCallback((ev) => {
        const wheel = getMouseWheelDirection(ev);
        if (wheel !== null) {
            handleScrollTranscript(wheel === 'up' ? 3 : -3);
            return;
        }
        if (!ev.pressed ||
            ev.button !== 0 ||
            orchestratorTreeCollapsed ||
            !treeMetrics ||
            treeMetrics.hitRegions.length === 0 ||
            !onOpenAgentInspector) {
            return;
        }
        // Bottom stack from frameRows down: StatusBar(1) + Composer(3) + optional queued(1) + optional PlanApprovalBar
        const bottomStackRows = 1 +
            3 +
            (queuedSteeringCount > 0 ? 1 : 0) +
            (pendingPlanApproval ? 8 : 0) +
            (pendingInterruptResume ? 6 : 0);
        const panelBottomRow = frameRows - bottomStackRows;
        const panelTopRow = panelBottomRow - treeMetrics.height + 1;
        // Inside panel: border top (1) + header line (1) => tree lines start at panelTopRow + 2
        // Inside col: 1-based col; outer paddingX=1, border=1, inner paddingX=1 => inner col 0 is terminal col 4
        const relRow = ev.row - (panelTopRow + 2);
        const relCol = ev.col - 4;
        for (const region of treeMetrics.hitRegions) {
            if (relRow >= region.rowStart &&
                relRow <= region.rowEnd &&
                relCol >= region.colStart &&
                relCol <= region.colEnd) {
                onOpenAgentInspector(region.role);
                return;
            }
        }
    }, [
        frameRows,
        handleScrollTranscript,
        onOpenAgentInspector,
        orchestratorTreeCollapsed,
        pendingInterruptResume,
        pendingPlanApproval,
        queuedSteeringCount,
        treeMetrics,
    ]), !inspectorOpen && !pendingPlanApproval);
    return (_jsxs(Box, { flexDirection: "column", width: termCols, height: frameRows, children: [_jsx(Box, { flexShrink: 0, children: _jsx(HeaderBar, { leftLabel: headerLeft, rightLabel: headerRight, width: termCols }) }), _jsx(Box, { ref: viewportRef, flexGrow: 1, flexShrink: 1, minHeight: 0, flexDirection: "column", paddingX: 1, paddingY: 0, overflow: "hidden", justifyContent: "flex-end", children: _jsx(Box, { ref: contentRef, flexShrink: 0, flexDirection: "column", gap: 1, marginBottom: -scrollOffset, children: visibleEntries.map((entry, idx) => {
                        const isLastEntry = idx === visibleEntries.length - 1;
                        return (_jsx(TranscriptEntry, { entry: entry, isLatestActivity: entry.id === latestActivityId, isStreamingEntry: Boolean(isStreaming && isLastEntry), inlineTokens: inlineTokens, termCols: termCols }, entry.id));
                    }) }) }), scrollOffset > 0 ? (_jsx(Box, { flexShrink: 0, justifyContent: "flex-end", paddingX: 1, children: _jsx(Text, { color: THEME.inkMuted, children: `↑ scrolled (+${scrollOffset} lines · Wheel/PgDn/Ctrl+D for bottom)` }) })) : null, !pendingPlanApproval && orchestratorTree && inspectorState && onInspectorStateChange && onCloseAgentInspector ? (_jsx(Box, { flexShrink: 0, paddingX: 1, children: _jsx(AgentInspectorView, { tree: orchestratorTree, state: inspectorState, width: Math.max(40, termCols - 2), maxHeight: Math.max(10, frameRows - 8), onChangeState: onInspectorStateChange, onClose: onCloseAgentInspector }) })) : !pendingPlanApproval && orchestratorTree ? (_jsx(Box, { flexShrink: 0, paddingX: 1, children: _jsx(OrchestratorTreePanel, { tree: orchestratorTree, width: Math.max(36, termCols - 2), collapsed: orchestratorTreeCollapsed, inspectedRole: inspectedRole }) })) : null, pendingPlanApproval && onResolvePlanApproval ? (_jsx(Box, { flexShrink: 0, children: _jsx(PlanApprovalBar, { request: pendingPlanApproval, width: termCols, maxHeight: Math.max(10, frameRows - 7), onRespond: onResolvePlanApproval }, pendingPlanApproval.runId) })) : null, pendingInterruptResume && onRespondInterruptResume ? (_jsx(Box, { flexShrink: 0, children: _jsx(InterruptResumeBar, { request: pendingInterruptResume, width: termCols, onRespond: onRespondInterruptResume }) })) : null, effortOpen ? (_jsx(Box, { flexShrink: 0, children: _jsx(EffortBar, { supportedEfforts: supportedEfforts, currentEffort: effort, width: termCols, providerKind: activeProviderKind, modelLabel: activeModelLabel, onApply: onApplyEffort, onCancel: onCancelEffort }) })) : null, pendingApproval && onResolveApproval ? (_jsx(Box, { flexShrink: 0, children: _jsx(ApprovalBar, { request: pendingApproval, width: termCols, onRespond: onResolveApproval }) })) : null, pendingQuestion && onResolveQuestion ? (_jsx(Box, { flexShrink: 0, children: _jsx(QuestionBar, { request: pendingQuestion, width: termCols, onRespond: onResolveQuestion }) })) : null, tasksOpen && onReadTaskOutput && onStopTask && onCloseTasks ? (_jsx(Box, { flexShrink: 0, children: _jsx(TasksBar, { tasks: backgroundTasks, width: termCols, onReadOutput: onReadTaskOutput, onStopTask: onStopTask, onClose: onCloseTasks }) })) : null, queuedSteeringCount > 0 ? (_jsx(Box, { flexShrink: 0, paddingX: 2, children: _jsx(Text, { color: THEME.accent, children: `↳ Queued (${queuedSteeringCount}) · steers agent on next step` }) })) : null, revertState && onRevertExecute && onCancelRevert ? (_jsx(Box, { flexShrink: 0, children: _jsx(RevertBar, { sessionId: revertState.sessionId, entries: entries, fileHistory: revertState.fileHistory, workspace: workspace, preselectedEntryId: revertState.preselectedEntryId, width: termCols, onExecute: onRevertExecute, onCancel: onCancelRevert }) })) : null, copyState && onCopyExecute && onCancelCopy ? (_jsx(Box, { flexShrink: 0, children: _jsx(CopyBar, { fullText: copyState.fullText, codeBlocks: copyState.codeBlocks, messageAge: copyState.messageAge, width: termCols, onExecute: onCopyExecute, onCancel: onCancelCopy }) })) : null, _jsx(Box, { flexShrink: 0, children: _jsx(Composer, { mode: mode, width: termCols, termRows: frameRows, isActive: composerActive, isStreaming: isStreaming, workspaceCwd: workspace.cwd, slashCommands: slashCommands, workspaceFiles: workspaceFiles, seedPrompt: seedPrompt, clearDraftNonce: clearDraftNonce, allowQueueWhileStreaming: Boolean(onQueueSteering), placeholder: pendingApproval
                        ? 'Respond to approval prompt above (y/a/n/f/Esc)...'
                        : pendingPlanApproval
                            ? 'Approve, revise, or cancel plan above (Enter/a/r/Esc)...'
                            : pendingInterruptResume
                                ? `Resume interrupted ${pendingInterruptResume.role.toUpperCase()} above (Enter/y/n/Esc)...`
                                : pendingQuestion
                                    ? 'Answer question above (↑/↓/Enter/o/Esc)...'
                                    : tasksOpen
                                        ? 'Manage background tasks above (↑/↓/Enter/x/Esc)...'
                                        : revertState
                                            ? 'Choose checkpoint to revert above (↑/↓/Enter/Esc)...'
                                            : copyState
                                                ? 'Choose block to copy above (↑/↓/Enter/w/Esc)...'
                                                : isStreaming
                                                    ? 'Type to steer next step (Enter) or press Esc to stop...'
                                                    : 'Follow up... (/new, /revert, /copy, /tasks, /permissions, / commands, @ files)', onSubmit: onSubmit, onQueueSteering: onQueueSteering, onCycleMode: onCycleMode, onClearSession: onClearSession, onAbortStream: onAbortStream, onToggleActivity: onToggleActivity, onToggleAllActivity: onToggleAllActivity, onScrollTranscript: handleScrollTranscript, onOpenRevert: onOpenRevert, onHasDraftChange: onHasDraftChange }) }), _jsx(Box, { flexShrink: 0, children: _jsx(StatusBar, { mode: mode, effort: effort, permissionTier: permissionTier, contextPercent: contextPercent, costUsd: costUsd, hasUnknownCost: hasUnknownCost, bgTaskCount: bgTaskCount, sandboxMode: sandboxMode, isSsh: Boolean(workspace.ssh), width: termCols, inSession: true, ctrlCExitHint: ctrlCExitHint }) })] }));
};
