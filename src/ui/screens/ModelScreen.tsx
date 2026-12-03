import React, { useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import {
  getActiveModel,
  getAllSelectedModels,
  type ModelRef,
  type OrthogonalisConfig,
} from '../../core/config.js';
import { getProviderEmblem } from '../../core/providers.js';
import { HeaderBar } from '../components/HeaderBar.js';
import { THEME } from '../theme.js';

export interface ModelScreenProps {
  config: OrthogonalisConfig;
  termCols: number;
  termRows: number;
  onSelectModel: (model: ModelRef) => void;
  onOpenConfigure: () => void;
  onCancel: () => void;
}

export const ModelScreen: React.FC<ModelScreenProps> = ({
  config,
  termCols,
  termRows,
  onSelectModel,
  onOpenConfigure,
  onCancel,
}) => {
  const models = useMemo(() => getAllSelectedModels(config), [config]);
  const active = useMemo(() => getActiveModel(config), [config]);

  const initialIdx = useMemo(() => {
    if (!active) return 0;
    const found = models.findIndex((m) => m.key === active.key);
    return found >= 0 ? found : 0;
  }, [active, models]);

  const [cursor, setCursor] = useState(initialIdx);

  useEffect(() => {
    if (cursor >= models.length) {
      setCursor(Math.max(0, models.length - 1));
    }
  }, [cursor, models.length]);

  useInput(
    (input, key) => {
      if (key.escape) {
        onCancel();
        return;
      }

      if (input.toLowerCase() === 'c') {
        onOpenConfigure();
        return;
      }

      if (models.length === 0) {
        if (key.return) {
          onOpenConfigure();
        }
        return;
      }

      if (key.upArrow) {
        setCursor((c) => Math.max(0, c - 1));
        return;
      }

      if (key.downArrow) {
        setCursor((c) => Math.min(models.length - 1, c + 1));
        return;
      }

      if (key.return) {
        const chosen = models[cursor];
        if (chosen) {
          onSelectModel(chosen);
        }
      }
    },
    { isActive: true },
  );

  const safeCols = Math.max(40, termCols);
  const rule = '─'.repeat(safeCols);
  const listWindow = Math.max(5, termRows - 11);
  const halfWin = Math.floor(listWindow / 2);
  const winStart = Math.max(
    0,
    Math.min(Math.max(0, models.length - listWindow), cursor - halfWin),
  );
  const visible = models.slice(winStart, winStart + listWindow);

  return (
    <Box flexDirection="column" width={safeCols} height={Math.max(10, termRows - 1)}>
      <HeaderBar
        rightLabel={`models · ${models.length} selected`}
        width={safeCols}
      />

      <Box flexGrow={1} flexDirection="column" paddingX={2} paddingY={1} gap={1}>
        {models.length === 0 ? (
          <Box flexDirection="column" gap={1}>
            <Text color={THEME.inkPrimary} bold>
              No models configured yet
            </Text>
            <Text color={THEME.inkSecondary}>
              Run /configure to add a provider and multi-select models for this list.
            </Text>
            <Text color={THEME.accent}>
              Press Enter or c to open /configure, or Esc to return.
            </Text>
          </Box>
        ) : (
          <Box flexDirection="column" gap={1}>
            <Box flexDirection="column">
              <Text color={THEME.inkPrimary} bold>
                Switch Active Model
              </Text>
              <Text color={THEME.inkSecondary}>
                Showing the {models.length} model{models.length === 1 ? '' : 's'} selected in /configure.
              </Text>
            </Box>

            <Box flexDirection="column">
              {winStart > 0 ? (
                <Text color={THEME.inkMuted}>  ▲ {winStart} more above</Text>
              ) : null}

              {visible.map((model, idx) => {
                const absIdx = winStart + idx;
                const focused = absIdx === cursor;
                const isActive = active?.key === model.key;
                const providerCfg = config.providers.find((p) => p.id === model.providerId);
                const emblem = getProviderEmblem(providerCfg?.kind ?? 'custom');
                return (
                  <Box key={model.key} justifyContent="space-between" width={safeCols - 4}>
                    <Box gap={1}>
                      <Text color={focused ? THEME.accent : THEME.inkMuted}>
                        {focused ? '›' : ' '}
                      </Text>
                      <Text color={isActive ? THEME.ok : THEME.inkMuted}>
                        {isActive ? '●' : '○'}
                      </Text>
                      <Text color={focused ? THEME.accent : THEME.inkPrimary} bold={focused || isActive}>
                        {model.modelId}
                      </Text>
                    </Box>
                    <Box gap={1}>
                      <Text color={emblem.color}>{emblem.icon}</Text>
                      <Text color={THEME.inkMuted}>{model.providerName}</Text>
                    </Box>
                  </Box>
                );
              })}

              {winStart + visible.length < models.length ? (
                <Text color={THEME.inkMuted}>
                  {'  ▼ '}
                  {models.length - (winStart + visible.length)} more below
                </Text>
              ) : null}
            </Box>
          </Box>
        )}
      </Box>

      <Text color={THEME.inkSubtle}>{rule}</Text>
      <Box justifyContent="space-between" width={safeCols} paddingX={1}>
        <Text color={THEME.inkMuted}>
          {models.length === 0
            ? 'Enter / c: open /configure · Esc: back'
            : '↑/↓: choose · Enter: switch model · c: /configure · Esc: cancel'}
        </Text>
        <Text color={THEME.inkSecondary}>/model</Text>
      </Box>
    </Box>
  );
};
