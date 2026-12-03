import React, { useMemo } from 'react';
import { Box, Text } from 'ink';
import type {
  HierarchyTreeViewState,
  TreeNodeRole,
} from '../../core/orchestrator/events.js';
import { THEME } from '../theme.js';
import {
  type AgentHitRegion,
  renderHierarchyTreeWithHitMap,
} from './hierarchyTreeLayout.js';

export interface OrchestratorTreePanelProps {
  tree: HierarchyTreeViewState;
  width: number;
  collapsed?: boolean;
  inspectedRole?: TreeNodeRole | null;
}

export function getOrchestratorTreePanelMetrics(
  tree: HierarchyTreeViewState,
  width: number,
  collapsed: boolean,
  inspectedRole: TreeNodeRole | null,
): { height: number; hitRegions: AgentHitRegion[] } {
  if (collapsed) {
    return { height: 3, hitRegions: [] };
  }
  const safeWidth = Math.max(36, width);
  const innerWidth = Math.max(32, safeWidth - 4);
  const rendered = renderHierarchyTreeWithHitMap(tree, innerWidth, 0);
  const inspectedNode = inspectedRole ? tree.nodes[inspectedRole] : null;
  const logLines =
    inspectedNode && inspectedNode.logs.length > 0
      ? 2 + Math.min(4, inspectedNode.logs.length)
      : 0;
  // Border top (1) + header (1) + tree lines + footer hint (1) + optional logs + border bottom (1)
  const height = 4 + rendered.lines.length + logLines;
  return { height, hitRegions: rendered.hitRegions };
}

export const OrchestratorTreePanel: React.FC<OrchestratorTreePanelProps> = React.memo(
  ({ tree, width, collapsed = false, inspectedRole = null }) => {
    const safeWidth = Math.max(36, width);
    const innerWidth = Math.max(32, safeWidth - 4);
    const rendered = useMemo(
      () => (collapsed ? null : renderHierarchyTreeWithHitMap(tree, innerWidth, 0)),
      [collapsed, innerWidth, tree],
    );

    const inspectedNode = inspectedRole ? tree.nodes[inspectedRole] : null;
    const rootRole: TreeNodeRole = tree.mode === 'orchestrator' ? 'orchestrator' : 'planner';
    const rootNode = tree.nodes[rootRole];

    return (
      <Box
        flexDirection="column"
        width={safeWidth}
        borderStyle="round"
        borderColor={THEME.inkSubtle}
        paddingX={1}
      >
        <Box justifyContent="space-between" width={innerWidth}>
          <Text color={THEME.accent} bold>
            {`/${tree.mode} · ${tree.fsmState}${tree.activePhaseId ? ` · ${tree.activePhaseId}` : ''}`}
          </Text>
          <Text color={THEME.inkMuted}>
            {collapsed
              ? `collapsed (${rootNode.detail}) · Ctrl+O`
              : `$${tree.totalCostUsd.toFixed(4)} · ${tree.sizingTier.toUpperCase()}`}
          </Text>
        </Box>

        {!collapsed && rendered
          ? rendered.lines.map((line, idx) => (
              <Text key={`tree-${idx}`}>
                {line.segments.map((seg, sIdx) => (
                  <Text key={`seg-${idx}-${sIdx}`} color={seg.color} bold={seg.bold}>
                    {seg.text}
                  </Text>
                ))}
              </Text>
            ))
          : null}

        {!collapsed && inspectedNode && inspectedNode.logs.length > 0 ? (
          <Box flexDirection="column" marginTop={1}>
            <Text color={THEME.accentBright} bold>
              {`[${inspectedNode.label} logs]`}
            </Text>
            {inspectedNode.logs.slice(-4).map((l, idx) => (
              <Text key={`log-${idx}`} color={THEME.inkSecondary}>
                {l.slice(0, innerWidth)}
              </Text>
            ))}
          </Box>
        ) : null}

        {!collapsed ? (
          <Box justifyContent="space-between" width={innerWidth}>
            <Text color={THEME.inkMuted}>
              {'Click any agent box (or 1-6 / /orchestrator inspect <role>) · Ctrl+O collapse'}
            </Text>
          </Box>
        ) : null}
      </Box>
    );
  },
);
