import React, { useEffect, useState } from 'react';
import { Text } from 'ink';
import { THEME } from '../theme.js';

const FRAMES = ['◰', '◳', '◲', '◱'] as const;

export interface SpinnerProps {
  color?: string;
}

export const Spinner: React.FC<SpinnerProps> = ({ color = THEME.accent }) => {
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => {
      setFrame((prev) => (prev + 1) % FRAMES.length);
    }, 110);
    return () => clearInterval(timer);
  }, []);

  return <Text color={color}>{FRAMES[frame]}</Text>;
};
