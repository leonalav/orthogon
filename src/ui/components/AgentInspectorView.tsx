import React, { useMemo } from 'react';
import { Box, type Key, Text, useInput } from 'ink';
import type {
  AgentNodeState,
  HierarchyTreeViewState,
  TreeNodeRole,
} from '../../core/orchestrator/events.js';
import type { RunMode } from '../../core/orchestrator/schema.js';
import { getMouseWheelDirection, useTerminalMouse } from '../terminalInput.js';
import { THEME } from '../theme.js';
import { getStatusColor, getStatusGlyph } from './hierarchyTreeLayout.js';

export interface AgentInspectorState {
  layout: 'single' | 'double';
  leftRole: TreeNodeRole;
  rightRole: TreeNodeRole;
  focusedPane: 'left' | 'right';
  /** In Double View, pressing Enter toggles switching which agent the focused pane displays. */
  switchingPane: boolean;
  /** Whether Coder/Executor expanded tool outputs (toggled with Ctrl+O) are shown. */
  showCoderOutputs: boolean;
  scrollLeft: number;
  scrollRight: number;
}

export function isOutputExpandableRole(role: TreeNodeRole): boolean {
  return role === 'coder' || role === 'executor';
}

export function getModeRoleOrder(mode: RunMode): TreeNodeRole[] {
  return mode === 'orchestrator'
    ? ['orchestrator', 'researcher', 'explorer', 'coder', 'plan_reviewer', 'verifier']
    : ['planner', 'explorer', 'executor', 'verifier'];
}

export function createAgentInspectorState(
  mode: RunMode,
  initialRole: TreeNodeRole,
): AgentInspectorState {
  const order = getModeRoleOrder(mode);
  const startRole = order.includes(initialRole) ? initialRole : order[0];
  const nextIdx = (order.indexOf(startRole) + 1) % order.length;
  return {
    layout: 'single',
    leftRole: startRole,
    rightRole: order[nextIdx],
    focusedPane: 'left',
    switchingPane: false,
    showCoderOutputs: false,
    scrollLeft: 0,
    scrollRight: 0,
  };
}

function cycleRole(order: TreeNodeRole[], current: TreeNodeRole, delta: -1 | 1): TreeNodeRole {
  const idx = order.indexOf(current);
  const base = idx >= 0 ? idx : 0;
  return order[(base + delta + order.length) % order.length];
}

export type InspectorReducerResult =
  | { action: 'update'; state: AgentInspectorState }
  | { action: 'close' };

/**
 * Pure keyboard state reducer for `AgentInspectorView`:
 * - Single View: Left/Right switches agent; `d` enters Double View; Up/Down scrolls; Esc/q closes.
 * - Double View:
 *   - Default (`switchingPane === false`): Left/Right selects left or right pane; Enter selects that pane
 *     to switch its agent (`switchingPane = true`); `d` returns to Single View on focused pane; Up/Down scrolls; Esc/q closes.
 *   - Switching (`switchingPane === true`): Left/Right switches the focused pane's agent; Enter confirms; Esc cancels switch.
 */
export function reduceAgentInspectorKey(
  state: AgentInspectorState,
  mode: RunMode,
  input: string,
  key: Partial<Key>,
): InspectorReducerResult | null {
  const order = getModeRoleOrder(mode);
  const lower = input.toLowerCase();

  if (state.layout === 'single') {
    if (key.ctrl && lower === 'o') {
      if (!isOutputExpandableRole(state.leftRole)) {
        return null;
      }
      return {
        action: 'update',
        state: {
          ...state,
          showCoderOutputs: !state.showCoderOutputs,
          scrollLeft: 0,
        },
      };
    }
    if (key.escape || lower === 'q') {
      return { action: 'close' };
    }
    if (key.leftArrow) {
      return {
        action: 'update',
        state: {
          ...state,
          leftRole: cycleRole(order, state.leftRole, -1),
          scrollLeft: 0,
        },
      };
    }
    if (key.rightArrow) {
      return {
        action: 'update',
        state: {
          ...state,
          leftRole: cycleRole(order, state.leftRole, 1),
          scrollLeft: 0,
        },
      };
    }
    if (lower === 'd') {
      const rightRole =
        state.rightRole === state.leftRole
          ? cycleRole(order, state.leftRole, 1)
          : state.rightRole;
      return {
        action: 'update',
        state: {
          ...state,
          layout: 'double',
          rightRole,
          focusedPane: 'right',
          switchingPane: false,
        },
      };
    }
    if (key.upArrow || key.pageUp) {
      const step = key.pageUp ? 6 : 1;
      return {
        action: 'update',
        state: { ...state, scrollLeft: Math.min(200, state.scrollLeft + step) },
      };
    }
    if (key.downArrow || key.pageDown) {
      const step = key.pageDown ? 6 : 1;
      return {
        action: 'update',
        state: { ...state, scrollLeft: Math.max(0, state.scrollLeft - step) },
      };
    }
    return null;
  }

  // Double View
  if (state.switchingPane) {
    if (key.escape) {
      return {
        action: 'update',
        state: { ...state, switchingPane: false },
      };
    }
    if (key.return) {
      return {
        action: 'update',
        state: { ...state, switchingPane: false },
      };
    }
    if (key.leftArrow || key.rightArrow) {
      const delta: -1 | 1 = key.leftArrow ? -1 : 1;
      if (state.focusedPane === 'left') {
        return {
          action: 'update',
          state: {
            ...state,
            leftRole: cycleRole(order, state.leftRole, delta),
            scrollLeft: 0,
          },
        };
      }
      return {
        action: 'update',
        state: {
          ...state,
          rightRole: cycleRole(order, state.rightRole, delta),
          scrollRight: 0,
        },
      };
    }
    return null;
  }

  // Double View (pane-selection mode)
  if (key.ctrl && lower === 'o') {
    const focusedRole = state.focusedPane === 'left' ? state.leftRole : state.rightRole;
    if (!isOutputExpandableRole(focusedRole)) {
      return null;
    }
    return {
      action: 'update',
      state: {
        ...state,
        showCoderOutputs: !state.showCoderOutputs,
        ...(state.focusedPane === 'left' ? { scrollLeft: 0 } : { scrollRight: 0 }),
      },
    };
  }
  if (key.escape || lower === 'q') {
    return { action: 'close' };
  }
  if (key.leftArrow) {
    return {
      action: 'update',
      state: { ...state, focusedPane: 'left' },
    };
  }
  if (key.rightArrow) {
    return {
      action: 'update',
      state: { ...state, focusedPane: 'right' },
    };
  }
  if (key.return) {
    return {
      action: 'update',
      state: { ...state, switchingPane: true },
    };
  }
  if (lower === 'd') {
    const chosenRole = state.focusedPane === 'left' ? state.leftRole : state.rightRole;
    return {
      action: 'update',
      state: {
        ...state,
        layout: 'single',
        leftRole: chosenRole,
        focusedPane: 'left',
        switchingPane: false,
        scrollLeft: state.focusedPane === 'left' ? state.scrollLeft : state.scrollRight,
      },
    };
  }
  if (key.upArrow || key.pageUp) {
    const step = key.pageUp ? 6 : 1;
    if (state.focusedPane === 'left') {
      return {
        action: 'update',
        state: { ...state, scrollLeft: Math.min(200, state.scrollLeft + step) },
      };
    }
    return {
      action: 'update',
      state: { ...state, scrollRight: Math.min(200, state.scrollRight + step) },
    };
  }
  if (key.downArrow || key.pageDown) {
    const step = key.pageDown ? 6 : 1;
    if (state.focusedPane === 'left') {
      return {
        action: 'update',
        state: { ...state, scrollLeft: Math.max(0, state.scrollLeft - step) },
      };
    }
    return {
      action: 'update',
      state: { ...state, scrollRight: Math.max(0, state.scrollRight - step) },
    };
  }

  return null;
}

function fitClip(text: string, width: number): string {
  if (width <= 0) return '';
  if (text.length <= width) return text;
  if (width === 1) return '…';
  return text.slice(0, width - 1) + '…';
}

/**
 * Wrap a single inspector log line cleanly at word boundaries without cutting off
 * descriptions with `…`, using hanging indentation for wrapped continuation rows.
 */
export function wrapInspectorLogLine(line: string, width: number): string[] {
  const safeW = Math.max(12, width);
  const clean = line.replace(/\r/g, '');
  if (clean.length <= safeW) return [clean];

  const indent = clean.startsWith('  │ ') ? '  │ ' : '  ';
  const rows: string[] = [];
  let remaining = clean;
  let first = true;

  while (remaining.length > 0) {
    const prefix = first ? '' : indent;
    const avail = Math.max(8, safeW - prefix.length);
    if (remaining.length <= avail) {
      rows.push(`${prefix}${remaining}`);
      break;
    }

    let splitAt = -1;
    const windowStr = remaining.slice(0, avail + 1);
    const lastSpace = windowStr.lastIndexOf(' ');
    if (lastSpace > Math.floor(avail * 0.35)) {
      splitAt = lastSpace;
    }
    if (splitAt <= 0) {
      rows.push(`${prefix}${remaining.slice(0, avail)}`);
      remaining = remaining.slice(avail).trimStart();
    } else {
      rows.push(`${prefix}${remaining.slice(0, splitAt).trimEnd()}`);
      remaining = remaining.slice(splitAt + 1).trimStart();
    }
    first = false;
  }

  return rows;
}

interface PaneBoxProps {
  node: AgentNodeState;
  paneWidth: number;
  logCapacity: number;
  scrollOffset: number;
  focused: boolean;
  switching: boolean;
  showOutputs: boolean;
  paneTitlePrefix?: string;
}

const AgentPaneBox: React.FC<PaneBoxProps> = ({
  node,
  paneWidth,
  logCapacity,
  scrollOffset,
  focused,
  switching,
  showOutputs,
  paneTitlePrefix,
}) => {
  const safeW = Math.max(24, paneWidth);
  const innerW = Math.max(18, safeW - 4);
  const glyph = getStatusGlyph(node.status, 0);
  const statusColor = getStatusColor(node.status);
  const borderColor = switching
    ? THEME.warn
    : focused
      ? THEME.accentBright
      : THEME.inkSubtle;

  const modelTag = node.modelAlias ? node.modelAlias.split('::').pop() ?? node.modelAlias : 'off';
  const expandable = isOutputExpandableRole(node.role);
  const activeLogs =
    showOutputs && expandable && node.detailedLogs.length > 0 ? node.detailedLogs : node.logs;
  const wrappedRows = activeLogs.flatMap((srcLine) =>
    wrapInspectorLogLine(srcLine, innerW).map((text) => ({ text, sourceLine: srcLine })),
  );
  const totalRows = wrappedRows.length;
  const maxScroll = Math.max(0, totalRows - logCapacity);
  const clampedScroll = Math.min(maxScroll, scrollOffset);
  const endIdx = Math.max(0, totalRows - clampedScroll);
  const startIdx = Math.max(0, endIdx - logCapacity);
  const visibleRows = wrappedRows.slice(startIdx, endIdx);

  return (
    <Box
      flexDirection="column"
      width={safeW}
      borderStyle="round"
      borderColor={borderColor}
      paddingX={1}
    >
      <Box justifyContent="space-between" width={innerW}>
        <Text color={THEME.inkPrimary} bold>
          {fitClip(
            `${paneTitlePrefix ?? ''}${glyph} ${node.label} [${modelTag}]`,
            Math.max(10, innerW - 10),
          )}
        </Text>
        <Text color={statusColor}>{`${node.tokens} tk`}</Text>
      </Box>

      <Text color={switching ? THEME.warn : statusColor}>
        {switching
          ? fitClip('◀ SWITCHING: ←/→ pick agent · Enter confirm ▶', innerW)
          : fitClip(`Now: ${node.currentAction || node.detail}`, innerW)}
      </Text>

      <Box flexDirection="column" marginTop={1} height={logCapacity}>
        {visibleRows.length === 0 ? (
          <Text color={THEME.inkMuted}>{fitClip('(no work log output yet)', innerW)}</Text>
        ) : (
          visibleRows.map((row, idx) => {
            const line = row.sourceLine;
            const lineColor = line.startsWith('  │')
              ? THEME.inkMuted
              : line.startsWith('✕') || line.startsWith('▲')
                ? THEME.err
                : line.startsWith('✓')
                  ? THEME.ok
                  : line.startsWith('▸')
                    ? THEME.accent
                    : line.startsWith('◇') ||
                        line.startsWith('◎') ||
                        line.startsWith('◈') ||
                        line.startsWith('❖')
                      ? THEME.accentBright
                      : line.startsWith('◌') || line.startsWith('thought:')
                        ? THEME.planAccent
                        : line.startsWith('▶')
                          ? THEME.accent
                          : THEME.inkSecondary;
            return (
              <Text key={`pl-${startIdx + idx}`} color={lineColor}>
                {row.text}
              </Text>
            );
          })
        )}
      </Box>

      <Text color={THEME.inkMuted}>
        {clampedScroll > 0
          ? fitClip(`↑ scrolled +${clampedScroll}/${totalRows} lines`, innerW)
          : fitClip(
              `logs: ${activeLogs.length} (${totalRows} rows) · status: ${node.status}${expandable ? (showOutputs ? ' · outputs: ON' : ' · Ctrl+O: outputs') : ''}`,
              innerW,
            )}
      </Text>
    </Box>
  );
};

export interface AgentInspectorViewProps {
  tree: HierarchyTreeViewState;
  state: AgentInspectorState;
  width: number;
  maxHeight: number;
  onChangeState: (next: AgentInspectorState) => void;
  onClose: () => void;
}

export const AgentInspectorView: React.FC<AgentInspectorViewProps> = ({
  tree,
  state,
  width,
  maxHeight,
  onChangeState,
  onClose,
}) => {
  const order = useMemo(() => getModeRoleOrder(tree.mode), [tree.mode]);
  const safeWidth = Math.max(40, width);
  const innerWidth = Math.max(34, safeWidth - 4);
  const sideBySide = state.layout === 'double' && innerWidth >= 72;

  useInput(
    (input, key) => {
      const res = reduceAgentInspectorKey(state, tree.mode, input, key);
      if (!res) return;
      if (res.action === 'close') {
        onClose();
        return;
      }
      onChangeState(res.state);
    },
    { isActive: true },
  );

  // Mouse support inside inspector: wheel scrolls focused/hovered pane, click focuses pane in double view
  useTerminalMouse((ev) => {
    const wheel = getMouseWheelDirection(ev);
    if (wheel !== null) {
      const delta = wheel === 'up' ? 3 : -3;
      const targetPane =
        state.layout === 'single'
          ? 'left'
          : sideBySide
            ? ev.col <= Math.floor(safeWidth / 2)
              ? 'left'
              : 'right'
            : state.focusedPane;
      if (targetPane === 'left') {
        onChangeState({
          ...state,
          scrollLeft: Math.max(0, Math.min(200, state.scrollLeft + delta)),
        });
      } else {
        onChangeState({
          ...state,
          scrollRight: Math.max(0, Math.min(200, state.scrollRight + delta)),
        });
      }
      return;
    }
    if (!ev.pressed || ev.button !== 0) return;
    if (state.layout === 'double' && sideBySide) {
      const midCol = Math.floor(safeWidth / 2);
      onChangeState({
        ...state,
        focusedPane: ev.col <= midCol ? 'left' : 'right',
      });
    }
  }, true);

  const overheadRows = state.layout === 'double' && !sideBySide ? 12 : 8;
  const logCapacity =
    state.layout === 'double' && !sideBySide
      ? Math.max(3, Math.floor((maxHeight - overheadRows) / 2))
      : Math.max(4, maxHeight - overheadRows);

  const focusedRole =
    state.layout === 'single'
      ? state.leftRole
      : state.focusedPane === 'left'
        ? state.leftRole
        : state.rightRole;
  const outputHint = isOutputExpandableRole(focusedRole)
    ? ` · Ctrl+O: ${state.showCoderOutputs ? 'hide' : 'show'} outputs`
    : '';
  const footerText =
    state.layout === 'single'
      ? `←/→: switch agent · d: double view${outputHint} · ↑/↓: scroll · Esc: back to tree`
      : state.switchingPane
        ? '←/→: cycle agent for selected pane · Enter: confirm · Esc: cancel switch'
        : `←/→: select pane · Enter: switch agent · d: single view${outputHint} · ↑/↓: scroll · Esc: close`;

  return (
    <Box
      flexDirection="column"
      width={safeWidth}
      borderStyle="round"
      borderColor={THEME.accent}
      paddingX={1}
    >
      <Box justifyContent="space-between" width={innerWidth}>
        <Text color={THEME.accentBright} bold>
          {`AGENT WORK VIEW · /${tree.mode} · ${state.layout === 'single' ? 'SINGLE' : 'DOUBLE'}`}
        </Text>
        <Text color={THEME.inkMuted}>{`$${tree.totalCostUsd.toFixed(4)}`}</Text>
      </Box>

      {/* Role pills header */}
      <Box gap={1} width={innerWidth}>
        {order.map((role) => {
          const node = tree.nodes[role];
          const isLeft = state.leftRole === role;
          const isRight = state.layout === 'double' && state.rightRole === role;
          const activeSel = isLeft || isRight;
          const pillColor = activeSel ? THEME.accentBright : getStatusColor(node.status);
          const tag = isLeft && isRight ? '[L/R]' : isLeft && state.layout === 'double' ? '[L]' : isRight ? '[R]' : '';
          return (
            <Text key={role} color={pillColor} bold={activeSel}>
              {`${getStatusGlyph(node.status, 0)}${node.label}${tag}`}
            </Text>
          );
        })}
      </Box>

      {state.layout === 'single' ? (
        <AgentPaneBox
          node={tree.nodes[state.leftRole]}
          paneWidth={innerWidth}
          logCapacity={logCapacity}
          scrollOffset={state.scrollLeft}
          focused
          switching={false}
          showOutputs={state.showCoderOutputs && isOutputExpandableRole(state.leftRole)}
        />
      ) : sideBySide ? (
        <Box flexDirection="row" gap={1} width={innerWidth}>
          <AgentPaneBox
            node={tree.nodes[state.leftRole]}
            paneWidth={Math.floor((innerWidth - 1) / 2)}
            logCapacity={logCapacity}
            scrollOffset={state.scrollLeft}
            focused={state.focusedPane === 'left'}
            switching={state.focusedPane === 'left' && state.switchingPane}
            showOutputs={state.showCoderOutputs && isOutputExpandableRole(state.leftRole)}
            paneTitlePrefix="L: "
          />
          <AgentPaneBox
            node={tree.nodes[state.rightRole]}
            paneWidth={Math.ceil((innerWidth - 1) / 2)}
            logCapacity={logCapacity}
            scrollOffset={state.scrollRight}
            focused={state.focusedPane === 'right'}
            switching={state.focusedPane === 'right' && state.switchingPane}
            showOutputs={state.showCoderOutputs && isOutputExpandableRole(state.rightRole)}
            paneTitlePrefix="R: "
          />
        </Box>
      ) : (
        <Box flexDirection="column" width={innerWidth}>
          <AgentPaneBox
            node={tree.nodes[state.leftRole]}
            paneWidth={innerWidth}
            logCapacity={logCapacity}
            scrollOffset={state.scrollLeft}
            focused={state.focusedPane === 'left'}
            switching={state.focusedPane === 'left' && state.switchingPane}
            showOutputs={state.showCoderOutputs && isOutputExpandableRole(state.leftRole)}
            paneTitlePrefix="L: "
          />
          <AgentPaneBox
            node={tree.nodes[state.rightRole]}
            paneWidth={innerWidth}
            logCapacity={logCapacity}
            scrollOffset={state.scrollRight}
            focused={state.focusedPane === 'right'}
            switching={state.focusedPane === 'right' && state.switchingPane}
            showOutputs={state.showCoderOutputs && isOutputExpandableRole(state.rightRole)}
            paneTitlePrefix="R: "
          />
        </Box>
      )}

      <Text color={THEME.inkMuted}>{fitClip(footerText, innerWidth)}</Text>
    </Box>
  );
};
