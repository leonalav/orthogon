import React, { useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import type { SlashCommandItem } from '../../core/commands.js';
import type { PermissionTier } from '../../core/config.js';
import type { EffortLevel } from '../../core/effort.js';
import type { WorkspaceFile } from '../../core/files.js';
import type { MediaAttachment } from '../../core/media.js';
import type { ProviderKind } from '../../core/providers.js';
import type { SandboxMode } from '../../core/sandbox.js';
import type { WorkspaceInfo } from '../../core/workspace.js';
import { Composer } from '../components/Composer.js';
import { EffortBar } from '../components/EffortBar.js';
import { HeaderBar } from '../components/HeaderBar.js';
import { type AgentMode, StatusBar } from '../components/StatusBar.js';
import type { ResolvedLogoProtocol } from '../logo/capabilities.js';
import { renderBrailleGrid } from '../logo/braille.js';
import { TerminalLogo } from '../logo/TerminalLogo.js';
import { THEME } from '../theme.js';

export interface ReceptionScreenProps {
  workspace: WorkspaceInfo;
  protocol: ResolvedLogoProtocol;
  mode: AgentMode;
  effort: EffortLevel;
  permissionTier?: PermissionTier;
  sandboxMode?: SandboxMode;
  effortOpen: boolean;
  supportedEfforts: readonly EffortLevel[];
  activeProviderKind?: ProviderKind | null;
  activeModelLabel?: string | null;
  instructionCount?: number;
  memoryCount?: number;
  costUsd: number | null;
  hasUnknownCost?: boolean;
  termCols: number;
  termRows: number;
  slashCommands: SlashCommandItem[];
  workspaceFiles: WorkspaceFile[];
  clearDraftNonce?: number;
  ctrlCExitHint?: boolean;
  onSubmit: (value: string, attachments?: MediaAttachment[]) => void;
  onCycleMode: () => void;
  onClearSession: () => void;
  onApplyEffort: (effort: EffortLevel) => void;
  onCancelEffort: () => void;
  onHasDraftChange?: (hasDraft: boolean) => void;
}

export function selectReceptionLogoCols(termCols: number): number {
  return Math.max(30, Math.min(48, Math.floor(termCols * 0.58)));
}

export const ReceptionScreen: React.FC<ReceptionScreenProps> = ({
  workspace,
  protocol,
  mode,
  effort,
  permissionTier = 'request-review',
  sandboxMode = 'off',
  effortOpen,
  supportedEfforts,
  activeProviderKind,
  activeModelLabel,
  instructionCount = 0,
  memoryCount = 0,
  costUsd,
  hasUnknownCost = false,
  termCols,
  termRows,
  slashCommands,
  workspaceFiles,
  clearDraftNonce = 0,
  ctrlCExitHint = false,
  onSubmit,
  onCycleMode,
  onClearSession,
  onApplyEffort,
  onCancelEffort,
  onHasDraftChange,
}) => {
  const [paletteOpen, setPaletteOpen] = useState(false);

  const logoCols = useMemo(() => selectReceptionLogoCols(termCols), [termCols]);
  const grid = useMemo(() => renderBrailleGrid('2', logoCols), [logoCols]);

  const gitMeta = workspace.ssh
    ? `ssh: ${workspace.ssh.user}@${workspace.ssh.host}${workspace.gitBranch && workspace.gitBranch !== 'ssh-preview' ? ` · git: ${workspace.gitBranch}` : ''}`
    : workspace.isGitRepo
      ? `git: ${workspace.gitBranch} · ${workspace.gitDirty ? 'dirty' : 'clean'}`
      : `${workspace.fileCount} items`;
  const contextBadges: string[] = [];
  if (instructionCount > 0) {
    contextBadges.push(`${instructionCount} rule${instructionCount === 1 ? '' : 's'}`);
  }
  if (memoryCount > 0) {
    contextBadges.push(`${memoryCount} memor${memoryCount === 1 ? 'y' : 'ies'}`);
  }
  const workspaceMeta =
    contextBadges.length > 0
      ? `${workspace.displayPath}  ·  ${gitMeta}  ·  ${contextBadges.join(' · ')}`
      : `${workspace.displayPath}  ·  ${gitMeta}`;

  // HeaderBar (2) + Composer (3) + StatusBar (1) = 6 fixed rows
  const bodyRows = Math.max(12, termRows - 6);
  const heroRows = grid.rows + 7;
  const startRow = Math.max(3, 2 + Math.floor((bodyRows - heroRows) / 2) + 1);
  const hideHints = (paletteOpen || effortOpen) && termRows < 30;

  const headerRight = activeModelLabel
    ? workspace.ssh
      ? `⇄ ${activeModelLabel}`
      : activeModelLabel
    : workspace.ssh
      ? '⇄ ssh session'
      : 'fresh session';

  return (
    <Box flexDirection="column" width={termCols} height={Math.max(10, termRows - 1)}>
      <HeaderBar rightLabel={headerRight} width={termCols} />

      <Box
        flexGrow={1}
        flexDirection="column"
        alignItems="center"
        justifyContent="center"
        overflow="hidden"
      >
        <TerminalLogo
          variant="2"
          cols={logoCols}
          protocol={protocol}
          centerInViewport={{ termCols, startRow }}
        />

        <Box flexDirection="column" alignItems="center" marginTop={1}>
          <Text color={THEME.inkSecondary}>Architectural Coding Agent</Text>
          <Text color={workspace.ssh ? THEME.accent : THEME.inkMuted}>{workspaceMeta}</Text>
        </Box>

        {!hideHints ? (
          <Box flexDirection="column" marginTop={1} gap={0}>
            <Box gap={4}>
              <Box width={36} gap={1}>
                <Text color={THEME.accent}>/configure</Text>
                <Text color={THEME.inkSecondary}>setup providers & models</Text>
              </Box>
              <Box width={28} gap={1}>
                <Text color={THEME.accent}>/model</Text>
                <Text color={THEME.inkSecondary}>switch active model</Text>
              </Box>
            </Box>
            <Box gap={4}>
              <Box width={36} gap={1}>
                <Text color={THEME.accent}>/effort</Text>
                <Text color={THEME.inkSecondary}>reasoning effort slider</Text>
              </Box>
              <Box width={28} gap={1}>
                <Text color={THEME.accent}>/workspace</Text>
                <Text color={THEME.inkSecondary}>switch dir / SSH</Text>
              </Box>
            </Box>
            <Box gap={4}>
              <Box width={36} gap={1}>
                <Text color={THEME.accent}>/customize</Text>
                <Text color={THEME.inkSecondary}>plugins, MCP & skills</Text>
              </Box>
              <Box width={28} gap={1}>
                <Text color={THEME.accent}>/help</Text>
                <Text color={THEME.inkSecondary}>commands & keys</Text>
              </Box>
            </Box>
          </Box>
        ) : null}
      </Box>

      {effortOpen ? (
        <EffortBar
          supportedEfforts={supportedEfforts}
          currentEffort={effort}
          width={termCols}
          providerKind={activeProviderKind}
          modelLabel={activeModelLabel}
          onApply={onApplyEffort}
          onCancel={onCancelEffort}
        />
      ) : null}

      <Composer
        mode={mode}
        width={termCols}
        termRows={termRows}
        isActive={!effortOpen}
        workspaceCwd={workspace.cwd}
        slashCommands={slashCommands}
        workspaceFiles={workspaceFiles}
        clearDraftNonce={clearDraftNonce}
        onSubmit={onSubmit}
        onCycleMode={onCycleMode}
        onClearSession={onClearSession}
        onPaletteOpenChange={setPaletteOpen}
        onHasDraftChange={onHasDraftChange}
      />
      <StatusBar
        mode={mode}
        effort={effort}
        permissionTier={permissionTier}
        contextPercent={0}
        costUsd={costUsd}
        hasUnknownCost={hasUnknownCost}
        sandboxMode={sandboxMode}
        isSsh={Boolean(workspace.ssh)}
        width={termCols}
        ctrlCExitHint={ctrlCExitHint}
      />
    </Box>
  );
};
