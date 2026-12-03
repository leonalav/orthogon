/**
 * Architectural Slate + Ice Cyan theme palette and color helpers.
 * Never fills solid background boxes so the user's terminal theme shines through.
 */

export const THEME = {
  inkPrimary: '#E6EDF3',
  inkSecondary: '#94A3B8',
  inkMuted: '#475569',
  inkSubtle: '#334155',
  accent: '#7DD3FC',
  accentBright: '#BAE6FD',
  accentDim: '#0284C7',
  planAccent: '#A5B4FC',
  askAccent: '#CBD5E1',
  ok: '#4ADE80',
  warn: '#FBBF24',
  err: '#F87171',
} as const;

export const RESET = '\x1b[0m';

export type RgbTuple = [number, number, number];

/** Parse a `#RRGGBB` hex string into an `[r, g, b]` tuple. */
export function hexToRgb(hex: string): RgbTuple {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  const n = Number.parseInt(clean, 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

/** Format an `[r, g, b]` tuple into an ANSI 24-bit foreground escape sequence. */
export function fgRgb(rgb: RgbTuple): string {
  return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
}

/** Format a `#RRGGBB` hex color into an ANSI 24-bit foreground escape sequence. */
export function fgHex(hex: string): string {
  return fgRgb(hexToRgb(hex));
}

/** Linearly interpolate between two RGB colors with `t` clamped to `[0, 1]`. */
export function lerpRgb(a: RgbTuple, b: RgbTuple, t: number): RgbTuple {
  const k = Math.max(0, Math.min(1, t));
  return [
    Math.round(a[0] + (b[0] - a[0]) * k),
    Math.round(a[1] + (b[1] - a[1]) * k),
    Math.round(a[2] + (b[2] - a[2]) * k),
  ];
}

/** Wrap text with an ANSI 24-bit foreground color and reset sequence. */
export function paint(text: string, hex: string): string {
  return `${fgHex(hex)}${text}${RESET}`;
}

export const RAINBOW_HEX = [
  '#F87171',
  '#FBBF24',
  '#4ADE80',
  '#38BDF8',
  '#C084FC',
  '#F472B6',
] as const;

/** Color each non-space character sequentially across the rainbow palette. */
export function paintRainbow(text: string, bold = false): string {
  let out = bold ? '\x1b[1m' : '';
  let colorIdx = 0;
  for (const ch of text) {
    if (ch === ' ') {
      out += ch;
    } else {
      out += `${fgHex(RAINBOW_HEX[colorIdx % RAINBOW_HEX.length])}${ch}`;
      colorIdx++;
    }
  }
  return out + RESET;
}
