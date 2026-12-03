import React from 'react';
import { Box, Text } from 'ink';
import { THEME } from '../theme.js';

export type InlineToken =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'bold'; children: InlineToken[] }
  | { type: 'italic'; children: InlineToken[] }
  | { type: 'bold_italic'; children: InlineToken[] }
  | { type: 'strike'; children: InlineToken[] }
  | { type: 'link'; label: string; url: string };

export type MarkdownBlock =
  | { type: 'blank' }
  | { type: 'hr' }
  | { type: 'heading'; level: number; tokens: InlineToken[] }
  | { type: 'code'; lang: string; lines: string[] }
  | { type: 'blockquote'; tokens: InlineToken[] }
  | { type: 'bullet'; indent: number; tokens: InlineToken[] }
  | { type: 'ordered'; indent: number; marker: string; tokens: InlineToken[] }
  | { type: 'table'; headers: InlineToken[][]; rows: InlineToken[][][] }
  | { type: 'paragraph'; tokens: InlineToken[] };

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9]/.test(ch));
}

function findClosingDelimiter(
  text: string,
  from: number,
  delim: string,
  wordBoundary = false,
): number {
  let pos = from;
  while (pos < text.length) {
    const idx = text.indexOf(delim, pos);
    if (idx < 0) return -1;
    if (idx === from) {
      pos = idx + delim.length;
      continue;
    }
    if (wordBoundary) {
      const after = text[idx + delim.length];
      const before = text[idx - 1];
      if (!before || /\s/.test(before) || isWordChar(after)) {
        pos = idx + delim.length;
        continue;
      }
    }
    return idx;
  }
  return -1;
}

/** Parse inline Markdown spans (code, bold, italic, bold+italic, strike, links). */
export function parseInlineTokens(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let plain = '';
  let i = 0;

  const flushPlain = () => {
    if (plain) {
      tokens.push({ type: 'text', text: plain });
      plain = '';
    }
  };

  while (i < text.length) {
    const ch = text[i];

    // Escaped punctuation (e.g. \* or \`)
    if (ch === '\\' && i + 1 < text.length && /[*_`~[\]\\]/.test(text[i + 1])) {
      plain += text[i + 1];
      i += 2;
      continue;
    }

    // Inline code span
    if (ch === '`') {
      const close = text.indexOf('`', i + 1);
      if (close > i + 1) {
        flushPlain();
        tokens.push({ type: 'code', text: text.slice(i + 1, close) });
        i = close + 1;
        continue;
      }
    }

    // Link [label](url)
    if (ch === '[') {
      const closeBracket = text.indexOf(']', i + 1);
      if (closeBracket > i + 1 && text[closeBracket + 1] === '(') {
        const closeParen = text.indexOf(')', closeBracket + 2);
        if (closeParen > closeBracket + 2) {
          flushPlain();
          tokens.push({
            type: 'link',
            label: text.slice(i + 1, closeBracket),
            url: text.slice(closeBracket + 2, closeParen),
          });
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Bold + italic ***...*** or ___...___
    if (text.startsWith('***', i) || text.startsWith('___', i)) {
      const delim = text.slice(i, i + 3);
      const close = findClosingDelimiter(text, i + 3, delim);
      if (close > i + 3) {
        flushPlain();
        tokens.push({
          type: 'bold_italic',
          children: parseInlineTokens(text.slice(i + 3, close)),
        });
        i = close + 3;
        continue;
      }
    }

    // Bold **...** or __...__
    if (text.startsWith('**', i) || text.startsWith('__', i)) {
      const delim = text.slice(i, i + 2);
      const close = findClosingDelimiter(text, i + 2, delim, delim === '__');
      if (close > i + 2) {
        flushPlain();
        tokens.push({
          type: 'bold',
          children: parseInlineTokens(text.slice(i + 2, close)),
        });
        i = close + 2;
        continue;
      }
    }

    // Strikethrough ~~...~~
    if (text.startsWith('~~', i)) {
      const close = findClosingDelimiter(text, i + 2, '~~');
      if (close > i + 2) {
        flushPlain();
        tokens.push({
          type: 'strike',
          children: parseInlineTokens(text.slice(i + 2, close)),
        });
        i = close + 2;
        continue;
      }
    }

    // Italic *...* or _..._ (word-boundary guarded for '_' so snake_case_ids stay intact)
    if (ch === '*' || ch === '_') {
      const isUnderscore = ch === '_';
      const prev = i > 0 ? text[i - 1] : undefined;
      const next = text[i + 1];
      const canOpen = next && !/\s/.test(next) && (!isUnderscore || !isWordChar(prev));
      if (canOpen) {
        const close = findClosingDelimiter(text, i + 1, ch, isUnderscore);
        if (close > i + 1) {
          flushPlain();
          tokens.push({
            type: 'italic',
            children: parseInlineTokens(text.slice(i + 1, close)),
          });
          i = close + 1;
          continue;
        }
      }
    }

    plain += ch;
    i++;
  }

  flushPlain();
  return tokens;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((c) => c.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

/** Parse Markdown text into structured blocks (handles unclosed fences mid-stream). */
export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      if (blocks.length > 0 && blocks[blocks.length - 1].type !== 'blank') {
        blocks.push({ type: 'blank' });
      }
      i++;
      continue;
    }

    // Fenced code block
    const fenceMatch = trimmed.match(/^```([A-Za-z0-9_+-]*)/);
    if (fenceMatch) {
      const lang = fenceMatch[1] ?? '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length && lines[i].trim().startsWith('```')) {
        i++;
      }
      blocks.push({ type: 'code', lang, lines: codeLines });
      continue;
    }

    // Horizontal rule
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    // Heading
    const headMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headMatch) {
      blocks.push({
        type: 'heading',
        level: headMatch[1].length,
        tokens: parseInlineTokens(headMatch[2].trim()),
      });
      i++;
      continue;
    }

    // Pipe table (header + separator + rows)
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(trimmed).map(parseInlineTokens);
      i += 2;
      const rows: InlineToken[][][] = [];
      while (i < lines.length && lines[i].trim().includes('|')) {
        rows.push(splitTableRow(lines[i]).map(parseInlineTokens));
        i++;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    // Blockquote
    const quoteMatch = line.match(/^\s*>\s?(.*)$/);
    if (quoteMatch) {
      blocks.push({
        type: 'blockquote',
        tokens: parseInlineTokens(quoteMatch[1]),
      });
      i++;
      continue;
    }

    // Bullet list
    const bulletMatch = line.match(/^(\s*)[-*+]\s+(.+)$/);
    if (bulletMatch) {
      blocks.push({
        type: 'bullet',
        indent: Math.floor(bulletMatch[1].length / 2),
        tokens: parseInlineTokens(bulletMatch[2]),
      });
      i++;
      continue;
    }

    // Ordered list
    const orderedMatch = line.match(/^(\s*)(\d+\.)\s+(.+)$/);
    if (orderedMatch) {
      blocks.push({
        type: 'ordered',
        indent: Math.floor(orderedMatch[1].length / 2),
        marker: orderedMatch[2],
        tokens: parseInlineTokens(orderedMatch[3]),
      });
      i++;
      continue;
    }

    // Paragraph (coalesce contiguous plain lines)
    const paraLines: string[] = [line];
    i++;
    while (i < lines.length) {
      const next = lines[i];
      const nextTrimmed = next.trim();
      if (
        !nextTrimmed ||
        nextTrimmed.startsWith('```') ||
        /^(?:-{3,}|\*{3,}|_{3,})$/.test(nextTrimmed) ||
        /^#{1,6}\s+/.test(nextTrimmed) ||
        /^\s*>\s?/.test(next) ||
        /^\s*[-*+]\s+/.test(next) ||
        /^\s*\d+\.\s+/.test(next) ||
        (nextTrimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(next);
      i++;
    }
    blocks.push({
      type: 'paragraph',
      tokens: parseInlineTokens(paraLines.join('\n')),
    });
  }

  while (blocks.length > 0 && blocks[blocks.length - 1].type === 'blank') {
    blocks.pop();
  }
  return blocks;
}

const renderInlineTokens = (
  tokens: InlineToken[],
  keyPrefix: string,
  inheritedColor?: string,
  inheritedBold = false,
  inheritedItalic = false,
): React.ReactNode[] =>
  tokens.map((tok, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (tok.type) {
      case 'text':
        return (
          <Text
            key={key}
            color={inheritedColor ?? THEME.inkPrimary}
            bold={inheritedBold}
            italic={inheritedItalic}
          >
            {tok.text}
          </Text>
        );
      case 'code':
        return (
          <Text key={key} color={THEME.accentBright} bold={inheritedBold}>
            {tok.text}
          </Text>
        );
      case 'bold':
        return (
          <React.Fragment key={key}>
            {renderInlineTokens(
              tok.children,
              key,
              inheritedColor ?? '#F8FAFC',
              true,
              inheritedItalic,
            )}
          </React.Fragment>
        );
      case 'italic':
        return (
          <React.Fragment key={key}>
            {renderInlineTokens(
              tok.children,
              key,
              inheritedColor ?? THEME.inkPrimary,
              inheritedBold,
              true,
            )}
          </React.Fragment>
        );
      case 'bold_italic':
        return (
          <React.Fragment key={key}>
            {renderInlineTokens(
              tok.children,
              key,
              inheritedColor ?? '#F8FAFC',
              true,
              true,
            )}
          </React.Fragment>
        );
      case 'strike':
        return (
          <Text key={key} color={THEME.inkMuted} strikethrough>
            {renderInlineTokens(tok.children, key, THEME.inkMuted)}
          </Text>
        );
      case 'link':
        return (
          <Text key={key} color={THEME.accent} underline>
            {tok.label}
          </Text>
        );
    }
  });

function plainTextLength(tokens: InlineToken[]): number {
  let len = 0;
  for (const t of tokens) {
    if (t.type === 'text' || t.type === 'code') len += t.text.length;
    else if (t.type === 'link') len += t.label.length;
    else len += plainTextLength(t.children);
  }
  return len;
}

export interface MarkdownTextProps {
  text: string;
  width?: number;
}

export const MarkdownText: React.FC<MarkdownTextProps> = React.memo(({ text, width = 76 }) => {
  const blocks = React.useMemo(() => parseMarkdownBlocks(text), [text]);
  const safeWidth = Math.max(20, width);

  return (
    <Box flexDirection="column">
      {blocks.map((block, idx) => {
        const key = `md-${idx}`;
        switch (block.type) {
          case 'blank':
            return <Text key={key}> </Text>;
          case 'hr':
            return (
              <Text key={key} color={THEME.inkSubtle}>
                {'─'.repeat(Math.min(48, safeWidth))}
              </Text>
            );
          case 'heading': {
            const color = block.level <= 2 ? THEME.accentBright : THEME.accent;
            return (
              <Text key={key} bold color={color}>
                {renderInlineTokens(block.tokens, key, color, true)}
              </Text>
            );
          }
          case 'blockquote':
            return (
              <Box key={key} gap={1}>
                <Text color={THEME.planAccent}>▎</Text>
                <Text color={THEME.inkSecondary} italic>
                  {renderInlineTokens(block.tokens, key, THEME.inkSecondary, false, true)}
                </Text>
              </Box>
            );
          case 'bullet':
            return (
              <Box key={key} paddingLeft={block.indent * 2} gap={1}>
                <Text color={THEME.accent}>•</Text>
                <Box flexShrink={1}>
                  <Text color={THEME.inkPrimary}>
                    {renderInlineTokens(block.tokens, key)}
                  </Text>
                </Box>
              </Box>
            );
          case 'ordered':
            return (
              <Box key={key} paddingLeft={block.indent * 2} gap={1}>
                <Text color={THEME.accent}>{block.marker}</Text>
                <Box flexShrink={1}>
                  <Text color={THEME.inkPrimary}>
                    {renderInlineTokens(block.tokens, key)}
                  </Text>
                </Box>
              </Box>
            );
          case 'code':
            return (
              <Box key={key} flexDirection="column" paddingLeft={1}>
                {block.lang ? (
                  <Text color={THEME.inkMuted}>{`┌─ ${block.lang}`}</Text>
                ) : null}
                {block.lines.map((codeLine, li) => (
                  <Box key={`${key}-l-${li}`} gap={1}>
                    <Text color={THEME.inkSubtle}>│</Text>
                    <Text color={THEME.accentBright}>{codeLine || ' '}</Text>
                  </Box>
                ))}
              </Box>
            );
          case 'table': {
            const colCount = Math.max(
              block.headers.length,
              ...block.rows.map((r) => r.length),
            );
            const widths = Array.from({ length: colCount }, (_, c) =>
              Math.min(
                28,
                Math.max(
                  3,
                  plainTextLength(block.headers[c] ?? []),
                  ...block.rows.map((r) => plainTextLength(r[c] ?? [])),
                ),
              ),
            );
            const renderRow = (cells: InlineToken[][], rowKey: string, isHeader: boolean) => (
              <Box key={rowKey} gap={1}>
                {widths.map((w, ci) => {
                  const cell = cells[ci] ?? [];
                  const pad = Math.max(0, w - plainTextLength(cell));
                  return (
                    <React.Fragment key={`${rowKey}-c-${ci}`}>
                      {ci > 0 ? <Text color={THEME.inkSubtle}>│</Text> : null}
                      <Text bold={isHeader} color={isHeader ? THEME.accentBright : THEME.inkPrimary}>
                        {renderInlineTokens(
                          cell,
                          `${rowKey}-c-${ci}`,
                          isHeader ? THEME.accentBright : THEME.inkPrimary,
                          isHeader,
                        )}
                        {' '.repeat(pad)}
                      </Text>
                    </React.Fragment>
                  );
                })}
              </Box>
            );
            return (
              <Box key={key} flexDirection="column">
                {renderRow(block.headers, `${key}-hdr`, true)}
                <Text color={THEME.inkSubtle}>
                  {widths.map((w) => '─'.repeat(w)).join('─┼─')}
                </Text>
                {block.rows.map((r, ri) => renderRow(r, `${key}-r-${ri}`, false))}
              </Box>
            );
          }
          case 'paragraph':
            return (
              <Text key={key} color={THEME.inkPrimary}>
                {renderInlineTokens(block.tokens, key)}
              </Text>
            );
        }
      })}
    </Box>
  );
});
