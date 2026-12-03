import fs from 'node:fs';
import path from 'node:path';
import React, { useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { OrthogonalisConfig, RecentWorkspaceEntry } from '../../core/config.js';
import {
  type DirectoryListing,
  listChildDirectories,
  type SshAuthMethod,
  type SshWorkspaceTarget,
  type WorkspaceInfo,
} from '../../core/workspace.js';
import { type SshProbeResult, SshWorkspaceClient } from '../../core/sshTransport.js';
import { type GitWorktreeEntry, listWorktrees } from '../../core/worktree.js';
import { HeaderBar } from '../components/HeaderBar.js';
import { Spinner } from '../components/Spinner.js';
import { applyTextKey, EMPTY_TEXT_STATE, type TextEditState } from '../components/textEdit.js';
import { THEME } from '../theme.js';

export interface WorkspaceScreenProps {
  workspace: WorkspaceInfo;
  config: OrthogonalisConfig;
  termCols: number;
  termRows: number;
  onSelectLocal: (dirPath: string) => void;
  onConnectSsh: (target: SshWorkspaceTarget, probe?: SshProbeResult) => void;
  onCancel: () => void;
}

type WorkspaceStep = 'menu' | 'local-dir' | 'worktrees' | 'ssh-form' | 'ssh-connecting';

export interface LocalDirEntry {
  kind: 'current' | 'parent' | 'child';
  label: string;
  fullPath: string;
}

export type LocalDirAction =
  | { action: 'select'; targetPath: string }
  | { action: 'browse'; targetPath: string }
  | { action: 'confirm-create'; targetPath: string }
  | { action: 'error'; message: string };

/** Determine what pressing Enter in the local directory browser should do. */
export function resolveLocalDirAction(
  entry: LocalDirEntry | undefined,
  listing: DirectoryListing,
): LocalDirAction {
  if (!entry) {
    if (listing.exists) {
      return { action: 'select', targetPath: listing.resolvedDir };
    }
    if (listing.resolvedDir) {
      return {
        action: 'confirm-create',
        targetPath: listing.resolvedDir,
      };
    }
    return {
      action: 'error',
      message: `Directory does not exist: ${listing.resolvedDir}`,
    };
  }

  if (entry.kind === 'parent') {
    return { action: 'browse', targetPath: entry.fullPath };
  }

  return { action: 'select', targetPath: entry.fullPath };
}

const AUTH_METHODS: readonly { id: SshAuthMethod; label: string }[] = [
  { id: 'agent', label: 'SSH Agent' },
  { id: 'key', label: 'Identity File' },
  { id: 'password', label: 'Password' },
] as const;

function renderEditableField(
  edit: TextEditState,
  maxWidth: number,
  focused: boolean,
  placeholder = '',
): React.ReactNode {
  if (!focused) {
    if (!edit.value) {
      return <Text color={THEME.inkMuted}>{placeholder}</Text>;
    }
    const clipped =
      edit.value.length > maxWidth ? '…' + edit.value.slice(-(maxWidth - 1)) : edit.value;
    return <Text color={THEME.inkSecondary}>{clipped}</Text>;
  }

  if (edit.value.length === 0) {
    return (
      <Box>
        <Text inverse color={THEME.accent}>
          {' '}
        </Text>
        <Text color={THEME.inkMuted}>{placeholder.slice(0, Math.max(8, maxWidth - 1))}</Text>
      </Box>
    );
  }

  const visibleStart = edit.value.length > maxWidth ? edit.value.length - maxWidth : 0;
  const visible = edit.value.slice(visibleStart);
  const relCursor = Math.max(0, Math.min(visible.length, edit.cursor - visibleStart));
  const before = visible.slice(0, relCursor);
  const at = visible[relCursor] ?? ' ';
  const after = visible.slice(relCursor + 1);

  return (
    <Box>
      <Text color={THEME.inkPrimary}>{before}</Text>
      <Text inverse color={THEME.accent}>
        {at}
      </Text>
      <Text color={THEME.inkPrimary}>{after}</Text>
    </Box>
  );
}

function parseSshTargetInput(
  rawTarget: string,
  rawPort: string,
  rawRemotePath: string,
  authMethod: SshAuthMethod,
  rawIdentity: string,
): { target: SshWorkspaceTarget | null; error?: string } {
  const cleaned = rawTarget.trim().replace(/^ssh:\/\//i, '');
  if (!cleaned) {
    return { target: null, error: 'Enter an SSH target (e.g. user@host).' };
  }

  let user = 'root';
  let host = cleaned;
  const atIdx = cleaned.indexOf('@');
  if (atIdx >= 0) {
    user = cleaned.slice(0, atIdx).trim() || 'user';
    host = cleaned.slice(atIdx + 1).trim();
  }
  if (!host) {
    return { target: null, error: 'Host name cannot be empty.' };
  }

  const portNum = Number.parseInt(rawPort.trim() || '22', 10);
  if (!Number.isFinite(portNum) || portNum < 1 || portNum > 65535) {
    return { target: null, error: 'Port must be between 1 and 65535.' };
  }

  const remotePath = rawRemotePath.trim() || '~';
  const identityFile =
    authMethod === 'key' ? rawIdentity.trim() || '~/.ssh/id_ed25519' : undefined;

  return {
    target: {
      user,
      host,
      port: portNum,
      remotePath,
      authMethod,
      identityFile,
    },
  };
}

export const WorkspaceScreen: React.FC<WorkspaceScreenProps> = ({
  workspace,
  config,
  termCols,
  termRows,
  onSelectLocal,
  onConnectSsh,
  onCancel,
}) => {
  const [step, setStep] = useState<WorkspaceStep>('menu');
  const [menuCursor, setMenuCursor] = useState(0);

  // Local directory step state
  const [pathEdit, setPathEdit] = useState<TextEditState>(() => ({
    value: workspace.cwd,
    cursor: workspace.cwd.length,
  }));
  const [dirCursor, setDirCursor] = useState(0);
  const [localError, setLocalError] = useState<string | null>(null);
  const [pendingCreateDir, setPendingCreateDir] = useState<string | null>(null);

  // SSH form step state
  const initialSsh = workspace.ssh;
  const [sshFieldIdx, setSshFieldIdx] = useState(0);
  const [targetEdit, setTargetEdit] = useState<TextEditState>(() => {
    const init = initialSsh ? `${initialSsh.user}@${initialSsh.host}` : '';
    return { value: init, cursor: init.length };
  });
  const [portEdit, setPortEdit] = useState<TextEditState>(() => {
    const init = String(initialSsh?.port ?? 22);
    return { value: init, cursor: init.length };
  });
  const [remotePathEdit, setRemotePathEdit] = useState<TextEditState>(() => {
    const init = initialSsh?.remotePath ?? '~';
    return { value: init, cursor: init.length };
  });
  const [authMethod, setAuthMethod] = useState<SshAuthMethod>(
    initialSsh?.authMethod ?? 'agent',
  );
  const [identityEdit, setIdentityEdit] = useState<TextEditState>(() => {
    const init = initialSsh?.identityFile ?? '~/.ssh/id_ed25519';
    return { value: init, cursor: init.length };
  });
  const [sshError, setSshError] = useState<string | null>(null);
  const [pendingSshTarget, setPendingSshTarget] = useState<SshWorkspaceTarget | null>(null);
  const [sshStageIdx, setSshStageIdx] = useState(0);
  const [worktrees, setWorktrees] = useState<GitWorktreeEntry[]>([]);
  const [wtCursor, setWtCursor] = useState(0);
  const [wtError, setWtError] = useState<string | null>(null);

  type MenuEntry =
    | { kind: 'action-local' }
    | { kind: 'action-ssh' }
    | { kind: 'action-worktrees' }
    | { kind: 'recent'; entry: RecentWorkspaceEntry };

  const menuEntries = useMemo<MenuEntry[]>(() => {
    const base: MenuEntry[] = [{ kind: 'action-local' }, { kind: 'action-ssh' }];
    if (workspace.isGitRepo && !workspace.ssh) {
      base.push({ kind: 'action-worktrees' });
    }
    for (const r of config.recentWorkspaces) {
      base.push({ kind: 'recent', entry: r });
    }
    return base;
  }, [config.recentWorkspaces, workspace.isGitRepo, workspace.ssh]);

  const listing = useMemo(
    () => listChildDirectories(pathEdit.value),
    [pathEdit.value],
  );

  const dirEntries = useMemo<LocalDirEntry[]>(() => {
    const items: LocalDirEntry[] = [];
    if (listing.exists) {
      items.push({
        kind: 'current',
        label: `. (Select ${listing.resolvedDir})`,
        fullPath: listing.resolvedDir,
      });
    }
    if (listing.parent) {
      items.push({
        kind: 'parent',
        label: '.. (Parent directory)',
        fullPath: listing.parent,
      });
    }
    for (const child of listing.children) {
      items.push({
        kind: 'child',
        label: child,
        fullPath: path.join(listing.browseDir, child),
      });
    }
    return items;
  }, [listing]);

  useEffect(() => {
    if (dirCursor >= dirEntries.length) {
      setDirCursor(Math.max(0, dirEntries.length - 1));
    }
  }, [dirCursor, dirEntries.length]);

  const sshFieldCount = authMethod === 'key' ? 5 : 4;

  useEffect(() => {
    if (sshFieldIdx >= sshFieldCount) {
      setSshFieldIdx(sshFieldCount - 1);
    }
  }, [sshFieldCount, sshFieldIdx]);

  useEffect(() => {
    if (step !== 'ssh-connecting' || !pendingSshTarget) return;
    let cancelled = false;
    setSshStageIdx(0);
    const t1 = setTimeout(() => {
      if (!cancelled) setSshStageIdx(1);
    }, 180);

    const client = new SshWorkspaceClient(pendingSshTarget);
    void client.probe().then((res) => {
      if (cancelled) return;
      if (!res.ok) {
        setSshError(res.error);
        setStep('ssh-form');
        return;
      }
      setSshStageIdx(2);
      onConnectSsh(pendingSshTarget, res);
    });

    return () => {
      cancelled = true;
      clearTimeout(t1);
    };
  }, [step, pendingSshTarget, onConnectSsh]);

  useInput(
    (input, key) => {
      if (step === 'menu') {
        if (key.escape) {
          onCancel();
          return;
        }
        if (key.upArrow) {
          setMenuCursor((c) => Math.max(0, c - 1));
          return;
        }
        if (key.downArrow) {
          setMenuCursor((c) => Math.min(menuEntries.length - 1, c + 1));
          return;
        }
        if (key.return) {
          const item = menuEntries[menuCursor];
          if (!item) return;
          if (item.kind === 'action-local') {
            setLocalError(null);
            setPendingCreateDir(null);
            setDirCursor(0);
            setStep('local-dir');
            return;
          }
          if (item.kind === 'action-ssh') {
            setSshError(null);
            setSshFieldIdx(0);
            setStep('ssh-form');
            return;
          }
          if (item.kind === 'action-worktrees') {
            setWtError(null);
            setWtCursor(0);
            setStep('worktrees');
            void listWorktrees(workspace.cwd).then((res) => {
              if (!res.ok) {
                setWtError(res.error);
                setWorktrees([]);
              } else {
                setWorktrees(res.worktrees);
              }
            });
            return;
          }
          if (item.entry.kind === 'local') {
            onSelectLocal(item.entry.path);
          } else {
            setPendingSshTarget(item.entry.target);
            setStep('ssh-connecting');
          }
        }
        return;
      }

      if (step === 'worktrees') {
        if (key.escape) {
          setStep('menu');
          return;
        }
        if (key.upArrow && worktrees.length > 0) {
          setWtCursor((c) => Math.max(0, c - 1));
          return;
        }
        if (key.downArrow && worktrees.length > 0) {
          setWtCursor((c) => Math.min(worktrees.length - 1, c + 1));
          return;
        }
        if (key.return && worktrees[wtCursor]) {
          onSelectLocal(worktrees[wtCursor].path);
          return;
        }
        return;
      }

      if (step === 'local-dir') {
        if (pendingCreateDir) {
          if (input.toLowerCase() === 'y') {
            try {
              fs.mkdirSync(pendingCreateDir, { recursive: true });
              const created = pendingCreateDir;
              setPendingCreateDir(null);
              setLocalError(null);
              onSelectLocal(created);
            } catch (err) {
              setPendingCreateDir(null);
              setLocalError(
                `Failed to create directory: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
            return;
          }
          if (input.toLowerCase() === 'n' || key.escape) {
            setPendingCreateDir(null);
            setLocalError(null);
            return;
          }
          return;
        }
        if (key.escape) {
          setLocalError(null);
          setPendingCreateDir(null);
          setStep('menu');
          return;
        }
        if (key.upArrow) {
          setDirCursor((c) => Math.max(0, c - 1));
          return;
        }
        if (key.downArrow) {
          setDirCursor((c) => Math.min(dirEntries.length - 1, c + 1));
          return;
        }
        if (key.tab) {
          const entry = dirEntries[dirCursor];
          if (entry && entry.kind !== 'current') {
            setPathEdit({ value: entry.fullPath, cursor: entry.fullPath.length });
            setDirCursor(0);
            setLocalError(null);
            setPendingCreateDir(null);
          }
          return;
        }
        if (key.return) {
          const entry = dirEntries[dirCursor];
          const decision = resolveLocalDirAction(entry, listing);
          if (decision.action === 'confirm-create') {
            setLocalError(null);
            setPendingCreateDir(decision.targetPath);
            return;
          }
          if (decision.action === 'error') {
            setLocalError(decision.message);
            return;
          }
          if (decision.action === 'browse') {
            setPathEdit({
              value: decision.targetPath,
              cursor: decision.targetPath.length,
            });
            setDirCursor(0);
            setLocalError(null);
            return;
          }
          onSelectLocal(decision.targetPath);
          return;
        }

        const next = applyTextKey(pathEdit, input, key);
        if (next !== null) {
          setLocalError(null);
          setPendingCreateDir(null);
          setPathEdit(next);
          setDirCursor(0);
        }
        return;
      }

      if (step === 'ssh-form') {
        if (key.escape) {
          setSshError(null);
          setStep('menu');
          return;
        }
        if (key.upArrow) {
          setSshFieldIdx((i) => Math.max(0, i - 1));
          return;
        }
        if (key.downArrow || key.tab) {
          setSshFieldIdx((i) => (i + 1) % sshFieldCount);
          return;
        }

        if (sshFieldIdx === 3) {
          if (key.leftArrow || key.rightArrow || input === ' ') {
            const cur = AUTH_METHODS.findIndex((m) => m.id === authMethod);
            const delta = key.leftArrow ? -1 : 1;
            const next =
              AUTH_METHODS[(cur + delta + AUTH_METHODS.length) % AUTH_METHODS.length];
            setAuthMethod(next.id);
            return;
          }
        }

        if (key.return) {
          const parsed = parseSshTargetInput(
            targetEdit.value,
            portEdit.value,
            remotePathEdit.value,
            authMethod,
            identityEdit.value,
          );
          if (!parsed.target) {
            setSshError(parsed.error ?? 'Invalid SSH target.');
            return;
          }
          setSshError(null);
          setPendingSshTarget(parsed.target);
          setStep('ssh-connecting');
          return;
        }

        if (sshFieldIdx === 0) {
          const next = applyTextKey(targetEdit, input, key);
          if (next !== null) {
            setSshError(null);
            setTargetEdit(next);
          }
        } else if (sshFieldIdx === 1) {
          const next = applyTextKey(portEdit, input, key);
          if (next !== null) {
            setSshError(null);
            setPortEdit({
              value: next.value.replace(/[^0-9]/g, ''),
              cursor: Math.min(next.cursor, next.value.replace(/[^0-9]/g, '').length),
            });
          }
        } else if (sshFieldIdx === 2) {
          const next = applyTextKey(remotePathEdit, input, key);
          if (next !== null) {
            setSshError(null);
            setRemotePathEdit(next);
          }
        } else if (sshFieldIdx === 4) {
          const next = applyTextKey(identityEdit, input, key);
          if (next !== null) {
            setSshError(null);
            setIdentityEdit(next);
          }
        }
        return;
      }

      if (step === 'ssh-connecting' && key.escape) {
        setStep('ssh-form');
      }
    },
    { isActive: true },
  );

  const safeCols = Math.max(44, termCols);
  const rule = '─'.repeat(safeCols);
  const inputMaxW = Math.max(18, safeCols - 24);

  const breadcrumb =
    step === 'menu'
      ? 'workspace · select'
      : step === 'local-dir'
        ? 'workspace · local directory'
        : step === 'worktrees'
          ? 'workspace · git worktrees'
          : step === 'ssh-form'
            ? 'workspace · ssh session'
            : 'workspace · ssh connecting';

  const dirWindow = Math.max(4, termRows - 15);
  const halfDir = Math.floor(dirWindow / 2);
  const dirStart = Math.max(
    0,
    Math.min(Math.max(0, dirEntries.length - dirWindow), dirCursor - halfDir),
  );
  const visibleDirs = dirEntries.slice(dirStart, dirStart + dirWindow);

  const sshStages = [
    `Resolving ${pendingSshTarget?.host ?? 'host'}...`,
    `Probing SSH connection & git repo at ${pendingSshTarget?.remotePath ?? '~'}...`,
    `Attaching remote workspace ${pendingSshTarget?.remotePath ?? '~'}...`,
  ];

  return (
    <Box flexDirection="column" width={safeCols} height={Math.max(10, termRows - 1)}>
      <HeaderBar rightLabel={breadcrumb} width={safeCols} />

      <Box flexGrow={1} flexDirection="column" paddingX={2} paddingY={1} gap={1}>
        {step === 'menu' && (
          <Box flexDirection="column" gap={1}>
            <Box flexDirection="column">
              <Text color={THEME.inkPrimary} bold>
                Workspace & Session Target
              </Text>
              <Box gap={1}>
                <Text color={THEME.inkMuted}>Current:</Text>
                <Text color={workspace.ssh ? THEME.accent : THEME.ok}>
                  {workspace.ssh ? '⇄ SSH' : '◈ Local'}
                </Text>
                <Text color={THEME.inkSecondary}>{workspace.displayPath}</Text>
                {workspace.gitBranch && !workspace.ssh ? (
                  <Text color={THEME.inkMuted}>{`(${workspace.gitBranch})`}</Text>
                ) : null}
              </Box>
            </Box>

            <Box flexDirection="column">
              {menuEntries.map((item, idx) => {
                const focused = idx === menuCursor;
                const isFirstRecent =
                  idx === 2 && config.recentWorkspaces.length > 0;

                if (item.kind === 'action-local') {
                  return (
                    <Box key="action-local" gap={1}>
                      <Text color={focused ? THEME.accent : THEME.inkMuted}>
                        {focused ? '›' : ' '}
                      </Text>
                      <Text color={THEME.accent}>◈</Text>
                      <Text color={focused ? THEME.accentBright : THEME.inkPrimary} bold={focused}>
                        Move to another directory
                      </Text>
                      <Text color={THEME.inkMuted}>— Browse or enter a local folder</Text>
                    </Box>
                  );
                }

                if (item.kind === 'action-ssh') {
                  return (
                    <Box key="action-ssh" gap={1}>
                      <Text color={focused ? THEME.accent : THEME.inkMuted}>
                        {focused ? '›' : ' '}
                      </Text>
                      <Text color="#38BDF8">⇄</Text>
                      <Text color={focused ? THEME.accentBright : THEME.inkPrimary} bold={focused}>
                        Connect to an SSH session
                      </Text>
                      <Text color={THEME.inkMuted}>— Remote host, port, path & auth</Text>
                    </Box>
                  );
                }

                if (item.kind === 'action-worktrees') {
                  return (
                    <Box key="action-worktrees" gap={1}>
                      <Text color={focused ? THEME.accent : THEME.inkMuted}>
                        {focused ? '›' : ' '}
                      </Text>
                      <Text color={THEME.ok}>⌥</Text>
                      <Text color={focused ? THEME.accentBright : THEME.inkPrimary} bold={focused}>
                        Switch git worktree
                      </Text>
                      <Text color={THEME.inkMuted}>— Open an isolated repository worktree</Text>
                    </Box>
                  );
                }

                const recentStartIdx = workspace.isGitRepo && !workspace.ssh ? 3 : 2;
                const isFirstRecentRow = idx === recentStartIdx && config.recentWorkspaces.length > 0;

                const label =
                  item.entry.kind === 'local' ? item.entry.path : item.entry.label;
                const tag = item.entry.kind === 'local' ? 'local' : 'ssh';
                return (
                  <Box key={`recent-${idx}`} flexDirection="column">
                    {isFirstRecentRow ? (
                      <Box marginTop={1}>
                        <Text color={THEME.inkMuted}>  Recent Workspaces</Text>
                      </Box>
                    ) : null}
                    <Box justifyContent="space-between" width={safeCols - 4}>
                      <Box gap={1}>
                        <Text color={focused ? THEME.accent : THEME.inkMuted}>
                          {focused ? '›' : ' '}
                        </Text>
                        <Text color={item.entry.kind === 'ssh' ? '#38BDF8' : THEME.inkSecondary}>
                          {item.entry.kind === 'ssh' ? '⇄' : '◇'}
                        </Text>
                        <Text color={focused ? THEME.accentBright : THEME.inkPrimary} bold={focused}>
                          {label}
                        </Text>
                      </Box>
                      <Text color={THEME.inkMuted}>{tag}</Text>
                    </Box>
                  </Box>
                );
              })}
            </Box>
          </Box>
        )}

        {step === 'worktrees' && (
          <Box flexDirection="column" gap={1}>
            <Text color={THEME.inkPrimary} bold>
              Git Worktrees
            </Text>
            {wtError ? (
              <Text color={THEME.err}>{wtError}</Text>
            ) : worktrees.length === 0 ? (
              <Text color={THEME.inkMuted}>Loading worktrees...</Text>
            ) : (
              worktrees.map((wt, idx) => {
                const focused = idx === wtCursor;
                return (
                  <Box key={wt.path} gap={1}>
                    <Text color={focused ? THEME.accent : THEME.inkMuted}>
                      {focused ? '›' : ' '}
                    </Text>
                    <Text color={THEME.ok}>{wt.branch ?? 'detached'}</Text>
                    <Text color={focused ? THEME.accentBright : THEME.inkPrimary} bold={focused}>
                      {wt.path}
                    </Text>
                  </Box>
                );
              })
            )}
          </Box>
        )}

        {step === 'local-dir' && (
          <Box flexDirection="column" gap={1}>
            <Box justifyContent="space-between" width={safeCols - 4}>
              <Text color={THEME.inkPrimary} bold>
                Move to Local Directory
              </Text>
              <Text color={listing.exists ? THEME.ok : THEME.err}>
                {listing.exists ? '✓ valid directory' : '✗ not found'}
              </Text>
            </Box>

            <Box>
              <Text color={THEME.accent}>▎ Path › </Text>
              {renderEditableField(pathEdit, inputMaxW, true, 'enter directory path')}
            </Box>

            {pendingCreateDir ? (
              <Box>
                <Text color={THEME.warn} bold>
                  {`Directory does not exist: ${pendingCreateDir}. Create one? (y/n): `}
                </Text>
                <Text inverse color={THEME.accent}>
                  {' '}
                </Text>
              </Box>
            ) : localError ? (
              <Text color={THEME.err}>{localError}</Text>
            ) : null}

            <Box flexDirection="column">
              <Text color={THEME.inkMuted}>
                Directories (↑/↓ highlight · Tab step into · Enter select folder)
              </Text>
              {dirStart > 0 ? (
                <Text color={THEME.inkMuted}>  ▲ {dirStart} more above</Text>
              ) : null}
              {visibleDirs.length === 0 ? (
                <Text color={THEME.inkMuted}>  (no subdirectories)</Text>
              ) : (
                visibleDirs.map((entry, idx) => {
                  const absIdx = dirStart + idx;
                  const focused = absIdx === dirCursor;
                  const glyph =
                    entry.kind === 'current'
                      ? '◈'
                      : entry.kind === 'parent'
                        ? '↰'
                        : '▸';
                  const glyphColor =
                    entry.kind === 'current'
                      ? THEME.ok
                      : entry.kind === 'parent'
                        ? THEME.inkSecondary
                        : THEME.accent;
                  return (
                    <Box key={`${entry.kind}:${entry.fullPath}`} gap={1}>
                      <Text color={focused ? THEME.accent : THEME.inkMuted}>
                        {focused ? '›' : ' '}
                      </Text>
                      <Text color={glyphColor}>{glyph}</Text>
                      <Text color={focused ? THEME.accentBright : THEME.inkPrimary} bold={focused}>
                        {entry.label}
                      </Text>
                    </Box>
                  );
                })
              )}
              {dirStart + visibleDirs.length < dirEntries.length ? (
                <Text color={THEME.inkMuted}>
                  {`  ▼ ${dirEntries.length - (dirStart + visibleDirs.length)} more below`}
                </Text>
              ) : null}
            </Box>
          </Box>
        )}

        {step === 'ssh-form' && (
          <Box flexDirection="column" gap={1}>
            <Box flexDirection="column">
              <Text color={THEME.inkPrimary} bold>
                Connect to SSH Session
              </Text>
              <Text color={THEME.inkSecondary}>
                Frontend connection builder — configures a remote SSH workspace target.
              </Text>
            </Box>

            <Box flexDirection="column">
              <Box>
                <Text color={sshFieldIdx === 0 ? THEME.accent : THEME.inkMuted}>
                  {sshFieldIdx === 0 ? '▎ ' : '  '}
                </Text>
                <Box width={16}>
                  <Text color={sshFieldIdx === 0 ? THEME.accent : THEME.inkSecondary}>
                    Target
                  </Text>
                </Box>
                {renderEditableField(
                  targetEdit,
                  inputMaxW,
                  sshFieldIdx === 0,
                  'ubuntu@dev-server.internal',
                )}
              </Box>

              <Box>
                <Text color={sshFieldIdx === 1 ? THEME.accent : THEME.inkMuted}>
                  {sshFieldIdx === 1 ? '▎ ' : '  '}
                </Text>
                <Box width={16}>
                  <Text color={sshFieldIdx === 1 ? THEME.accent : THEME.inkSecondary}>
                    Port
                  </Text>
                </Box>
                {renderEditableField(portEdit, 12, sshFieldIdx === 1, '22')}
              </Box>

              <Box>
                <Text color={sshFieldIdx === 2 ? THEME.accent : THEME.inkMuted}>
                  {sshFieldIdx === 2 ? '▎ ' : '  '}
                </Text>
                <Box width={16}>
                  <Text color={sshFieldIdx === 2 ? THEME.accent : THEME.inkSecondary}>
                    Remote Path
                  </Text>
                </Box>
                {renderEditableField(
                  remotePathEdit,
                  inputMaxW,
                  sshFieldIdx === 2,
                  '/home/ubuntu/project',
                )}
              </Box>

              <Box>
                <Text color={sshFieldIdx === 3 ? THEME.accent : THEME.inkMuted}>
                  {sshFieldIdx === 3 ? '▎ ' : '  '}
                </Text>
                <Box width={16}>
                  <Text color={sshFieldIdx === 3 ? THEME.accent : THEME.inkSecondary}>
                    Auth Method
                  </Text>
                </Box>
                <Box gap={2}>
                  {AUTH_METHODS.map((m) => {
                    const active = m.id === authMethod;
                    return (
                      <Text
                        key={m.id}
                        color={active ? THEME.accentBright : THEME.inkMuted}
                        bold={active}
                      >
                        {active ? `[● ${m.label}]` : `[  ${m.label}]`}
                      </Text>
                    );
                  })}
                </Box>
              </Box>

              {authMethod === 'key' ? (
                <Box>
                  <Text color={sshFieldIdx === 4 ? THEME.accent : THEME.inkMuted}>
                    {sshFieldIdx === 4 ? '▎ ' : '  '}
                  </Text>
                  <Box width={16}>
                    <Text color={sshFieldIdx === 4 ? THEME.accent : THEME.inkSecondary}>
                      Identity File
                    </Text>
                  </Box>
                  {renderEditableField(
                    identityEdit,
                    inputMaxW,
                    sshFieldIdx === 4,
                    '~/.ssh/id_ed25519',
                  )}
                </Box>
              ) : null}
            </Box>

            {sshError ? <Text color={THEME.err}>{sshError}</Text> : null}
          </Box>
        )}

        {step === 'ssh-connecting' && (
          <Box flexDirection="column" gap={1}>
            <Box gap={1}>
              <Spinner />
              <Text color={THEME.inkPrimary} bold>
                {sshStages[sshStageIdx] ?? sshStages[0]}
              </Text>
            </Box>
            <Text color={THEME.inkSecondary}>
              {pendingSshTarget
                ? `ssh://${pendingSshTarget.user}@${pendingSshTarget.host}:${pendingSshTarget.port}${pendingSshTarget.remotePath}`
                : ''}
            </Text>
            <Text color={THEME.inkMuted}>
              Probing remote SSH connectivity and workspace metadata…
            </Text>
          </Box>
        )}
      </Box>

      <Text color={THEME.inkSubtle}>{rule}</Text>
      <Box justifyContent="space-between" width={safeCols} paddingX={1}>
        <Text color={THEME.inkMuted}>
          {step === 'menu'
            ? '↑/↓: choose · Enter: open · Esc: cancel'
            : step === 'worktrees'
              ? '↑/↓: select worktree · Enter: switch · Esc: back'
              : step === 'local-dir'
                ? 'Type path · ↑/↓: highlight · Tab: step into · Enter: select · Esc: back'
                : step === 'ssh-form'
                  ? '↑/↓ or Tab: field · ←/→: auth · Enter: connect · Esc: back'
                  : 'Esc: cancel'}
        </Text>
        <Text color={THEME.inkSecondary}>/workspace</Text>
      </Box>
    </Box>
  );
};
