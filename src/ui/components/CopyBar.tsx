import React, { useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import {
  type CodeBlockItem,
  DEFAULT_RESPONSE_FILENAME,
  sanitizeLangExtension,
} from '../../core/clipboard.js';
import { THEME } from '../theme.js';

export interface CopyBarSelection {
  text: string;
  filename: string;
  mode: 'copy' | 'write' | 'always';
  blockIndex?: number;
}

export interface CopyBarProps {
  fullText: string;
  codeBlocks: CodeBlockItem[];
  messageAge: number;
  width: number;
  onExecute: (selection: CopyBarSelection) => Promise<void>;
  onCancel: () => void;
}

const MAX_VISIBLE_ITEMS = 6;

function truncateLine(text: string, maxLen: number): string {
  if (maxLen <= 1) return '';
  const single = text.replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return single.slice(0, maxLen - 1) + '…';
}

function countLines(text: string): number {
  if (!text) return 0;
  let n = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) n++;
  }
  return n;
}

interface CopyOption {
  id: string;
  label: string;
  meta: string;
  text: string;
  filename: string;
  blockIndex?: number;
  isAlways?: boolean;
}

export const CopyBar: React.FC<CopyBarProps> = ({
  fullText,
  codeBlocks,
  messageAge,
  width,
  onExecute,
  onCancel,
}) => {
  const [cursor, setCursor] = useState(0);
  const [busy, setBusy] = useState(false);

  const options = useMemo<CopyOption[]>(() => {
    const totalLines = countLines(fullText);
    const items: CopyOption[] = [
      {
        id: 'full',
        label: 'Full response',
        meta: `${fullText.length}c, ${totalLines}L`,
        text: fullText,
        filename: DEFAULT_RESPONSE_FILENAME,
      },
      ...codeBlocks.map((b, i) => {
        const langPart = b.lang ? `${b.lang}, ` : '';
        return {
          id: `block-${i}`,
          label: b.previewLine,
          meta: `${langPart}${b.lineCount}L`,
          text: b.code,
          filename: `copy${sanitizeLangExtension(b.lang)}`,
          blockIndex: i,
        };
      }),
      {
        id: 'always',
        label: 'Always copy full response',
        meta: 'remember choice',
        text: fullText,
        filename: DEFAULT_RESPONSE_FILENAME,
        isAlways: true,
      },
    ];
    return items;
  }, [codeBlocks, fullText]);

  const dispatchOption = (idx: number, mode: 'copy' | 'write') => {
    const opt = options[idx];
    if (!opt || busy) return;
    setBusy(true);
    void onExecute({
      text: opt.text,
      filename: opt.filename,
      mode: opt.isAlways && mode === 'copy' ? 'always' : mode,
      blockIndex: opt.blockIndex,
    }).catch(() => {
      setBusy(false);
    });
  };

  useInput(
    (input, key) => {
      if (busy) return;

      if (key.escape) {
        onCancel();
        return;
      }
      if (key.upArrow || input.toLowerCase() === 'k') {
        setCursor((i) => Math.max(0, i - 1));
        return;
      }
      if (key.downArrow || input.toLowerCase() === 'j') {
        setCursor((i) => Math.min(options.length - 1, i + 1));
        return;
      }
      if (input.toLowerCase() === 'w') {
        dispatchOption(cursor, 'write');
        return;
      }
      if (/^[1-9]$/.test(input)) {
        const idx = Number.parseInt(input, 10) - 1;
        if (idx >= 0 && idx < options.length) {
          setCursor(idx);
        }
        return;
      }
      if (key.return) {
        dispatchOption(cursor, 'copy');
      }
    },
    { isActive: true },
  );

  const safeWidth = Math.max(44, width);
  const panelWidth = safeWidth - 2;
  const innerWidth = Math.max(20, panelWidth - 4);
  const headerTitle = '◈ COPY · Select content';
  const ageTag = messageAge > 0 ? `#${messageAge + 1} · ${codeBlocks.length} blocks` : `${codeBlocks.length} blocks`;
  const dashes = Math.max(2, panelWidth - 4 - headerTitle.length - ageTag.length - 4);

  const half = Math.floor(MAX_VISIBLE_ITEMS / 2);
  const start = Math.max(0, Math.min(cursor - half, Math.max(0, options.length - MAX_VISIBLE_ITEMS)));
  const visible = options.slice(start, start + MAX_VISIBLE_ITEMS);

  return (
    <Box flexDirection="column" paddingX={1} width={safeWidth}>
      <Text>
        <Text color={THEME.inkSubtle}>┌─ </Text>
        <Text color={THEME.accent} bold>
          {headerTitle}
        </Text>
        <Text color={THEME.inkSubtle}>{` ${'─'.repeat(dashes)} `}</Text>
        <Text color={THEME.inkSecondary}>{ageTag}</Text>
        <Text color={THEME.inkSubtle}> ─┐</Text>
      </Text>

      {visible.map((opt, offset) => {
        const absIdx = start + offset;
        const isSel = absIdx === cursor;
        const prefix = isSel ? `▸ ${absIdx < 9 ? `${absIdx + 1}. ` : '·  '}` : `  ${absIdx < 9 ? `${absIdx + 1}. ` : '·  '}`;
        const labelMax = Math.max(10, innerWidth - prefix.length - opt.meta.length - 2);
        return (
          <Box key={opt.id} justifyContent="space-between" width={panelWidth}>
            <Box>
              <Text color={THEME.inkSubtle}>│ </Text>
              <Text color={isSel ? THEME.accent : THEME.inkMuted} bold={isSel}>
                {prefix}
              </Text>
              <Text color={isSel ? THEME.inkPrimary : THEME.inkSecondary} bold={isSel}>
                {truncateLine(opt.label, labelMax)}
              </Text>
            </Box>
            <Box>
              <Text color={THEME.inkMuted}>{opt.meta}</Text>
              <Text color={THEME.inkSubtle}> │</Text>
            </Box>
          </Box>
        );
      })}

      <Box justifyContent="space-between" width={panelWidth}>
        <Box>
          <Text color={THEME.inkSubtle}>│ </Text>
          <Text color={THEME.inkMuted}>
            {truncateLine('↑/↓ pick · Enter copy · w write temp file · Esc cancel', innerWidth)}
          </Text>
        </Box>
        <Text color={THEME.inkSubtle}> │</Text>
      </Box>

      <Text color={THEME.inkSubtle}>{'└' + '─'.repeat(Math.max(2, panelWidth - 2)) + '┘'}</Text>
    </Box>
  );
};
