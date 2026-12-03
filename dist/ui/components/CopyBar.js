import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { DEFAULT_RESPONSE_FILENAME, sanitizeLangExtension, } from '../../core/clipboard.js';
import { THEME } from '../theme.js';
const MAX_VISIBLE_ITEMS = 6;
function truncateLine(text, maxLen) {
    if (maxLen <= 1)
        return '';
    const single = text.replace(/\s+/g, ' ').trim();
    if (single.length <= maxLen)
        return single;
    return single.slice(0, maxLen - 1) + '…';
}
function countLines(text) {
    if (!text)
        return 0;
    let n = 1;
    for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) === 10)
            n++;
    }
    return n;
}
export const CopyBar = ({ fullText, codeBlocks, messageAge, width, onExecute, onCancel, }) => {
    const [cursor, setCursor] = useState(0);
    const [busy, setBusy] = useState(false);
    const options = useMemo(() => {
        const totalLines = countLines(fullText);
        const items = [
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
    const dispatchOption = (idx, mode) => {
        const opt = options[idx];
        if (!opt || busy)
            return;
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
    useInput((input, key) => {
        if (busy)
            return;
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
    }, { isActive: true });
    const safeWidth = Math.max(44, width);
    const panelWidth = safeWidth - 2;
    const innerWidth = Math.max(20, panelWidth - 4);
    const headerTitle = '◈ COPY · Select content';
    const ageTag = messageAge > 0 ? `#${messageAge + 1} · ${codeBlocks.length} blocks` : `${codeBlocks.length} blocks`;
    const dashes = Math.max(2, panelWidth - 4 - headerTitle.length - ageTag.length - 4);
    const half = Math.floor(MAX_VISIBLE_ITEMS / 2);
    const start = Math.max(0, Math.min(cursor - half, Math.max(0, options.length - MAX_VISIBLE_ITEMS)));
    const visible = options.slice(start, start + MAX_VISIBLE_ITEMS);
    return (_jsxs(Box, { flexDirection: "column", paddingX: 1, width: safeWidth, children: [_jsxs(Text, { children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u250C\u2500 " }), _jsx(Text, { color: THEME.accent, bold: true, children: headerTitle }), _jsx(Text, { color: THEME.inkSubtle, children: ` ${'─'.repeat(dashes)} ` }), _jsx(Text, { color: THEME.inkSecondary, children: ageTag }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2500\u2510" })] }), visible.map((opt, offset) => {
                const absIdx = start + offset;
                const isSel = absIdx === cursor;
                const prefix = isSel ? `▸ ${absIdx < 9 ? `${absIdx + 1}. ` : '·  '}` : `  ${absIdx < 9 ? `${absIdx + 1}. ` : '·  '}`;
                const labelMax = Math.max(10, innerWidth - prefix.length - opt.meta.length - 2);
                return (_jsxs(Box, { justifyContent: "space-between", width: panelWidth, children: [_jsxs(Box, { children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), _jsx(Text, { color: isSel ? THEME.accent : THEME.inkMuted, bold: isSel, children: prefix }), _jsx(Text, { color: isSel ? THEME.inkPrimary : THEME.inkSecondary, bold: isSel, children: truncateLine(opt.label, labelMax) })] }), _jsxs(Box, { children: [_jsx(Text, { color: THEME.inkMuted, children: opt.meta }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] })] }, opt.id));
            }), _jsxs(Box, { justifyContent: "space-between", width: panelWidth, children: [_jsxs(Box, { children: [_jsx(Text, { color: THEME.inkSubtle, children: "\u2502 " }), _jsx(Text, { color: THEME.inkMuted, children: truncateLine('↑/↓ pick · Enter copy · w write temp file · Esc cancel', innerWidth) })] }), _jsx(Text, { color: THEME.inkSubtle, children: " \u2502" })] }), _jsx(Text, { color: THEME.inkSubtle, children: '└' + '─'.repeat(Math.max(2, panelWidth - 2)) + '┘' })] }));
};
