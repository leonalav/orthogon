export function getCursorLineCol(value, cursor) {
    const lines = value.split('\n');
    const clamped = Math.max(0, Math.min(value.length, cursor));
    let offset = 0;
    for (let i = 0; i < lines.length; i++) {
        const lineLen = lines[i].length;
        if (clamped <= offset + lineLen) {
            return { line: i, col: clamped - offset, lines };
        }
        offset += lineLen + 1;
    }
    const last = Math.max(0, lines.length - 1);
    return { line: last, col: lines[last]?.length ?? 0, lines };
}
function offsetFromLineCol(lines, targetLine, targetCol) {
    const lineIdx = Math.max(0, Math.min(lines.length - 1, targetLine));
    let offset = 0;
    for (let i = 0; i < lineIdx; i++) {
        offset += lines[i].length + 1;
    }
    const col = Math.max(0, Math.min(lines[lineIdx]?.length ?? 0, targetCol));
    return offset + col;
}
/**
 * Pure multi-line text reducer supporting pasted multi-line JSON/Markdown,
 * Enter newline, Backspace/Delete (\x7f or \b), arrow navigation, and Ctrl+K clear.
 */
export function applyMultilineKey(state, input, key) {
    if (key.ctrl) {
        const ch = input.toLowerCase();
        if (ch === 'k') {
            return { value: '', cursor: 0 };
        }
        if (ch === 'a') {
            const { line, lines } = getCursorLineCol(state.value, state.cursor);
            return { value: state.value, cursor: offsetFromLineCol(lines, line, 0) };
        }
        if (ch === 'e') {
            const { line, lines } = getCursorLineCol(state.value, state.cursor);
            return {
                value: state.value,
                cursor: offsetFromLineCol(lines, line, lines[line]?.length ?? 0),
            };
        }
        return null;
    }
    if (key.backspace || key.delete) {
        if (state.cursor > 0) {
            return {
                value: state.value.slice(0, state.cursor - 1) + state.value.slice(state.cursor),
                cursor: state.cursor - 1,
            };
        }
        return state;
    }
    if (key.leftArrow) {
        return { value: state.value, cursor: Math.max(0, state.cursor - 1) };
    }
    if (key.rightArrow) {
        return {
            value: state.value,
            cursor: Math.min(state.value.length, state.cursor + 1),
        };
    }
    if (key.upArrow) {
        const { line, col, lines } = getCursorLineCol(state.value, state.cursor);
        if (line === 0)
            return state;
        return {
            value: state.value,
            cursor: offsetFromLineCol(lines, line - 1, col),
        };
    }
    if (key.downArrow) {
        const { line, col, lines } = getCursorLineCol(state.value, state.cursor);
        if (line >= lines.length - 1)
            return state;
        return {
            value: state.value,
            cursor: offsetFromLineCol(lines, line + 1, col),
        };
    }
    if (key.return) {
        return {
            value: state.value.slice(0, state.cursor) + '\n' + state.value.slice(state.cursor),
            cursor: state.cursor + 1,
        };
    }
    if (key.tab) {
        return {
            value: state.value.slice(0, state.cursor) + '  ' + state.value.slice(state.cursor),
            cursor: state.cursor + 2,
        };
    }
    if (key.meta || key.escape) {
        return null;
    }
    if (input) {
        const normalized = input.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        return {
            value: state.value.slice(0, state.cursor) +
                normalized +
                state.value.slice(state.cursor),
            cursor: state.cursor + normalized.length,
        };
    }
    return null;
}
