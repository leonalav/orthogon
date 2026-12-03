import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import React, { useMemo } from 'react';
import { Box, Text } from 'ink';
import { THEME } from '../theme.js';
import { renderHierarchyTreeWithHitMap, } from './hierarchyTreeLayout.js';
export function getOrchestratorTreePanelMetrics(tree, width, collapsed, inspectedRole) {
    if (collapsed) {
        return { height: 3, hitRegions: [] };
    }
    const safeWidth = Math.max(36, width);
    const innerWidth = Math.max(32, safeWidth - 4);
    const rendered = renderHierarchyTreeWithHitMap(tree, innerWidth, 0);
    const inspectedNode = inspectedRole ? tree.nodes[inspectedRole] : null;
    const logLines = inspectedNode && inspectedNode.logs.length > 0
        ? 2 + Math.min(4, inspectedNode.logs.length)
        : 0;
    // Border top (1) + header (1) + tree lines + footer hint (1) + optional logs + border bottom (1)
    const height = 4 + rendered.lines.length + logLines;
    return { height, hitRegions: rendered.hitRegions };
}
export const OrchestratorTreePanel = React.memo(({ tree, width, collapsed = false, inspectedRole = null }) => {
    const safeWidth = Math.max(36, width);
    const innerWidth = Math.max(32, safeWidth - 4);
    const rendered = useMemo(() => (collapsed ? null : renderHierarchyTreeWithHitMap(tree, innerWidth, 0)), [collapsed, innerWidth, tree]);
    const inspectedNode = inspectedRole ? tree.nodes[inspectedRole] : null;
    const rootRole = tree.mode === 'orchestrator' ? 'orchestrator' : 'planner';
    const rootNode = tree.nodes[rootRole];
    return (_jsxs(Box, { flexDirection: "column", width: safeWidth, borderStyle: "round", borderColor: THEME.inkSubtle, paddingX: 1, children: [_jsxs(Box, { justifyContent: "space-between", width: innerWidth, children: [_jsx(Text, { color: THEME.accent, bold: true, children: `/${tree.mode} · ${tree.fsmState}${tree.activePhaseId ? ` · ${tree.activePhaseId}` : ''}` }), _jsx(Text, { color: THEME.inkMuted, children: collapsed
                            ? `collapsed (${rootNode.detail}) · Ctrl+O`
                            : `$${tree.totalCostUsd.toFixed(4)} · ${tree.sizingTier.toUpperCase()}` })] }), !collapsed && rendered
                ? rendered.lines.map((line, idx) => (_jsx(Text, { children: line.segments.map((seg, sIdx) => (_jsx(Text, { color: seg.color, bold: seg.bold, children: seg.text }, `seg-${idx}-${sIdx}`))) }, `tree-${idx}`)))
                : null, !collapsed && inspectedNode && inspectedNode.logs.length > 0 ? (_jsxs(Box, { flexDirection: "column", marginTop: 1, children: [_jsx(Text, { color: THEME.accentBright, bold: true, children: `[${inspectedNode.label} logs]` }), inspectedNode.logs.slice(-4).map((l, idx) => (_jsx(Text, { color: THEME.inkSecondary, children: l.slice(0, innerWidth) }, `log-${idx}`)))] })) : null, !collapsed ? (_jsx(Box, { justifyContent: "space-between", width: innerWidth, children: _jsx(Text, { color: THEME.inkMuted, children: 'Click any agent box (or 1-6 / /orchestrator inspect <role>) · Ctrl+O collapse' }) })) : null] }));
});
