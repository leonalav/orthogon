import { type LogoRenderMode, parseLogoMode } from '../ui/logo/capabilities.js';
import type { PreviewView } from '../ui/preview.js';
import { listSessions, matchesSessionWorkspace } from './sessions.js';

export interface CliOptions {
  help: boolean;
  logoMode: LogoRenderMode;
  noSplash: boolean;
  fast: boolean;
  holdLoading: boolean;
  continueLatest: boolean;
  resumeMode: boolean;
  resumeQuery?: string;
  preview?: PreviewView;
  cols?: number;
}

export function parseCliArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    help: false,
    logoMode: 'auto',
    noSplash: false,
    fast: false,
    holdLoading: false,
    continueLatest: false,
    resumeMode: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--no-splash') {
      opts.noSplash = true;
    } else if (arg === '--fast') {
      opts.fast = true;
    } else if (arg === '--hold-loading') {
      opts.holdLoading = true;
    } else if (arg === '-c' || arg === '--continue') {
      opts.continueLatest = true;
      opts.noSplash = true;
    } else if (arg === '--resume' || arg === '-r') {
      opts.resumeMode = true;
      opts.noSplash = true;
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        opts.resumeQuery = argv[++i];
      }
    } else if (arg === '--logo-mode' && argv[i + 1]) {
      const parsed = parseLogoMode(argv[++i]);
      if (!parsed) {
        throw new Error(`Invalid --logo-mode: ${argv[i]}`);
      }
      opts.logoMode = parsed;
    } else if (arg === '--preview' && argv[i + 1]) {
      const view = argv[++i].toLowerCase();
      if (
        view !== 'loading' &&
        view !== 'fresh' &&
        view !== 'session' &&
        view !== 'slash' &&
        view !== 'files' &&
        view !== 'effort' &&
        view !== 'workspace' &&
        view !== 'customize' &&
        view !== 'permissions' &&
        view !== 'approval' &&
        view !== 'revert' &&
        view !== 'copy' &&
        view !== 'resume' &&
        view !== 'usage' &&
        view !== 'cost'
      ) {
        throw new Error(
          `Invalid --preview view "${view}". Expected loading, fresh, session, slash, files, effort, workspace, customize, permissions, approval, revert, copy, resume, usage, or cost.`,
        );
      }
      opts.preview = view;
    } else if (arg === '--cols' && argv[i + 1]) {
      const n = Number.parseInt(argv[++i], 10);
      if (!Number.isFinite(n) || n < 32) {
        throw new Error(`Invalid --cols value: ${argv[i]}`);
      }
      opts.cols = n;
    }
  }

  return opts;
}

export function resolveCliSessionIntent(
  opts: Pick<CliOptions, 'continueLatest' | 'resumeMode' | 'resumeQuery'>,
  workspaceDisplayPath: string,
): {
  initialSessionId?: string;
  openResumeScreen: boolean;
  resumeInitialQuery?: string;
} {
  if (opts.continueLatest) {
    const all = listSessions();
    const match = all.find((s) => matchesSessionWorkspace(s, workspaceDisplayPath)) ?? all[0];
    if (match) {
      return { initialSessionId: match.id, openResumeScreen: false };
    }
    return { openResumeScreen: false };
  }

  if (opts.resumeMode) {
    if (opts.resumeQuery) {
      const all = listSessions();
      const q = opts.resumeQuery.toLowerCase();
      const exact = all.filter(
        (s) => s.id.toLowerCase() === q || s.title.toLowerCase() === q,
      );
      const partial =
        exact.length > 0
          ? exact
          : all.filter((s) => s.title.toLowerCase().includes(q));
      if (partial.length === 1) {
        return { initialSessionId: partial[0].id, openResumeScreen: false };
      }
      return { openResumeScreen: true, resumeInitialQuery: opts.resumeQuery };
    }
    return { openResumeScreen: true };
  }

  return { openResumeScreen: false };
}
