import { jsx as _jsx } from "react/jsx-runtime";
import { useEffect, useState } from 'react';
import { Text } from 'ink';
import { THEME } from '../theme.js';
const FRAMES = ['◰', '◳', '◲', '◱'];
export const Spinner = ({ color = THEME.accent }) => {
    const [frame, setFrame] = useState(0);
    useEffect(() => {
        const timer = setInterval(() => {
            setFrame((prev) => (prev + 1) % FRAMES.length);
        }, 110);
        return () => clearInterval(timer);
    }, []);
    return _jsx(Text, { color: color, children: FRAMES[frame] });
};
