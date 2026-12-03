export type LogoRenderMode = 'auto' | 'kitty' | 'sixel' | 'iterm2' | 'braille';
export type ResolvedLogoProtocol = 'kitty' | 'sixel' | 'iterm2' | 'braille';

const VALID_MODES = new Set<LogoRenderMode>(['auto', 'kitty', 'sixel', 'iterm2', 'braille']);

/** Parse an untrusted string into a valid LogoRenderMode, or undefined if invalid. */
export function parseLogoMode(value: string | undefined): LogoRenderMode | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase() as LogoRenderMode;
  return VALID_MODES.has(normalized) ? normalized : undefined;
}

/**
 * Detect the best terminal graphics protocol from override, env, or terminal variables.
 * Falls back to Unicode Braille everywhere else so raw escape sequences never leak.
 */
export function detectLogoProtocol(override?: LogoRenderMode): ResolvedLogoProtocol {
  const envMode = parseLogoMode(process.env.ORTHOGON_LOGO_MODE);
  const mode = override && override !== 'auto' ? override : envMode && envMode !== 'auto' ? envMode : 'auto';

  if (mode !== 'auto') {
    return mode;
  }

  const term = (process.env.TERM ?? '').toLowerCase();
  const termProgram = (process.env.TERM_PROGRAM ?? '').toLowerCase();
  const lcTerminal = (process.env.LC_TERMINAL ?? '').toLowerCase();

  if (
    Boolean(process.env.KITTY_WINDOW_ID) ||
    term === 'xterm-kitty' ||
    termProgram === 'ghostty'
  ) {
    return 'kitty';
  }

  if (
    termProgram === 'iterm.app' ||
    termProgram === 'wezterm' ||
    lcTerminal === 'iterm2'
  ) {
    return 'iterm2';
  }

  if (termProgram === 'mintty' || term.includes('sixel')) {
    return 'sixel';
  }

  return 'braille';
}

/** Human-readable summary of detected terminal environment and active logo protocol. */
export function describeLogoCapabilities(protocol: ResolvedLogoProtocol): string {
  const term = process.env.TERM || 'unknown';
  const termProgram = process.env.TERM_PROGRAM || 'unknown';
  return `active=${protocol} (TERM=${term}, TERM_PROGRAM=${termProgram})`;
}
