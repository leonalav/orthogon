import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Box, type DOMElement, measureElement, Text } from 'ink';
import type { ApprovalRequest, ApprovalResponse } from '../../core/agent.js';
import type { CodeBlockItem } from '../../core/clipboard.js';
import type { SlashCommandItem } from '../../core/commands.js';
import type { PermissionTier } from '../../core/config.js';
import type { EffortLevel } from '../../core/effort.js';
import type { FileHistoryState } from '../../core/fileHistory.js';
import type { WorkspaceFile } from '../../core/files.js';
import { formatAttachmentChip, type MediaAttachment } from '../../core/media.js';
import type { BackgroundTaskInfo } from '../../core/processManager.js';
import type { ProviderKind } from '../../core/providers.js';
import type { SandboxMode } from '../../core/sandbox.js';
import type { ChatEntry } from '../../core/sessions.js';
import type {
  PlanApprovalDecision,
  PlanApprovalRequest,
} from '../../core/orchestrator/engine.js';
import type {
  HierarchyTreeViewState,
  TreeNodeRole,
} from '../../core/orchestrator/events.js';
import type { AskUserRequest, AskUserResponse } from '../../core/tools/types.js';
import type { WorkspaceInfo } from '../../core/workspace.js';
import { ActivityBlock } from '../components/ActivityBlock.js';
import {
  type AgentInspectorState,
  AgentInspectorView,
} from '../components/AgentInspectorView.js';
import { ApprovalBar } from '../components/ApprovalBar.js';
import {
  Composer,
  compressUserPromptLines,
  tokenizeInlineHighlights,
} from '../components/Composer.js';
import { CopyBar, type CopyBarSelection } from '../components/CopyBar.js';
import { EffortBar } from '../components/EffortBar.js';
import { HeaderBar } from '../components/HeaderBar.js';
import {
  InterruptResumeBar,
  type InterruptResumeRequest,
} from '../components/InterruptResumeBar.js';
import { MarkdownText } from '../components/MarkdownText.js';
import {
  getOrchestratorTreePanelMetrics,
  OrchestratorTreePanel,
} from '../components/OrchestratorTreePanel.js';
import { PlanApprovalBar } from '../components/PlanApprovalBar.js';
import { QuestionBar } from '../components/QuestionBar.js';
import { type RevertAction, RevertBar } from '../components/RevertBar.js';
import { Spinner } from '../components/Spinner.js';
import { type AgentMode, StatusBar } from '../components/StatusBar.js';
import { TasksBar } from '../components/TasksBar.js';
import { getMouseWheelDirection, TerminalInputContext, useTerminalMouse } from '../terminalInput.js';
import { THEME } from '../theme.js';

export type { ChatEntry };

interface TranscriptEntryProps {
  entry: ChatEntry;
  isLatestActivity: boolean;
  isStreamingEntry: boolean;
  inlineTokens: ReadonlySet<string>;
  termCols: number;
  userPromptsExpanded?: boolean;
}

const TranscriptEntry: React.FC<TranscriptEntryProps> = React.memo(({
  entry,
  isLatestActivity,
  isStreamingEntry,
  inlineTokens,
  termCols,
  userPromptsExpanded = false,
}) => {
  if (entry.role === 'user') {
    const contentW = Math.max(16, termCols - 4);
    const compressed = compressUserPromptLines(
      entry.text,
      contentW,
      2,
      userPromptsExpanded,
    );
    return (
      <Box flexDirection="column" flexShrink={0}>
        <Box gap={1}>
          <Text color={THEME.accent}>▎</Text>
          <Text color={THEME.accent} bold>
            You
          </Text>
        </Box>
        <Box paddingLeft={2} flexDirection="column">
          {compressed.lines.map((line, lIdx) => {
            const lineSegs = tokenizeInlineHighlights(line.text, inlineTokens);
            return (
              <Text key={`ul-${lIdx}`}>
                {lineSegs.map((seg, idx) => (
                  <Text
                    key={`ut-${lIdx}-${idx}`}
                    color={seg.highlight ? THEME.accent : THEME.inkPrimary}
                  >
                    {seg.text}
                  </Text>
                ))}
              </Text>
            );
          })}
          {compressed.isCompressed ? (
            <Text color={THEME.accent} bold>
              {`[Pasted text +${compressed.hiddenLines} lines]`}
            </Text>
          ) : null}
          {entry.attachments && entry.attachments.length > 0 ? (
            <Text color={THEME.accent}>
              {`📎 ${entry.attachments.map((a, i) => formatAttachmentChip(a, i)).join(' ')}`}
            </Text>
          ) : null}
        </Box>
      </Box>
    );
  }

  if (entry.role === 'system') {
    return (
      <Box paddingLeft={2} flexDirection="column" flexShrink={0}>
        <Text color={THEME.inkSecondary}>{entry.text}</Text>
      </Box>
    );
  }

  const contentWidth = Math.max(20, termCols - 6);

  return (
    <Box flexDirection="column" flexShrink={0}>
      <Box gap={1}>
        <Text color={THEME.accent}>❖</Text>
        <Text color={THEME.inkPrimary} bold>
          Agent
        </Text>
        {isStreamingEntry ? (
          <Box gap={1}>
            <Spinner />
            <Text color={THEME.inkMuted}>streaming · Esc to stop</Text>
          </Box>
        ) : null}
      </Box>

      {entry.activity ? (
        <ActivityBlock
          activity={entry.activity}
          collapsed={entry.activityCollapsed ?? true}
          width={Math.max(24, termCols - 4)}
          isLatest={isLatestActivity}
        />
      ) : null}

      {entry.text ? (
        <Box paddingLeft={2} flexDirection="column">
          <MarkdownText text={entry.text} width={contentWidth} />
        </Box>
      ) : isStreamingEntry ? (
        <Box paddingLeft={2}>
          <Text color={THEME.inkMuted}>Thinking…</Text>
        </Box>
      ) : null}
    </Box>
  );
});

export interface SessionScreenProps {
  workspace: WorkspaceInfo;
  sessionTitle: string;
  isNamingTitle?: boolean;
  isStreaming?: boolean;
  mode: AgentMode;
  effort: EffortLevel;
  permissionTier?: PermissionTier;
  sandboxMode?: SandboxMode;
  effortOpen: boolean;
  pendingApproval?: ApprovalRequest | null;
  pendingQuestion?: AskUserRequest | null;
  orchestratorTree?: HierarchyTreeViewState | null;
  orchestratorTreeCollapsed?: boolean;
  inspectedRole?: TreeNodeRole | null;
  inspectorState?: AgentInspectorState | null;
  pendingPlanApproval?: PlanApprovalRequest | null;
  pendingInterruptResume?: InterruptResumeRequest | null;
  tasksOpen?: boolean;
  backgroundTasks?: BackgroundTaskInfo[];
  bgTaskCount?: number;
  queuedSteeringCount?: number;
  revertState?: {
    sessionId: string;
    fileHistory: FileHistoryState;
    preselectedEntryId?: string | null;
  } | null;
  copyState?: {
    fullText: string;
    codeBlocks: CodeBlockItem[];
    messageAge: number;
  } | null;
  seedPrompt?: { text: string; nonce: number } | null;
  clearDraftNonce?: number;
  ctrlCExitHint?: boolean;
  supportedEfforts: readonly EffortLevel[];
  activeProviderKind?: ProviderKind | null;
  activeModelLabel?: string | null;
  entries: ChatEntry[];
  contextPercent: number;
  costUsd: number | null;
  hasUnknownCost?: boolean;
  termCols: number;
  termRows: number;
  slashCommands: SlashCommandItem[];
  workspaceFiles: WorkspaceFile[];
  onSubmit: (value: string, attachments?: MediaAttachment[]) => void;
  onQueueSteering?: (value: string) => void;
  onCycleMode: () => void;
  onClearSession: () => void;
  onAbortStream: () => void;
  onToggleActivity: () => void;
  onToggleAllActivity: () => void;
  onApplyEffort: (effort: EffortLevel) => void;
  onCancelEffort: () => void;
  onResolveApproval?: (response: ApprovalResponse) => void;
  onResolveQuestion?: (response: AskUserResponse) => void;
  onResolvePlanApproval?: (decision: PlanApprovalDecision) => void;
  onRespondInterruptResume?: (resume: boolean) => void;
  onOpenAgentInspector?: (role: TreeNodeRole) => void;
  onInspectorStateChange?: (next: AgentInspectorState) => void;
  onCloseAgentInspector?: () => void;
  onReadTaskOutput?: (taskId: string) => string;
  onStopTask?: (taskId: string) => void;
  onCloseTasks?: () => void;
  onRevertExecute?: (targetEntry: ChatEntry, action: RevertAction) => Promise<void>;
  onCancelRevert?: () => void;
  onOpenRevert?: () => void;
  onHasDraftChange?: (hasDraft: boolean) => void;
  onCopyExecute?: (selection: CopyBarSelection) => Promise<void>;
  onCancelCopy?: () => void;
}

export function computeTranscriptWindowSize(scrollOffset: number, totalEntries: number): number {
  const base = scrollOffset > 0 ? 16 + Math.ceil(scrollOffset / 2) : 16;
  return Math.max(0, Math.min(totalEntries, base));
}

export const SessionScreen: React.FC<SessionScreenProps> = ({
  workspace,
  sessionTitle,
  isNamingTitle = false,
  isStreaming = false,
  mode,
  effort,
  permissionTier = 'request-review',
  sandboxMode = 'off',
  effortOpen,
  pendingApproval = null,
  pendingQuestion = null,
  orchestratorTree = null,
  orchestratorTreeCollapsed = false,
  inspectedRole = null,
  inspectorState = null,
  pendingPlanApproval = null,
  pendingInterruptResume = null,
  tasksOpen = false,
  backgroundTasks = [],
  bgTaskCount = 0,
  queuedSteeringCount = 0,
  revertState = null,
  copyState = null,
  seedPrompt = null,
  clearDraftNonce = 0,
  ctrlCExitHint = false,
  supportedEfforts,
  activeProviderKind,
  activeModelLabel,
  entries,
  contextPercent,
  costUsd,
  hasUnknownCost = false,
  termCols,
  termRows,
  slashCommands,
  workspaceFiles,
  onSubmit,
  onQueueSteering,
  onCycleMode,
  onClearSession,
  onAbortStream,
  onToggleActivity,
  onToggleAllActivity,
  onApplyEffort,
  onCancelEffort,
  onResolveApproval,
  onResolveQuestion,
  onResolvePlanApproval,
  onRespondInterruptResume,
  onOpenAgentInspector,
  onInspectorStateChange,
  onCloseAgentInspector,
  onReadTaskOutput,
  onStopTask,
  onCloseTasks,
  onRevertExecute,
  onCancelRevert,
  onOpenRevert,
  onHasDraftChange,
  onCopyExecute,
  onCancelCopy,
}) => {
  const [scrollOffset, setScrollOffset] = useState(0);
  const viewportRef = useRef<DOMElement>(null);
  const contentRef = useRef<DOMElement>(null);
  const windowInfoRef = useRef({ entryWindowSize: 0, totalEntries: 0 });

  const lastEntryId = entries[entries.length - 1]?.id ?? '';
  useEffect(() => {
    setScrollOffset(0);
  }, [entries.length, lastEntryId]);

  const handleScrollTranscript = useCallback((deltaLines: number) => {
    setScrollOffset((prev) => {
      const nextRaw = prev + deltaLines;
      if (nextRaw <= 0) return 0;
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
  const displayTitle =
    sessionTitle.length > maxTitleLen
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
  const visibleEntries = useMemo(
    () => (entryWindowSize > 0 ? entries.slice(-entryWindowSize) : []),
    [entries, entryWindowSize],
  );
  const inlineTokens = useMemo(
    () =>
      new Set(
        slashCommands
          .filter((c) => c.category !== 'CONFIG' && c.category !== 'MODE' && c.category !== 'SESSION')
          .map((c) => `/${c.name}`),
      ),
    [slashCommands],
  );

  const frameRows = Math.max(10, termRows - 1);
  const inspectorOpen = Boolean(
    orchestratorTree && inspectorState && onInspectorStateChange && onCloseAgentInspector,
  );
  const composerActive =
    !inspectorOpen &&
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
    if (!terminalBridge) return;
    terminalBridge.setMouseTracking(true);
    return () => {
      terminalBridge.setMouseTracking(false);
    };
  }, [terminalBridge]);

  const treePanelWidth = Math.max(36, termCols - 2);
  const treeMetrics = useMemo(() => {
    if (!orchestratorTree || inspectorOpen) return null;
    return getOrchestratorTreePanelMetrics(
      orchestratorTree,
      treePanelWidth,
      orchestratorTreeCollapsed,
      inspectedRole,
    );
  }, [inspectorOpen, inspectedRole, orchestratorTree, orchestratorTreeCollapsed, treePanelWidth]);

  useTerminalMouse(
    useCallback(
      (ev) => {
        const wheel = getMouseWheelDirection(ev);
        if (wheel !== null) {
          handleScrollTranscript(wheel === 'up' ? 3 : -3);
          return;
        }
        if (
          !ev.pressed ||
          ev.button !== 0 ||
          orchestratorTreeCollapsed ||
          !treeMetrics ||
          treeMetrics.hitRegions.length === 0 ||
          !onOpenAgentInspector
        ) {
          return;
        }
        // Bottom stack from frameRows down: StatusBar(1) + Composer(3) + optional queued(1) + optional PlanApprovalBar
        const bottomStackRows =
          1 +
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
          if (
            relRow >= region.rowStart &&
            relRow <= region.rowEnd &&
            relCol >= region.colStart &&
            relCol <= region.colEnd
          ) {
            onOpenAgentInspector(region.role);
            return;
          }
        }
      },
      [
        frameRows,
        handleScrollTranscript,
        onOpenAgentInspector,
        orchestratorTreeCollapsed,
        pendingInterruptResume,
        pendingPlanApproval,
        queuedSteeringCount,
        treeMetrics,
      ],
    ),
    !inspectorOpen && !pendingPlanApproval,
  );

  return (
    <Box flexDirection="column" width={termCols} height={frameRows}>
      <Box flexShrink={0}>
        <HeaderBar leftLabel={headerLeft} rightLabel={headerRight} width={termCols} />
      </Box>

      <Box
        ref={viewportRef}
        flexGrow={1}
        flexShrink={1}
        minHeight={0}
        flexDirection="column"
        paddingX={1}
        paddingY={0}
        overflow="hidden"
        justifyContent="flex-end"
      >
        <Box
          ref={contentRef}
          flexShrink={0}
          flexDirection="column"
          gap={1}
          marginBottom={-scrollOffset}
        >
          {visibleEntries.map((entry, idx) => {
            const isLastEntry = idx === visibleEntries.length - 1;
            return (
              <TranscriptEntry
                key={entry.id}
                entry={entry}
                isLatestActivity={entry.id === latestActivityId}
                isStreamingEntry={Boolean(isStreaming && isLastEntry)}
                inlineTokens={inlineTokens}
                termCols={termCols}
              />
            );
          })}
        </Box>
      </Box>

      {scrollOffset > 0 ? (
        <Box flexShrink={0} justifyContent="flex-end" paddingX={1}>
          <Text color={THEME.inkMuted}>
            {`↑ scrolled (+${scrollOffset} lines · Wheel/PgDn/Ctrl+D for bottom)`}
          </Text>
        </Box>
      ) : null}

      {!pendingPlanApproval && orchestratorTree && inspectorState && onInspectorStateChange && onCloseAgentInspector ? (
        <Box flexShrink={0} paddingX={1}>
          <AgentInspectorView
            tree={orchestratorTree}
            state={inspectorState}
            width={Math.max(40, termCols - 2)}
            maxHeight={Math.max(10, frameRows - 8)}
            onChangeState={onInspectorStateChange}
            onClose={onCloseAgentInspector}
          />
        </Box>
      ) : !pendingPlanApproval && orchestratorTree ? (
        <Box flexShrink={0} paddingX={1}>
          <OrchestratorTreePanel
            tree={orchestratorTree}
            width={Math.max(36, termCols - 2)}
            collapsed={orchestratorTreeCollapsed}
            inspectedRole={inspectedRole}
          />
        </Box>
      ) : null}

      {pendingPlanApproval && onResolvePlanApproval ? (
        <Box flexShrink={0}>
          <PlanApprovalBar
            key={pendingPlanApproval.runId}
            request={pendingPlanApproval}
            width={termCols}
            maxHeight={Math.max(10, frameRows - 7)}
            onRespond={onResolvePlanApproval}
          />
        </Box>
      ) : null}

      {pendingInterruptResume && onRespondInterruptResume ? (
        <Box flexShrink={0}>
          <InterruptResumeBar
            request={pendingInterruptResume}
            width={termCols}
            onRespond={onRespondInterruptResume}
          />
        </Box>
      ) : null}

      {effortOpen ? (
        <Box flexShrink={0}>
          <EffortBar
            supportedEfforts={supportedEfforts}
            currentEffort={effort}
            width={termCols}
            providerKind={activeProviderKind}
            modelLabel={activeModelLabel}
            onApply={onApplyEffort}
            onCancel={onCancelEffort}
          />
        </Box>
      ) : null}

      {pendingApproval && onResolveApproval ? (
        <Box flexShrink={0}>
          <ApprovalBar
            request={pendingApproval}
            width={termCols}
            onRespond={onResolveApproval}
          />
        </Box>
      ) : null}

      {pendingQuestion && onResolveQuestion ? (
        <Box flexShrink={0}>
          <QuestionBar
            request={pendingQuestion}
            width={termCols}
            onRespond={onResolveQuestion}
          />
        </Box>
      ) : null}

      {tasksOpen && onReadTaskOutput && onStopTask && onCloseTasks ? (
        <Box flexShrink={0}>
          <TasksBar
            tasks={backgroundTasks}
            width={termCols}
            onReadOutput={onReadTaskOutput}
            onStopTask={onStopTask}
            onClose={onCloseTasks}
          />
        </Box>
      ) : null}

      {queuedSteeringCount > 0 ? (
        <Box flexShrink={0} paddingX={2}>
          <Text color={THEME.accent}>
            {`↳ Queued (${queuedSteeringCount}) · steers agent on next step`}
          </Text>
        </Box>
      ) : null}

      {revertState && onRevertExecute && onCancelRevert ? (
        <Box flexShrink={0}>
          <RevertBar
            sessionId={revertState.sessionId}
            entries={entries}
            fileHistory={revertState.fileHistory}
            workspace={workspace}
            preselectedEntryId={revertState.preselectedEntryId}
            width={termCols}
            onExecute={onRevertExecute}
            onCancel={onCancelRevert}
          />
        </Box>
      ) : null}

      {copyState && onCopyExecute && onCancelCopy ? (
        <Box flexShrink={0}>
          <CopyBar
            fullText={copyState.fullText}
            codeBlocks={copyState.codeBlocks}
            messageAge={copyState.messageAge}
            width={termCols}
            onExecute={onCopyExecute}
            onCancel={onCancelCopy}
          />
        </Box>
      ) : null}

      <Box flexShrink={0}>
        <Composer
          mode={mode}
          width={termCols}
          termRows={frameRows}
          isActive={composerActive}
          isStreaming={isStreaming}
          workspaceCwd={workspace.cwd}
          slashCommands={slashCommands}
          workspaceFiles={workspaceFiles}
          seedPrompt={seedPrompt}
          clearDraftNonce={clearDraftNonce}
          allowQueueWhileStreaming={Boolean(onQueueSteering)}
          placeholder={
            pendingApproval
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
                        : 'Follow up... (/new, /revert, /copy, /tasks, /permissions, / commands, @ files)'
          }
          onSubmit={onSubmit}
          onQueueSteering={onQueueSteering}
          onCycleMode={onCycleMode}
          onClearSession={onClearSession}
          onAbortStream={onAbortStream}
          onToggleActivity={onToggleActivity}
          onToggleAllActivity={onToggleAllActivity}
          onScrollTranscript={handleScrollTranscript}
          onOpenRevert={onOpenRevert}
          onHasDraftChange={onHasDraftChange}
        />
      </Box>
      <Box flexShrink={0}>
        <StatusBar
          mode={mode}
          effort={effort}
          permissionTier={permissionTier}
          contextPercent={contextPercent}
          costUsd={costUsd}
          hasUnknownCost={hasUnknownCost}
          bgTaskCount={bgTaskCount}
          sandboxMode={sandboxMode}
          isSsh={Boolean(workspace.ssh)}
          width={termCols}
          inSession
          ctrlCExitHint={ctrlCExitHint}
        />
      </Box>
    </Box>
  );
};
