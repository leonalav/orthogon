import type {
  ActiveEdgeHighlight,
  AgentNodeState,
  HierarchyTreeViewState,
  NodeVisualStatus,
  TreeNodeRole,
} from '../../core/orchestrator/events.js';
import { THEME } from '../theme.js';

export interface StyledSegment {
  text: string;
  color: string;
  bold?: boolean;
}

export interface RenderedTreeLine {
  segments: StyledSegment[];
  plain: string;
}

export interface AgentHitRegion {
  role: TreeNodeRole;
  rowStart: number;
  rowEnd: number;
  colStart: number;
  colEnd: number;
}

export interface RenderedHierarchyTreeWithHitMap {
  lines: RenderedTreeLine[];
  hitRegions: AgentHitRegion[];
}

const SPINNER_FRAMES = ['◐', '◓', '◑', '◒'] as const;

export function getStatusGlyph(status: NodeVisualStatus, spinnerFrame = 0): string {
  switch (status) {
    case 'idle':
      return '○';
    case 'active':
      return spinnerFrame > 0
        ? SPINNER_FRAMES[spinnerFrame % SPINNER_FRAMES.length]
        : '●';
    case 'passed':
      return '✓';
    case 'retrying':
      return '↻';
    case 'escalated':
      return '▲';
    case 'failed':
    case 'blocked':
      return '✕';
    case 'skipped':
      return '–';
  }
}

export function getStatusColor(status: NodeVisualStatus): string {
  switch (status) {
    case 'idle':
      return THEME.inkMuted;
    case 'active':
      return THEME.accentBright;
    case 'passed':
      return THEME.ok;
    case 'retrying':
      return THEME.warn;
    case 'escalated':
      return THEME.warn;
    case 'failed':
    case 'blocked':
      return THEME.err;
    case 'skipped':
      return THEME.inkSubtle;
  }
}

function getEdgeColor(edge: ActiveEdgeHighlight | null): string {
  if (!edge) return THEME.inkSubtle;
  switch (edge.style) {
    case 'diff':
      return THEME.accent;
    case 'retry':
      return THEME.warn;
    case 'escalate':
      return THEME.err;
    default:
      return THEME.accentBright;
  }
}

function fitText(text: string, width: number): string {
  if (width <= 0) return '';
  if (text.length === width) return text;
  if (text.length < width) return text + ' '.repeat(width - text.length);
  if (width === 1) return '…';
  return text.slice(0, width - 1) + '…';
}

function clipSegments(segments: StyledSegment[], maxCols: number): RenderedTreeLine {
  const out: StyledSegment[] = [];
  let used = 0;
  for (const seg of segments) {
    if (used >= maxCols) break;
    const avail = maxCols - used;
    const slice = seg.text.length <= avail ? seg.text : seg.text.slice(0, avail);
    if (slice.length > 0) {
      out.push({ ...seg, text: slice });
      used += slice.length;
    }
  }
  const plain = out.map((s) => s.text).join('');
  return { segments: out, plain };
}

function makeLine(segments: StyledSegment[], maxCols: number): RenderedTreeLine {
  return clipSegments(segments, maxCols);
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M tk`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k tk`;
  return `${tokens} tk`;
}

function shortModelLabel(alias: string | null): string {
  if (!alias) return 'off';
  const parts = alias.split('::');
  const raw = parts[parts.length - 1] ?? alias;
  return raw;
}

function formatEdgeBanner(edge: ActiveEdgeHighlight | null): string {
  if (!edge) return 'idle';
  const fromLabel = edge.from.toUpperCase().replace('_', ' ');
  const toLabel = edge.to.toUpperCase().replace('_', ' ');
  const arrow = edge.label ? `──${edge.label}──▶` : '──▶';
  return `${fromLabel} ${arrow} ${toLabel}`;
}

function buildBoxRows(params: {
  node: AgentNodeState;
  innerWidth: number;
  line2: string;
  line3?: string;
  spinnerFrame: number;
  highlightBorder: boolean;
  rightTag?: string;
}): StyledSegment[][] {
  const { node, innerWidth, line2, line3, spinnerFrame, highlightBorder, rightTag } = params;
  const borderColor = highlightBorder
    ? THEME.accent
    : node.status === 'failed' || node.status === 'blocked'
      ? THEME.err
      : node.status === 'passed'
        ? THEME.ok
        : node.status === 'active'
          ? THEME.accentDim
          : THEME.inkSubtle;
  const glyph = getStatusGlyph(node.status, spinnerFrame);
  const glyphColor = getStatusColor(node.status);

  const tag = rightTag ? ` ${rightTag}` : '';
  const titleWidth = Math.max(1, innerWidth - 3 - tag.length);
  const titlePart = fitText(node.label, titleWidth);

  const rowTop: StyledSegment[] = [
    { text: `┌${'─'.repeat(innerWidth)}┐`, color: borderColor },
  ];

  const row1: StyledSegment[] = [
    { text: '│', color: borderColor },
    { text: ' ', color: borderColor },
    { text: glyph, color: glyphColor, bold: true },
    { text: ' ', color: borderColor },
    { text: titlePart, color: THEME.inkPrimary, bold: true },
    ...(tag ? [{ text: tag, color: THEME.inkSecondary }] : []),
    { text: '│', color: borderColor },
  ];

  const row2: StyledSegment[] = [
    { text: '│', color: borderColor },
    { text: ' ', color: borderColor },
    { text: fitText(line2, Math.max(1, innerWidth - 1)), color: THEME.inkSecondary },
    { text: '│', color: borderColor },
  ];

  const rows = [rowTop, row1, row2];
  if (line3 !== undefined) {
    rows.push([
      { text: '│', color: borderColor },
      { text: ' ', color: borderColor },
      { text: fitText(line3, Math.max(1, innerWidth - 1)), color: glyphColor },
      { text: '│', color: borderColor },
    ]);
  }
  rows.push([{ text: `└${'─'.repeat(innerWidth)}┘`, color: borderColor }]);
  return rows;
}

function buildConnectorRow(params: {
  totalWidth: number;
  topStemCol: number;
  childCols: number[];
  activeChildIdx: number;
  activeColor: string;
}): StyledSegment[] {
  const { totalWidth, topStemCol, childCols, activeChildIdx, activeColor } = params;
  const minCol = Math.min(topStemCol, ...childCols);
  const maxCol = Math.max(topStemCol, ...childCols);
  const childSet = new Set(childCols);
  const activeCol = activeChildIdx >= 0 ? childCols[activeChildIdx] : -1;

  const chars: Array<{ ch: string; active: boolean }> = [];
  for (let c = 0; c < totalWidth; c++) {
    if (c < minCol || c > maxCol) {
      chars.push({ ch: ' ', active: false });
      continue;
    }
    const isTop = c === topStemCol;
    const isChild = childSet.has(c);
    let ch = '─';
    if (isTop && isChild) ch = '┼';
    else if (isTop) ch = '┴';
    else if (isChild && c === minCol) ch = '┌';
    else if (isChild && c === maxCol) ch = '┐';
    else if (isChild) ch = '┬';

    const onActivePath =
      activeCol >= 0 &&
      c >= Math.min(topStemCol, activeCol) &&
      c <= Math.max(topStemCol, activeCol);

    chars.push({ ch, active: onActivePath });
  }

  // Coalesce adjacent chars with same active state
  const segs: StyledSegment[] = [];
  for (const item of chars) {
    const color = item.active ? activeColor : THEME.inkSubtle;
    const last = segs[segs.length - 1];
    if (last && last.color === color) {
      last.text += item.ch;
    } else {
      segs.push({ text: item.ch, color, bold: item.active });
    }
  }
  return segs;
}

function renderOrchestratorWide(
  state: HierarchyTreeViewState,
  cols: number,
  spinnerFrame: number,
): RenderedHierarchyTreeWithHitMap {
  const lines: RenderedTreeLine[] = [];
  const hitRegions: AgentHitRegion[] = [];
  const edgeColor = getEdgeColor(state.activeEdge);

  const childCount = 4;
  const gap = cols >= 112 ? 2 : 1;
  const childBoxWidth = Math.max(18, Math.min(24, Math.floor((cols - 4 - gap * (childCount - 1)) / childCount)));
  const childInner = childBoxWidth - 2;
  const totalRowWidth = childBoxWidth * childCount + gap * (childCount - 1);
  const leftPad = Math.max(0, Math.floor((cols - totalRowWidth) / 2));

  const rootBoxWidth = Math.min(44, Math.max(36, Math.floor(totalRowWidth * 0.56)));
  const rootInner = rootBoxWidth - 2;
  const rootLeftPad = Math.max(0, Math.floor((cols - rootBoxWidth) / 2));
  const rootStemCol = rootLeftPad + Math.floor(rootBoxWidth / 2);

  const rootNode = state.nodes.orchestrator;
  const phaseLabel =
    state.phaseTotal > 0
      ? `Phase ${state.phaseIndex}/${state.phaseTotal}`
      : state.fsmState;
  const tierLabel = `Tier: ${state.sizingTier.toUpperCase()}`;

  const rootRows = buildBoxRows({
    node: rootNode,
    innerWidth: rootInner,
    line2: `${phaseLabel} · ${tierLabel}`,
    spinnerFrame,
    highlightBorder: rootNode.status === 'active',
    rightTag: `[${fitText(shortModelLabel(rootNode.modelAlias), 10).trim()}] ${formatCompactTokens(rootNode.tokens)}`,
  });

  // Replace bottom border center with ┬ connector
  const rootBottomCol = Math.floor(rootBoxWidth / 2);
  const rootBorderColor = rootRows[0][0].color;
  rootRows[rootRows.length - 1] = [
    {
      text: `└${'─'.repeat(rootBottomCol - 1)}┬${'─'.repeat(rootBoxWidth - rootBottomCol - 2)}┘`,
      color: rootBorderColor,
    },
  ];

  const rootStartRow = lines.length;
  for (const r of rootRows) {
    lines.push(makeLine([{ text: ' '.repeat(rootLeftPad), color: THEME.inkMuted }, ...r], cols));
  }
  hitRegions.push({
    role: 'orchestrator',
    rowStart: rootStartRow,
    rowEnd: lines.length - 1,
    colStart: rootLeftPad,
    colEnd: rootLeftPad + rootBoxWidth - 1,
  });

  // Stem down
  const stemActive = state.activeEdge?.from === 'orchestrator' || state.activeEdge?.to === 'orchestrator';
  lines.push(
    makeLine(
      [
        { text: ' '.repeat(rootStemCol), color: THEME.inkMuted },
        { text: '│', color: stemActive ? edgeColor : THEME.inkSubtle, bold: stemActive },
      ],
      cols,
    ),
  );

  // Horizontal branch to 4 children: researcher, explorer, coder, plan_reviewer
  const childRoles: TreeNodeRole[] = ['researcher', 'explorer', 'coder', 'plan_reviewer'];
  const childCenters = childRoles.map(
    (_, idx) => leftPad + idx * (childBoxWidth + gap) + Math.floor(childBoxWidth / 2),
  );
  const activeChildIdx = state.activeEdge
    ? childRoles.findIndex(
        (r) => r === state.activeEdge!.to || r === state.activeEdge!.from,
      )
    : -1;

  lines.push(
    makeLine(
      buildConnectorRow({
        totalWidth: cols,
        topStemCol: rootStemCol,
        childCols: childCenters,
        activeChildIdx,
        activeColor: edgeColor,
      }),
      cols,
    ),
  );

  // Arrowheads row
  const arrowSegs: StyledSegment[] = [];
  for (let c = 0; c < cols; c++) {
    const idx = childCenters.indexOf(c);
    if (idx >= 0) {
      const isAct = idx === activeChildIdx;
      arrowSegs.push({
        text: '▼',
        color: isAct ? edgeColor : THEME.inkSubtle,
        bold: isAct,
      });
    } else {
      arrowSegs.push({ text: ' ', color: THEME.inkMuted });
    }
  }
  lines.push(makeLine(arrowSegs, cols));

  // Build 4 child boxes side-by-side
  const childBoxes = childRoles.map((role) => {
    const node = state.nodes[role];
    const isHighlighted =
      node.status === 'active' ||
      state.activeEdge?.from === role ||
      state.activeEdge?.to === role;
    return buildBoxRows({
      node,
      innerWidth: childInner,
      line2: `[${shortModelLabel(node.modelAlias)}]`,
      line3: node.detail,
      spinnerFrame,
      highlightBorder: isHighlighted,
    });
  });

  const boxHeight = childBoxes[0].length;
  const childStartRow = lines.length;
  for (let rowIdx = 0; rowIdx < boxHeight; rowIdx++) {
    const segs: StyledSegment[] = [{ text: ' '.repeat(leftPad), color: THEME.inkMuted }];
    for (let b = 0; b < childBoxes.length; b++) {
      if (b > 0) {
        segs.push({ text: ' '.repeat(gap), color: THEME.inkMuted });
      }
      let rowSegs = childBoxes[b][rowIdx];
      // Add bottom ┬ on CODER box to connect down to VERIFIER
      if (childRoles[b] === 'coder' && rowIdx === boxHeight - 1) {
        const coderColor = rowSegs[0].color;
        const mid = Math.floor(childBoxWidth / 2);
        rowSegs = [
          {
            text: `└${'─'.repeat(mid - 1)}┬${'─'.repeat(childBoxWidth - mid - 2)}┘`,
            color: coderColor,
          },
        ];
      }
      segs.push(...rowSegs);
    }
    lines.push(makeLine(segs, cols));
  }
  childRoles.forEach((role, idx) => {
    const cStart = leftPad + idx * (childBoxWidth + gap);
    hitRegions.push({
      role,
      rowStart: childStartRow,
      rowEnd: childStartRow + boxHeight - 1,
      colStart: cStart,
      colEnd: cStart + childBoxWidth - 1,
    });
  });

  // Connector from CODER down to VERIFIER
  const coderCenter = childCenters[2];
  const verifierBoxWidth = Math.max(20, Math.min(26, childBoxWidth + 2));
  const verifierLeft = Math.max(0, coderCenter - Math.floor(verifierBoxWidth / 2));
  const verifierActive =
    state.activeEdge?.from === 'verifier' || state.activeEdge?.to === 'verifier';
  const verLineColor = verifierActive ? edgeColor : THEME.inkSubtle;

  lines.push(
    makeLine(
      [
        { text: ' '.repeat(coderCenter), color: THEME.inkMuted },
        { text: '│', color: verLineColor, bold: verifierActive },
        { text: ' diff + tests', color: verifierActive ? edgeColor : THEME.inkMuted },
      ],
      cols,
    ),
  );
  const retryTag =
    state.retryCount > 0 ? ` (retry ${state.retryCount}/${state.maxRetries} ↺)` : '';
  lines.push(
    makeLine(
      [
        { text: ' '.repeat(coderCenter), color: THEME.inkMuted },
        { text: '▼', color: verLineColor, bold: verifierActive },
        ...(retryTag ? [{ text: retryTag, color: THEME.warn }] : []),
      ],
      cols,
    ),
  );

  const verifierNode = state.nodes.verifier;
  const tierTag =
    state.verifierTier === 'auto'
      ? '[auto]'
      : `[auto: ${state.verifierTier.toUpperCase()}]`;
  const verifierRows = buildBoxRows({
    node: verifierNode,
    innerWidth: verifierBoxWidth - 2,
    line2: `${tierTag} ${shortModelLabel(verifierNode.modelAlias)}`,
    line3: verifierNode.detail,
    spinnerFrame,
    highlightBorder: verifierActive || verifierNode.status === 'active',
  });

  const verStartRow = lines.length;
  for (const r of verifierRows) {
    lines.push(makeLine([{ text: ' '.repeat(verifierLeft), color: THEME.inkMuted }, ...r], cols));
  }
  hitRegions.push({
    role: 'verifier',
    rowStart: verStartRow,
    rowEnd: lines.length - 1,
    colStart: verifierLeft,
    colEnd: verifierLeft + verifierBoxWidth - 1,
  });

  // Active flow banner
  lines.push(
    makeLine(
      [
        { text: 'Flow: ', color: THEME.inkMuted },
        { text: formatEdgeBanner(state.activeEdge), color: edgeColor, bold: Boolean(state.activeEdge) },
      ],
      cols,
    ),
  );

  return { lines, hitRegions };
}

function renderPlanWide(
  state: HierarchyTreeViewState,
  cols: number,
  spinnerFrame: number,
): RenderedHierarchyTreeWithHitMap {
  const lines: RenderedTreeLine[] = [];
  const hitRegions: AgentHitRegion[] = [];
  const edgeColor = getEdgeColor(state.activeEdge);

  const childCount = 3;
  const gap = 5;
  const childBoxWidth = Math.max(18, Math.min(24, Math.floor((cols - 6 - gap * 2) / childCount)));
  const childInner = childBoxWidth - 2;
  const totalRowWidth = childBoxWidth * childCount + gap * 2;
  const leftPad = Math.max(0, Math.floor((cols - totalRowWidth) / 2));

  const rootBoxWidth = Math.min(44, Math.max(36, Math.floor(totalRowWidth * 0.6)));
  const rootInner = rootBoxWidth - 2;
  const rootLeftPad = Math.max(0, Math.floor((cols - rootBoxWidth) / 2));
  const rootStemCol = rootLeftPad + Math.floor(rootBoxWidth / 2);

  const plannerNode = state.nodes.planner;
  const rootRows = buildBoxRows({
    node: plannerNode,
    innerWidth: rootInner,
    line2: `${state.fsmState} · ${state.activePhaseTitle ?? 'Plan & Execute'}`,
    spinnerFrame,
    highlightBorder: plannerNode.status === 'active',
    rightTag: `[${fitText(shortModelLabel(plannerNode.modelAlias), 10).trim()}] ${formatCompactTokens(plannerNode.tokens)}`,
  });

  const rootBottomCol = Math.floor(rootBoxWidth / 2);
  rootRows[rootRows.length - 1] = [
    {
      text: `└${'─'.repeat(rootBottomCol - 1)}┬${'─'.repeat(rootBoxWidth - rootBottomCol - 2)}┘`,
      color: rootRows[0][0].color,
    },
  ];

  const plannerStartRow = lines.length;
  for (const r of rootRows) {
    lines.push(makeLine([{ text: ' '.repeat(rootLeftPad), color: THEME.inkMuted }, ...r], cols));
  }
  hitRegions.push({
    role: 'planner',
    rowStart: plannerStartRow,
    rowEnd: lines.length - 1,
    colStart: rootLeftPad,
    colEnd: rootLeftPad + rootBoxWidth - 1,
  });

  lines.push(
    makeLine(
      [
        { text: ' '.repeat(rootStemCol), color: THEME.inkMuted },
        { text: '│', color: THEME.inkSubtle },
      ],
      cols,
    ),
  );

  const childRoles: TreeNodeRole[] = ['explorer', 'executor', 'verifier'];
  const childCenters = childRoles.map(
    (_, idx) => leftPad + idx * (childBoxWidth + gap) + Math.floor(childBoxWidth / 2),
  );
  const activeChildIdx = state.activeEdge
    ? childRoles.findIndex((r) => r === state.activeEdge!.to || r === state.activeEdge!.from)
    : -1;

  lines.push(
    makeLine(
      buildConnectorRow({
        totalWidth: cols,
        topStemCol: rootStemCol,
        childCols: childCenters,
        activeChildIdx,
        activeColor: edgeColor,
      }),
      cols,
    ),
  );

  const arrowSegs: StyledSegment[] = [];
  for (let c = 0; c < cols; c++) {
    const idx = childCenters.indexOf(c);
    if (idx >= 0) {
      const isAct = idx === activeChildIdx;
      arrowSegs.push({ text: '▼', color: isAct ? edgeColor : THEME.inkSubtle, bold: isAct });
    } else {
      arrowSegs.push({ text: ' ', color: THEME.inkMuted });
    }
  }
  lines.push(makeLine(arrowSegs, cols));

  const childBoxes = childRoles.map((role) => {
    const node = state.nodes[role];
    return buildBoxRows({
      node,
      innerWidth: childInner,
      line2: `[${shortModelLabel(node.modelAlias)}]`,
      line3: node.detail,
      spinnerFrame,
      highlightBorder:
        node.status === 'active' ||
        state.activeEdge?.from === role ||
        state.activeEdge?.to === role,
    });
  });

  const execToVerDiff =
    state.activeEdge &&
    ((state.activeEdge.from === 'executor' && state.activeEdge.to === 'verifier') ||
      (state.activeEdge.from === 'verifier' && state.activeEdge.to === 'executor'));
  const midGapRow = Math.floor(childBoxes[0].length / 2);

  const childStartRow = lines.length;
  for (let rowIdx = 0; rowIdx < childBoxes[0].length; rowIdx++) {
    const segs: StyledSegment[] = [{ text: ' '.repeat(leftPad), color: THEME.inkMuted }];
    for (let b = 0; b < childBoxes.length; b++) {
      if (b > 0) {
        if (b === 2 && rowIdx === midGapRow) {
          segs.push({
            text: '────▶',
            color: execToVerDiff ? edgeColor : THEME.inkSubtle,
            bold: Boolean(execToVerDiff),
          });
        } else if (b === 2 && rowIdx === midGapRow + 1) {
          segs.push({
            text: state.activeEdge?.from === 'verifier' ? ' fix ' : 'diff ',
            color: execToVerDiff ? edgeColor : THEME.inkMuted,
          });
        } else {
          segs.push({ text: ' '.repeat(gap), color: THEME.inkMuted });
        }
      }
      segs.push(...childBoxes[b][rowIdx]);
    }
    lines.push(makeLine(segs, cols));
  }
  childRoles.forEach((role, idx) => {
    const cStart = leftPad + idx * (childBoxWidth + gap);
    hitRegions.push({
      role,
      rowStart: childStartRow,
      rowEnd: childStartRow + childBoxes[0].length - 1,
      colStart: cStart,
      colEnd: cStart + childBoxWidth - 1,
    });
  });

  lines.push(
    makeLine(
      [
        { text: 'Flow: ', color: THEME.inkMuted },
        { text: formatEdgeBanner(state.activeEdge), color: edgeColor, bold: Boolean(state.activeEdge) },
      ],
      cols,
    ),
  );

  return { lines, hitRegions };
}

function renderCompactVerticalTree(
  state: HierarchyTreeViewState,
  cols: number,
  spinnerFrame: number,
): RenderedHierarchyTreeWithHitMap {
  const lines: RenderedTreeLine[] = [];
  const hitRegions: AgentHitRegion[] = [];
  const edgeColor = getEdgeColor(state.activeEdge);
  const rootRole: TreeNodeRole = state.mode === 'orchestrator' ? 'orchestrator' : 'planner';
  const rootNode = state.nodes[rootRole];

  const rootGlyph = getStatusGlyph(rootNode.status, spinnerFrame);
  const rootColor = getStatusColor(rootNode.status);
  const phaseTag =
    state.mode === 'orchestrator' && state.phaseTotal > 0
      ? ` · P${state.phaseIndex}/${state.phaseTotal}`
      : '';

  const rootLineIdx = lines.length;
  lines.push(
    makeLine(
      [
        { text: `${rootGlyph} `, color: rootColor, bold: true },
        { text: rootNode.label, color: THEME.inkPrimary, bold: true },
        { text: ` [${shortModelLabel(rootNode.modelAlias)}]`, color: THEME.inkSecondary },
        { text: ` ${formatCompactTokens(rootNode.tokens)}${phaseTag}`, color: THEME.inkMuted },
      ],
      cols,
    ),
  );
  hitRegions.push({
    role: rootRole,
    rowStart: rootLineIdx,
    rowEnd: rootLineIdx,
    colStart: 0,
    colEnd: Math.max(0, cols - 1),
  });

  const children: Array<{ role: TreeNodeRole; sub?: TreeNodeRole }> =
    state.mode === 'orchestrator'
      ? [
          { role: 'researcher' },
          { role: 'explorer' },
          { role: 'plan_reviewer' },
          { role: 'coder', sub: 'verifier' },
        ]
      : [
          { role: 'explorer' },
          { role: 'executor', sub: 'verifier' },
        ];

  children.forEach((item, idx) => {
    const isLast = idx === children.length - 1;
    const branch = isLast ? '└─ ' : '├─ ';
    const childCont = isLast ? '   ' : '│  ';
    const node = state.nodes[item.role];
    const glyph = getStatusGlyph(node.status, spinnerFrame);
    const gColor = getStatusColor(node.status);
    const active =
      state.activeEdge?.to === item.role || state.activeEdge?.from === item.role;

    const itemLineIdx = lines.length;
    lines.push(
      makeLine(
        [
          { text: branch, color: active ? edgeColor : THEME.inkSubtle, bold: active },
          { text: `${glyph} `, color: gColor, bold: true },
          { text: node.label, color: THEME.inkPrimary, bold: active || node.status === 'active' },
          { text: ` [${shortModelLabel(node.modelAlias)}]`, color: THEME.inkSecondary },
          { text: ` · ${node.detail}`, color: gColor },
        ],
        cols,
      ),
    );
    hitRegions.push({
      role: item.role,
      rowStart: itemLineIdx,
      rowEnd: itemLineIdx,
      colStart: 0,
      colEnd: Math.max(0, cols - 1),
    });

    if (item.sub) {
      const subNode = state.nodes[item.sub];
      const subGlyph = getStatusGlyph(subNode.status, spinnerFrame);
      const subColor = getStatusColor(subNode.status);
      const subActive =
        state.activeEdge?.to === item.sub || state.activeEdge?.from === item.sub;
      const retryNote =
        state.retryCount > 0 ? ` (${state.retryCount}/${state.maxRetries} ↺)` : '';

      const subLineIdx = lines.length;
      lines.push(
        makeLine(
          [
            { text: `${childCont}└─ `, color: subActive ? edgeColor : THEME.inkSubtle, bold: subActive },
            { text: `${subGlyph} `, color: subColor, bold: true },
            { text: subNode.label, color: THEME.inkPrimary, bold: subActive || subNode.status === 'active' },
            { text: ` [${shortModelLabel(subNode.modelAlias)}]`, color: THEME.inkSecondary },
            { text: ` · ${subNode.detail}${retryNote}`, color: subColor },
          ],
          cols,
        ),
      );
      hitRegions.push({
        role: item.sub,
        rowStart: subLineIdx,
        rowEnd: subLineIdx,
        colStart: 0,
        colEnd: Math.max(0, cols - 1),
      });
    }
  });

  if (state.activeEdge) {
    lines.push(
      makeLine(
        [
          { text: 'Flow: ', color: THEME.inkMuted },
          { text: formatEdgeBanner(state.activeEdge), color: edgeColor, bold: true },
        ],
        cols,
      ),
    );
  }

  return { lines, hitRegions };
}

/**
 * Render the responsive vertical hierarchy tree along with exact hit-test regions
 * for each agent box/row so terminal mouse clicks open that agent's work view.
 */
export function renderHierarchyTreeWithHitMap(
  state: HierarchyTreeViewState,
  cols: number,
  spinnerFrame = 0,
): RenderedHierarchyTreeWithHitMap {
  const safeCols = Math.max(32, cols);
  if (safeCols < 90) {
    return renderCompactVerticalTree(state, safeCols, spinnerFrame);
  }
  return state.mode === 'orchestrator'
    ? renderOrchestratorWide(state, safeCols, spinnerFrame)
    : renderPlanWide(state, safeCols, spinnerFrame);
}

/**
 * Render the responsive vertical hierarchy tree.
 * Automatically switches from multi-column wide layout (`cols >= 90`) to a clean
 * indented vertical tree (`cols < 90`) with zero broken borders or line overflow.
 */
export function renderHierarchyTree(
  state: HierarchyTreeViewState,
  cols: number,
  spinnerFrame = 0,
): RenderedTreeLine[] {
  return renderHierarchyTreeWithHitMap(state, cols, spinnerFrame).lines;
}
