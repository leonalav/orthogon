import React, { useEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { EFFORT_META, type EffortLevel } from '../../core/effort.js';
import { getProviderEmblem, type ProviderKind } from '../../core/providers.js';
import { THEME } from '../theme.js';
import { RainbowText } from './RainbowText.js';

export interface EffortBarProps {
  supportedEfforts: readonly EffortLevel[];
  currentEffort: EffortLevel;
  width: number;
  providerKind?: ProviderKind | null;
  modelLabel?: string | null;
  onApply: (effort: EffortLevel) => void;
  onCancel: () => void;
}

function truncateText(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return text.slice(0, maxLen - 1) + '…';
}

export interface SliderLayout {
  panelWidth: number;
  innerWidth: number;
  segLen: number;
  trackStart: number;
  labelPlacements: Array<{
    level: EffortLevel;
    text: string;
    startCol: number;
  }>;
}

export function computeSliderLayout(
  supportedEfforts: readonly EffortLevel[],
  width: number,
): SliderLayout {
  const safeWidth = Math.max(44, width);
  const panelWidth = safeWidth - 2;
  const innerWidth = panelWidth - 4;
  const n = Math.max(1, supportedEfforts.length);

  const segLen =
    n === 1
      ? 0
      : Math.max(4, Math.min(18, Math.floor((innerWidth - 10) / (n - 1)) - 1));
  const trackLen = n + (n - 1) * segLen;
  const trackStart = Math.max(2, Math.floor((innerWidth - trackLen) / 2));

  const placements: SliderLayout['labelPlacements'] = [];
  let minAllowed = 0;

  for (let i = 0; i < n; i++) {
    const level = supportedEfforts[i];
    const text = EFFORT_META[level].shortLabel;
    const nodeCol = trackStart + i * (segLen + 1);
    const idealStart = nodeCol - Math.floor(text.length / 2);
    const clampedStart = Math.max(
      minAllowed,
      Math.min(innerWidth - text.length, idealStart),
    );
    placements.push({ level, text, startCol: clampedStart });
    minAllowed = clampedStart + text.length + 1;
  }

  return {
    panelWidth,
    innerWidth,
    segLen,
    trackStart,
    labelPlacements: placements,
  };
}

export const EffortBar: React.FC<EffortBarProps> = ({
  supportedEfforts,
  currentEffort,
  width,
  providerKind,
  modelLabel,
  onApply,
  onCancel,
}) => {
  const initialIdx = Math.max(0, supportedEfforts.indexOf(currentEffort));
  const [idx, setIdx] = useState(initialIdx);

  useEffect(() => {
    const nextIdx = supportedEfforts.indexOf(currentEffort);
    setIdx(nextIdx >= 0 ? nextIdx : 0);
  }, [currentEffort, supportedEfforts]);

  useInput(
    (input, key) => {
      if (key.escape) {
        onCancel();
        return;
      }

      if (key.return) {
        const chosen = supportedEfforts[idx] ?? supportedEfforts[0];
        if (chosen) onApply(chosen);
        return;
      }

      if (key.leftArrow || input.toLowerCase() === 'h') {
        setIdx((i) => Math.max(0, i - 1));
        return;
      }

      if (key.rightArrow || input.toLowerCase() === 'l') {
        setIdx((i) => Math.min(supportedEfforts.length - 1, i + 1));
        return;
      }

      if (/^[1-7]$/.test(input)) {
        const numIdx = Number.parseInt(input, 10) - 1;
        if (numIdx >= 0 && numIdx < supportedEfforts.length) {
          setIdx(numIdx);
        }
      }
    },
    { isActive: true },
  );

  const layout = computeSliderLayout(supportedEfforts, width);
  const activeLevel = supportedEfforts[idx] ?? supportedEfforts[0] ?? 'auto';
  const activeMeta = EFFORT_META[activeLevel];
  const emblem = providerKind ? getProviderEmblem(providerKind) : null;

  const contextTag = modelLabel
    ? truncateText(modelLabel, 24)
    : 'Default Provider';
  const tierTag = `(${supportedEfforts.length} tiers)`;
  const rightBadge = activeMeta.label;
  const headerLeftLen =
    9 + (emblem ? 2 : 0) + contextTag.length + 1 + tierTag.length;
  const topDashCount = Math.max(
    2,
    layout.panelWidth - 4 - headerLeftLen - rightBadge.length - 4,
  );

  const legend = `←/→ slide · 1-${supportedEfforts.length} jump · Enter apply · Esc cancel`;
  const clippedLegend = truncateText(legend, Math.max(12, layout.panelWidth - 7));
  const bottomDashCount = Math.max(
    1,
    layout.panelWidth - 4 - clippedLegend.length - 2,
  );

  // Build label row segments with exact spacing
  const labelSegments: Array<{ text: string; color: string; bold: boolean }> = [];
  let cursorCol = 0;
  for (const p of layout.labelPlacements) {
    if (p.startCol > cursorCol) {
      labelSegments.push({
        text: ' '.repeat(p.startCol - cursorCol),
        color: THEME.inkMuted,
        bold: false,
      });
    }
    const isSel = p.level === activeLevel;
    labelSegments.push({
      text: p.text,
      color: isSel ? EFFORT_META[p.level].color : THEME.inkMuted,
      bold: isSel,
    });
    cursorCol = p.startCol + p.text.length;
  }
  if (cursorCol < layout.innerWidth) {
    labelSegments.push({
      text: ' '.repeat(layout.innerWidth - cursorCol),
      color: THEME.inkMuted,
      bold: false,
    });
  }

  const descPrefix = `${activeMeta.label}: `;
  const descBody = truncateText(
    activeMeta.description,
    Math.max(0, layout.innerWidth - descPrefix.length),
  );
  const descPad = Math.max(0, layout.innerWidth - descPrefix.length - descBody.length);

  return (
    <Box flexDirection="column" width={Math.max(44, width)} paddingX={1}>
      {/* Top border */}
      <Box width={layout.panelWidth}>
        <Text color={THEME.inkSubtle}>┌─ </Text>
        <Text color={THEME.accent} bold>
          ◈ EFFORT ·{' '}
        </Text>
        {emblem ? <Text color={emblem.color}>{emblem.icon} </Text> : null}
        <Text color={THEME.inkPrimary} bold>
          {contextTag}
        </Text>
        <Text color={THEME.inkMuted}>{` ${tierTag}`}</Text>
        <Text color={THEME.inkSubtle}>{` ${'─'.repeat(topDashCount)} `}</Text>
        {activeLevel === 'ultra' ? (
          <RainbowText text={rightBadge} bold />
        ) : (
          <Text color={activeMeta.color} bold>
            {rightBadge}
          </Text>
        )}
        <Text color={THEME.inkSubtle}> ─┐</Text>
      </Box>

      {/* Slider track row */}
      <Box width={layout.panelWidth}>
        <Text color={THEME.inkSubtle}>│ </Text>
        <Box width={layout.innerWidth}>
          <Text>{' '.repeat(layout.trackStart)}</Text>
          {supportedEfforts.map((level, i) => {
            const isSelected = i === idx;
            const isFilled = i < idx;
            const nodeGlyph = isSelected ? '◆' : isFilled ? '●' : '○';
            const nodeColor = isSelected
              ? activeMeta.color
              : isFilled
                ? THEME.accent
                : THEME.inkMuted;
            const segFilled = i < idx;
            return (
              <React.Fragment key={level}>
                <Text color={nodeColor} bold={isSelected}>
                  {nodeGlyph}
                </Text>
                {i < supportedEfforts.length - 1 ? (
                  <Text color={segFilled ? activeMeta.color : THEME.inkSubtle}>
                    {(segFilled ? '━' : '─').repeat(layout.segLen)}
                  </Text>
                ) : null}
              </React.Fragment>
            );
          })}
        </Box>
        <Text color={THEME.inkSubtle}> │</Text>
      </Box>

      {/* Aligned tick labels row */}
      <Box width={layout.panelWidth}>
        <Text color={THEME.inkSubtle}>│ </Text>
        <Box width={layout.innerWidth}>
          {labelSegments.map((seg, i) =>
            seg.text === 'Ultra' ? (
              <RainbowText key={i} text={seg.text} bold={seg.bold} />
            ) : (
              <Text key={i} color={seg.color} bold={seg.bold}>
                {seg.text}
              </Text>
            ),
          )}
        </Box>
        <Text color={THEME.inkSubtle}> │</Text>
      </Box>

      {/* Description row */}
      <Box width={layout.panelWidth}>
        <Text color={THEME.inkSubtle}>│ </Text>
        <Box width={layout.innerWidth}>
          {activeLevel === 'ultra' ? (
            <Box>
              <RainbowText text="Ultra" bold />
              <Text color={THEME.inkSecondary}>{`: ${descBody}${' '.repeat(descPad)}`}</Text>
            </Box>
          ) : (
            <Text color={THEME.inkSecondary}>{`${descPrefix}${descBody}${' '.repeat(descPad)}`}</Text>
          )}
        </Box>
        <Text color={THEME.inkSubtle}> │</Text>
      </Box>

      {/* Bottom border */}
      <Box width={layout.panelWidth}>
        <Text color={THEME.inkSubtle}>└─ </Text>
        <Text color={THEME.inkMuted}>{clippedLegend}</Text>
        <Text color={THEME.inkSubtle}>{` ${'─'.repeat(bottomDashCount)}┘`}</Text>
      </Box>
    </Box>
  );
};
