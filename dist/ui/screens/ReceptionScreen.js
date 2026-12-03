import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import { Composer } from '../components/Composer.js';
import { EffortBar } from '../components/EffortBar.js';
import { HeaderBar } from '../components/HeaderBar.js';
import { StatusBar } from '../components/StatusBar.js';
import { renderBrailleGrid } from '../logo/braille.js';
import { TerminalLogo } from '../logo/TerminalLogo.js';
import { THEME } from '../theme.js';
export function selectReceptionLogoCols(termCols) {
    return Math.max(30, Math.min(48, Math.floor(termCols * 0.58)));
}
export const ReceptionScreen = ({ workspace, protocol, mode, effort, permissionTier = 'request-review', sandboxMode = 'off', effortOpen, supportedEfforts, activeProviderKind, activeModelLabel, instructionCount = 0, memoryCount = 0, costUsd, hasUnknownCost = false, termCols, termRows, slashCommands, workspaceFiles, clearDraftNonce = 0, ctrlCExitHint = false, onSubmit, onCycleMode, onClearSession, onApplyEffort, onCancelEffort, onHasDraftChange, }) => {
    const [paletteOpen, setPaletteOpen] = useState(false);
    const logoCols = useMemo(() => selectReceptionLogoCols(termCols), [termCols]);
    const grid = useMemo(() => renderBrailleGrid('2', logoCols), [logoCols]);
    const gitMeta = workspace.ssh
        ? `ssh: ${workspace.ssh.user}@${workspace.ssh.host}${workspace.gitBranch && workspace.gitBranch !== 'ssh-preview' ? ` · git: ${workspace.gitBranch}` : ''}`
        : workspace.isGitRepo
            ? `git: ${workspace.gitBranch} · ${workspace.gitDirty ? 'dirty' : 'clean'}`
            : `${workspace.fileCount} items`;
    const contextBadges = [];
    if (instructionCount > 0) {
        contextBadges.push(`${instructionCount} rule${instructionCount === 1 ? '' : 's'}`);
    }
    if (memoryCount > 0) {
        contextBadges.push(`${memoryCount} memor${memoryCount === 1 ? 'y' : 'ies'}`);
    }
    const workspaceMeta = contextBadges.length > 0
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
    return (_jsxs(Box, { flexDirection: "column", width: termCols, height: Math.max(10, termRows - 1), children: [_jsx(HeaderBar, { rightLabel: headerRight, width: termCols }), _jsxs(Box, { flexGrow: 1, flexDirection: "column", alignItems: "center", justifyContent: "center", overflow: "hidden", children: [_jsx(TerminalLogo, { variant: "2", cols: logoCols, protocol: protocol, centerInViewport: { termCols, startRow } }), _jsxs(Box, { flexDirection: "column", alignItems: "center", marginTop: 1, children: [_jsx(Text, { color: THEME.inkSecondary, children: "Architectural Coding Agent" }), _jsx(Text, { color: workspace.ssh ? THEME.accent : THEME.inkMuted, children: workspaceMeta })] }), !hideHints ? (_jsxs(Box, { flexDirection: "column", marginTop: 1, gap: 0, children: [_jsxs(Box, { gap: 4, children: [_jsxs(Box, { width: 36, gap: 1, children: [_jsx(Text, { color: THEME.accent, children: "/configure" }), _jsx(Text, { color: THEME.inkSecondary, children: "setup providers & models" })] }), _jsxs(Box, { width: 28, gap: 1, children: [_jsx(Text, { color: THEME.accent, children: "/model" }), _jsx(Text, { color: THEME.inkSecondary, children: "switch active model" })] })] }), _jsxs(Box, { gap: 4, children: [_jsxs(Box, { width: 36, gap: 1, children: [_jsx(Text, { color: THEME.accent, children: "/effort" }), _jsx(Text, { color: THEME.inkSecondary, children: "reasoning effort slider" })] }), _jsxs(Box, { width: 28, gap: 1, children: [_jsx(Text, { color: THEME.accent, children: "/workspace" }), _jsx(Text, { color: THEME.inkSecondary, children: "switch dir / SSH" })] })] }), _jsxs(Box, { gap: 4, children: [_jsxs(Box, { width: 36, gap: 1, children: [_jsx(Text, { color: THEME.accent, children: "/customize" }), _jsx(Text, { color: THEME.inkSecondary, children: "plugins, MCP & skills" })] }), _jsxs(Box, { width: 28, gap: 1, children: [_jsx(Text, { color: THEME.accent, children: "/help" }), _jsx(Text, { color: THEME.inkSecondary, children: "commands & keys" })] })] })] })) : null] }), effortOpen ? (_jsx(EffortBar, { supportedEfforts: supportedEfforts, currentEffort: effort, width: termCols, providerKind: activeProviderKind, modelLabel: activeModelLabel, onApply: onApplyEffort, onCancel: onCancelEffort })) : null, _jsx(Composer, { mode: mode, width: termCols, termRows: termRows, isActive: !effortOpen, workspaceCwd: workspace.cwd, slashCommands: slashCommands, workspaceFiles: workspaceFiles, clearDraftNonce: clearDraftNonce, onSubmit: onSubmit, onCycleMode: onCycleMode, onClearSession: onClearSession, onPaletteOpenChange: setPaletteOpen, onHasDraftChange: onHasDraftChange }), _jsx(StatusBar, { mode: mode, effort: effort, permissionTier: permissionTier, contextPercent: 0, costUsd: costUsd, hasUnknownCost: hasUnknownCost, sandboxMode: sandboxMode, isSsh: Boolean(workspace.ssh), width: termCols, ctrlCExitHint: ctrlCExitHint })] }));
};
