export const EMPTY_TEXT_STATE = {
    value: '',
    cursor: 0,
};
/**
 * Pure atomic text-input reducer for Ink `useInput`.
 * Note: Ink 5 maps ASCII DEL (\x7f — Backspace on most terminals including Windows Terminal)
 * to `key.delete === true` (`key.backspace === false`), so both `key.backspace` and
 * `key.delete` perform backward-delete before the cursor.
 */
export function applyTextKey(state, input, key) {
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
        return {
            value: state.value,
            cursor: Math.max(0, state.cursor - 1),
        };
    }
    if (key.rightArrow) {
        return {
            value: state.value,
            cursor: Math.min(state.value.length, state.cursor + 1),
        };
    }
    if (key.ctrl) {
        const ch = input.toLowerCase();
        if (ch === 'a') {
            return { value: state.value, cursor: 0 };
        }
        if (ch === 'e') {
            return { value: state.value, cursor: state.value.length };
        }
        if (ch === 'j') {
            return {
                value: state.value.slice(0, state.cursor) + '\n' + state.value.slice(state.cursor),
                cursor: state.cursor + 1,
            };
        }
        if (ch === 'u') {
            return EMPTY_TEXT_STATE;
        }
        if (ch === 'w') {
            if (state.cursor === 0)
                return state;
            const before = state.value.slice(0, state.cursor);
            const trimmedEnd = before.replace(/\s+$/, '');
            const lastSpace = trimmedEnd.search(/\S+$/);
            const cutAt = lastSpace >= 0 ? lastSpace : 0;
            return {
                value: state.value.slice(0, cutAt) + state.value.slice(state.cursor),
                cursor: cutAt,
            };
        }
        return null;
    }
    if (key.meta || key.escape || key.return || key.tab) {
        return null;
    }
    if (input) {
        const sanitized = input.replace(/\r\n?/g, '\n');
        return {
            value: state.value.slice(0, state.cursor) +
                sanitized +
                state.value.slice(state.cursor),
            cursor: state.cursor + sanitized.length,
        };
    }
    return null;
}
