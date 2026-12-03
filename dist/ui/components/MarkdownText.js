import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import React from 'react';
import { Box, Text } from 'ink';
import { THEME } from '../theme.js';
function isWordChar(ch) {
    return Boolean(ch && /[A-Za-z0-9]/.test(ch));
}
function findClosingDelimiter(text, from, delim, wordBoundary = false) {
    let pos = from;
    while (pos < text.length) {
        const idx = text.indexOf(delim, pos);
        if (idx < 0)
            return -1;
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
export function parseInlineTokens(text) {
    const tokens = [];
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
function splitTableRow(line) {
    const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
    return trimmed.split('|').map((c) => c.trim());
}
function isTableSeparator(line) {
    const trimmed = line.trim();
    if (!trimmed.includes('|'))
        return false;
    const cells = splitTableRow(trimmed);
    return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}
/** Parse Markdown text into structured blocks (handles unclosed fences mid-stream). */
export function parseMarkdownBlocks(markdown) {
    const lines = markdown.replace(/\r\n/g, '\n').split('\n');
    const blocks = [];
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
            const codeLines = [];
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
            const rows = [];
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
        const paraLines = [line];
        i++;
        while (i < lines.length) {
            const next = lines[i];
            const nextTrimmed = next.trim();
            if (!nextTrimmed ||
                nextTrimmed.startsWith('```') ||
                /^(?:-{3,}|\*{3,}|_{3,})$/.test(nextTrimmed) ||
                /^#{1,6}\s+/.test(nextTrimmed) ||
                /^\s*>\s?/.test(next) ||
                /^\s*[-*+]\s+/.test(next) ||
                /^\s*\d+\.\s+/.test(next) ||
                (nextTrimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))) {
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
const renderInlineTokens = (tokens, keyPrefix, inheritedColor, inheritedBold = false, inheritedItalic = false) => tokens.map((tok, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (tok.type) {
        case 'text':
            return (_jsx(Text, { color: inheritedColor ?? THEME.inkPrimary, bold: inheritedBold, italic: inheritedItalic, children: tok.text }, key));
        case 'code':
            return (_jsx(Text, { color: THEME.accentBright, bold: inheritedBold, children: tok.text }, key));
        case 'bold':
            return (_jsx(React.Fragment, { children: renderInlineTokens(tok.children, key, inheritedColor ?? '#F8FAFC', true, inheritedItalic) }, key));
        case 'italic':
            return (_jsx(React.Fragment, { children: renderInlineTokens(tok.children, key, inheritedColor ?? THEME.inkPrimary, inheritedBold, true) }, key));
        case 'bold_italic':
            return (_jsx(React.Fragment, { children: renderInlineTokens(tok.children, key, inheritedColor ?? '#F8FAFC', true, true) }, key));
        case 'strike':
            return (_jsx(Text, { color: THEME.inkMuted, strikethrough: true, children: renderInlineTokens(tok.children, key, THEME.inkMuted) }, key));
        case 'link':
            return (_jsx(Text, { color: THEME.accent, underline: true, children: tok.label }, key));
    }
});
function plainTextLength(tokens) {
    let len = 0;
    for (const t of tokens) {
        if (t.type === 'text' || t.type === 'code')
            len += t.text.length;
        else if (t.type === 'link')
            len += t.label.length;
        else
            len += plainTextLength(t.children);
    }
    return len;
}
export const MarkdownText = React.memo(({ text, width = 76 }) => {
    const blocks = React.useMemo(() => parseMarkdownBlocks(text), [text]);
    const safeWidth = Math.max(20, width);
    return (_jsx(Box, { flexDirection: "column", children: blocks.map((block, idx) => {
            const key = `md-${idx}`;
            switch (block.type) {
                case 'blank':
                    return _jsx(Text, { children: " " }, key);
                case 'hr':
                    return (_jsx(Text, { color: THEME.inkSubtle, children: '─'.repeat(Math.min(48, safeWidth)) }, key));
                case 'heading': {
                    const color = block.level <= 2 ? THEME.accentBright : THEME.accent;
                    return (_jsx(Text, { bold: true, color: color, children: renderInlineTokens(block.tokens, key, color, true) }, key));
                }
                case 'blockquote':
                    return (_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.planAccent, children: "\u258E" }), _jsx(Text, { color: THEME.inkSecondary, italic: true, children: renderInlineTokens(block.tokens, key, THEME.inkSecondary, false, true) })] }, key));
                case 'bullet':
                    return (_jsxs(Box, { paddingLeft: block.indent * 2, gap: 1, children: [_jsx(Text, { color: THEME.accent, children: "\u2022" }), _jsx(Box, { flexShrink: 1, children: _jsx(Text, { color: THEME.inkPrimary, children: renderInlineTokens(block.tokens, key) }) })] }, key));
                case 'ordered':
                    return (_jsxs(Box, { paddingLeft: block.indent * 2, gap: 1, children: [_jsx(Text, { color: THEME.accent, children: block.marker }), _jsx(Box, { flexShrink: 1, children: _jsx(Text, { color: THEME.inkPrimary, children: renderInlineTokens(block.tokens, key) }) })] }, key));
                case 'code':
                    return (_jsxs(Box, { flexDirection: "column", paddingLeft: 1, children: [block.lang ? (_jsx(Text, { color: THEME.inkMuted, children: `┌─ ${block.lang}` })) : null, block.lines.map((codeLine, li) => (_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502" }), _jsx(Text, { color: THEME.accentBright, children: codeLine || ' ' })] }, `${key}-l-${li}`)))] }, key));
                case 'table': {
                    const colCount = Math.max(block.headers.length, ...block.rows.map((r) => r.length));
                    const widths = Array.from({ length: colCount }, (_, c) => Math.min(28, Math.max(3, plainTextLength(block.headers[c] ?? []), ...block.rows.map((r) => plainTextLength(r[c] ?? [])))));
                    const renderRow = (cells, rowKey, isHeader) => (_jsx(Box, { gap: 1, children: widths.map((w, ci) => {
                            const cell = cells[ci] ?? [];
                            const pad = Math.max(0, w - plainTextLength(cell));
                            return (_jsxs(React.Fragment, { children: [ci > 0 ? _jsx(Text, { color: THEME.inkSubtle, children: "\u2502" }) : null, _jsxs(Text, { bold: isHeader, color: isHeader ? THEME.accentBright : THEME.inkPrimary, children: [renderInlineTokens(cell, `${rowKey}-c-${ci}`, isHeader ? THEME.accentBright : THEME.inkPrimary, isHeader), ' '.repeat(pad)] })] }, `${rowKey}-c-${ci}`));
                        }) }, rowKey));
                    return (_jsxs(Box, { flexDirection: "column", children: [renderRow(block.headers, `${key}-hdr`, true), _jsx(Text, { color: THEME.inkSubtle, children: widths.map((w) => '─'.repeat(w)).join('─┼─') }), block.rows.map((r, ri) => renderRow(r, `${key}-r-${ri}`, false))] }, key));
                }
                case 'paragraph':
                    return (_jsx(Text, { color: THEME.inkPrimary, children: renderInlineTokens(block.tokens, key) }, key));
            }
        }) }));
});
