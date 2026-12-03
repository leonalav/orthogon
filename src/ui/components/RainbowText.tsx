import React from 'react';
import { Text } from 'ink';
import { RAINBOW_HEX } from '../theme.js';

export interface RainbowTextProps {
  text: string;
  bold?: boolean;
}

export const RainbowText: React.FC<RainbowTextProps> = ({ text, bold = false }) => {
  let colorIdx = 0;
  return (
    <Text bold={bold}>
      {Array.from(text).map((ch, idx) => {
        if (ch === ' ') {
          return <Text key={idx}>{ch}</Text>;
        }
        const color = RAINBOW_HEX[colorIdx % RAINBOW_HEX.length];
        colorIdx++;
        return (
          <Text key={idx} color={color} bold={bold}>
            {ch}
          </Text>
        );
      })}
    </Text>
  );
};
