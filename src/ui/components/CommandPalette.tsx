import React from 'react';
import { Box, Text } from 'ink';
import type { SlashCommandItem } from '../../core/commands.js';
import { formatFileSize, getFileGlyph, type WorkspaceFile } from '../../core/files.js';
import { THEME } from '../theme.js';

export type PaletteMode = 'slash' | 'file';

export interface CommandPaletteProps {
  mode: PaletteMode;
  query: string;
  selectedIndex: number;
  width: number;
  maxRows?: number;
  slashItems?: SlashCommandItem[];
  fileItems?: WorkspaceFile[];
}

function truncateText(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return text.slice(0, maxLen - 1) + '…';
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  mode,
  query,
  selectedIndex,
  width,
  maxRows = 6,
  slashItems = [],
  fileItems = [],
}) => {
  const safeWidth = Math.max(44, width);
  const panelWidth = safeWidth - 2;
  const innerWidth = panelWidth - 4; // "│ " + content + " │"

  const totalCount = mode === 'slash' ? slashItems.length : fileItems.length;
  const clampedIdx = totalCount > 0 ? Math.max(0, Math.min(totalCount - 1, selectedIndex)) : 0;

  const visibleLimit = Math.max(3, maxRows);
  const half = Math.floor(visibleLimit / 2);
  const winStart = Math.max(
    0,
    Math.min(Math.max(0, totalCount - visibleLimit), clampedIdx - half),
  );
  const winEnd = Math.min(totalCount, winStart + visibleLimit);

  const countBadge = totalCount > 0 ? `${clampedIdx + 1} / ${totalCount}` : '0 / 0';
  const titleBadge =
    mode === 'slash'
      ? `❖ COMMANDS${query ? ` · /${truncateText(query, 18)}` : ''}`
      : `◈ FILES${query ? ` · @${truncateText(query, 20)}` : ''}`;

  const topDashCount = Math.max(
    2,
    panelWidth - 4 - titleBadge.length - countBadge.length - 4,
  );

  const footerLegend =
    mode === 'slash'
      ? '↑/↓ navigate · Tab complete · Enter run · Esc dismiss'
      : '↑/↓ navigate · Tab/Enter mention · Esc dismiss';
  const clippedLegend = truncateText(footerLegend, Math.max(10, panelWidth - 7));
  const bottomDashCount = Math.max(1, panelWidth - 4 - clippedLegend.length - 2);

  return (
    <Box flexDirection="column" width={safeWidth} paddingX={1}>
      {/* Top architectural border */}
      <Box width={panelWidth}>
        <Text color={THEME.inkSubtle}>┌─ </Text>
        <Text color={THEME.accent} bold>
          {titleBadge}
        </Text>
        <Text color={THEME.inkSubtle}> {'─'.repeat(topDashCount)} </Text>
        <Text color={THEME.inkSecondary}>{countBadge}</Text>
        <Text color={THEME.inkSubtle}> ─┐</Text>
      </Box>

      {/* Scroll-up indicator */}
      {winStart > 0 ? (
        <Box width={panelWidth}>
          <Text color={THEME.inkSubtle}>│ </Text>
          <Box width={innerWidth}>
            <Text color={THEME.inkMuted}>{`  ▲ ${winStart} more above`}</Text>
          </Box>
          <Text color={THEME.inkSubtle}> │</Text>
        </Box>
      ) : null}

      {/* Empty state */}
      {totalCount === 0 ? (
        <Box width={panelWidth}>
          <Text color={THEME.inkSubtle}>│ </Text>
          <Box width={innerWidth}>
            <Text color={THEME.inkMuted}>
              {mode === 'slash'
                ? `No commands matching "/${query}"`
                : `No workspace files matching "@${query}"`}
            </Text>
          </Box>
          <Text color={THEME.inkSubtle}> │</Text>
        </Box>
      ) : null}

      {/* Slash command rows */}
      {mode === 'slash' &&
        (() => {
          const visibleSlash = slashItems.slice(winStart, winEnd);
          const maxCmdWidth = visibleSlash.reduce(
            (max, c) => Math.max(max, c.name.length + 2),
            13,
          );
          const nameColW = Math.min(
            maxCmdWidth,
            Math.max(14, Math.floor(innerWidth * 0.34)),
          );
          const catColW = 8;
          return visibleSlash.map((cmd, idx) => {
            const absIdx = winStart + idx;
            const focused = absIdx === clampedIdx;
            const cmdName = truncateText(`/${cmd.name}`, nameColW - 1);
            const aliasBadge = cmd.matchedAlias ? ` (for /${cmd.matchedAlias})` : '';
            const argsText = cmd.argsHint ? ` ${cmd.argsHint}` : '';
            const descMaxW = Math.max(8, innerWidth - 2 - nameColW - catColW);
            const descFull = truncateText(
              `${cmd.description}${argsText}`,
              Math.max(6, descMaxW - aliasBadge.length),
            );

            return (
              <Box key={cmd.name} width={panelWidth}>
                <Text color={THEME.inkSubtle}>│ </Text>
                <Box width={innerWidth} overflow="hidden">
                  <Box width={2} flexShrink={0}>
                    <Text color={focused ? THEME.accent : THEME.inkSubtle}>
                      {focused ? '▎ ' : '  '}
                    </Text>
                  </Box>
                  <Box width={nameColW} flexShrink={0} overflow="hidden">
                    <Text
                      color={focused ? THEME.accentBright : THEME.inkPrimary}
                      bold={focused}
                      wrap="truncate"
                    >
                      {cmdName}
                    </Text>
                  </Box>
                  <Box width={catColW} flexShrink={0} overflow="hidden">
                    <Text color={cmd.accentColor} bold={focused} wrap="truncate">
                      {cmd.category}
                    </Text>
                  </Box>
                  <Box flexGrow={1} overflow="hidden">
                    <Text color={focused ? THEME.inkPrimary : THEME.inkSecondary} wrap="truncate">
                      {descFull}
                      {aliasBadge ? (
                        <Text color={THEME.accent}>{aliasBadge}</Text>
                      ) : null}
                    </Text>
                  </Box>
                </Box>
                <Text color={THEME.inkSubtle}> │</Text>
              </Box>
            );
          });
        })()}

      {/* File mention rows */}
      {mode === 'file' &&
        fileItems.slice(winStart, winEnd).map((file, idx) => {
          const absIdx = winStart + idx;
          const focused = absIdx === clampedIdx;
          const glyph = getFileGlyph(file.ext);
          const sizeLabel = formatFileSize(file.sizeBytes);
          const pathMaxW = Math.max(14, innerWidth - 6 - sizeLabel.length - 1);
          const fullLabel = `${file.dir}${file.name}`;
          const clippedFull = truncateText(fullLabel, pathMaxW);
          const slashIdx = clippedFull.lastIndexOf('/');
          const dirPart = slashIdx >= 0 ? clippedFull.slice(0, slashIdx + 1) : '';
          const filePart = slashIdx >= 0 ? clippedFull.slice(slashIdx + 1) : clippedFull;

          return (
            <Box key={file.relPath} width={panelWidth}>
              <Text color={THEME.inkSubtle}>│ </Text>
              <Box width={innerWidth} justifyContent="space-between">
                <Box>
                  <Text color={focused ? THEME.accent : THEME.inkSubtle}>
                    {focused ? '▎ ' : '  '}
                  </Text>
                  <Text color={glyph.color}>{glyph.icon} </Text>
                  {dirPart ? <Text color={THEME.inkMuted}>{dirPart}</Text> : null}
                  <Text
                    color={focused ? THEME.accentBright : THEME.inkPrimary}
                    bold={focused}
                  >
                    {filePart}
                  </Text>
                </Box>
                <Text color={THEME.inkMuted}>{sizeLabel}</Text>
              </Box>
              <Text color={THEME.inkSubtle}> │</Text>
            </Box>
          );
        })}

      {/* Scroll-down indicator */}
      {winEnd < totalCount ? (
        <Box width={panelWidth}>
          <Text color={THEME.inkSubtle}>│ </Text>
          <Box width={innerWidth}>
            <Text color={THEME.inkMuted}>{`  ▼ ${totalCount - winEnd} more below`}</Text>
          </Box>
          <Text color={THEME.inkSubtle}> │</Text>
        </Box>
      ) : null}

      {/* Bottom architectural border */}
      <Box width={panelWidth}>
        <Text color={THEME.inkSubtle}>└─ </Text>
        <Text color={THEME.inkMuted}>{clippedLegend}</Text>
        <Text color={THEME.inkSubtle}> {'─'.repeat(bottomDashCount)}┘</Text>
      </Box>
    </Box>
  );
};
