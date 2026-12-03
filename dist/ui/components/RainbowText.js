import { jsx as _jsx } from "react/jsx-runtime";
import { Text } from 'ink';
import { RAINBOW_HEX } from '../theme.js';
export const RainbowText = ({ text, bold = false }) => {
    let colorIdx = 0;
    return (_jsx(Text, { bold: bold, children: Array.from(text).map((ch, idx) => {
            if (ch === ' ') {
                return _jsx(Text, { children: ch }, idx);
            }
            const color = RAINBOW_HEX[colorIdx % RAINBOW_HEX.length];
            colorIdx++;
            return (_jsx(Text, { color: color, bold: bold, children: ch }, idx));
        }) }));
};
