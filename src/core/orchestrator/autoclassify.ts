import type { RunMode, SizingTier, VerifierTier } from './schema.js';
import { builtinModules } from 'node:module';

const STDLIB = new Set([...builtinModules.map((m) => m.replace(/^node:/, '')),
  'zoneinfo', 'sqlite3', 'datetime', 'dataclasses', 'argparse', 'json', 'pathlib', 'typing',
  'unittest', 'asyncio', 'threading', 'multiprocessing', 'concurrent', 'collections', 'itertools',
  'functools', 'hashlib', 'heapq', 're', 'os', 'sys', 'time', 'tempfile', 'shutil', 'uuid',
  'logging', 'tomllib', 'urllib', 'http', 'email', 'calendar', 'decimal', 'math', 'random',
  'csv', 'subprocess', 'contextlib', 'enum', 'copy', 'io', 'pickle', 'socket', 'ssl', 'queue',
  'statistics', 'struct', 'weakref', 'traceback', 'inspect', 'importlib', 'gzip', 'zipfile', 'textwrap']);

export function needsDependencyResearch(goal: string, manifestDependencies: string[] = []): boolean {
  if (/\b(?:only\s+(?:the\s+)?(?:python|node|go|rust)?\s*standard\s+library|stdlib[\s-]only|no\s+(?:external|third[- ]party)\s+(?:dependencies|packages|libraries))\b/i.test(goal)) return false;
  const explicit = [...goal.matchAll(/(?:\b(?:import|install|require|dependency|package|library)\s+["'`]?|\busing\s+["'`])([@\w][\w./:@-]*)/gi)].map((m) => m[1]);
  const named = goal.match(/\b(?:fastapi|django|flask|sqlalchemy|pydantic|react|express|nextjs|numpy|pandas|redis|celery|bullmq|prisma|drizzle)\b/gi) ?? [];
  return [...manifestDependencies, ...explicit, ...named].some((name) =>
    !STDLIB.has(name.toLowerCase().replace(/^node:/, '').split('.')[0]));
}

export function planningComplexity(goal: string, largeModules: Array<{ path: string; lines: number }>): {
  minimumTier: 'small' | 'medium' | 'large'; refactoringHint: string | null;
} {
  const boundaries = [/persist|sqlite|database/i, /concurren|thread|async|parallel/i,
    /multi.?tenan|tenant isolat/i, /versioned.?api|api.?version|backward.?compatib/i]
    .filter((pattern) => pattern.test(goal)).length;
  return { minimumTier: boundaries >= 3 ? 'large' : boundaries || largeModules.length ? 'medium' : 'small',
    refactoringHint: largeModules.length ? `Consider splitting core modules above 450 LOC: ${largeModules.map((m) => m.path).join(', ')}.` : null };
}

export interface VerifierClassificationInput {
  mode: RunMode;
  verifierModelConfigured: boolean;
  sizingTier: SizingTier;
  isPhaseZero: boolean;
  isIntegrationPass: boolean;
  retryCount: number;
  changedFiles: string[];
  changedLines: number;
  productionChangedLines?: number;
  diffText: string;
  lockedContractPaths: string[];
  deterministicPassed: boolean;
  allowSmallSkip?: boolean;
  maxMediumLines?: number;
  maxMediumFiles?: number;
  mediumFirst?: boolean;
  priorMediumRejection?: boolean;
}

export interface VerifierClassificationResult {
  tier: VerifierTier;
  reasons: string[];
}

const SENSITIVE_PATH_PATTERN =
  /(^|\/)(auth|security|crypto|secret|token|jwt|oauth|migrat|billing|payment|stripe|lock|mutex|concurren|permission|sandbox|config|harness|orchestrator)([^a-z0-9]|$)/i;

const CONTRACT_PATH_PATTERN =
  /(^|\/)(schema|schemas|contract|contracts|types|interfaces|openapi|proto|prisma|migrations?)(\/|\.|$)/i;

const PUBLIC_EXPORT_DIFF_PATTERN =
  /^[+-]\s*(?:export\s+(?:declare\s+)?(?:interface|type|class|function|const|enum|async\s+function)|class\s+\w+\s*\(\s*(?:Protocol|BaseModel)\b|pub\s+(?:struct|enum|trait|fn)\b|type\s+\w+\s+struct\b)/m;

function normalizeRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Return true for test or documentation files so adding tests/README does not inflate
 * production-code diff thresholds into `verifier_high`.
 */
export function isTestOrDocPath(relPath: string): boolean {
  const norm = normalizeRel(relPath).toLowerCase();
  if (norm.endsWith('.md')) return true;
  if (/(^|\/)(tests?|__tests__|specs?|docs?)(\/|$)/.test(norm)) return true;
  if (/\.(test|spec)\.[a-z0-9]+$/.test(norm)) return true;
  if (/(^|\/)test_[^/]+\.py$/.test(norm)) return true;
  return false;
}

/**
 * Deterministic `autoclassify` router deciding `skipped` | `medium` | `high`
 * before spawning an LLM verifier. Never wastes an LLM call for routing.
 */
export function classifyVerifierTier(
  input: VerifierClassificationInput,
): VerifierClassificationResult {
  if (input.mode === 'plan' && !input.verifierModelConfigured) {
    return {
      tier: 'skipped',
      reasons: ['verifier_disabled_in_plan_mode'],
    };
  }

  const maxMediumLines = input.maxMediumLines ?? 400;
  const maxMediumFiles = input.maxMediumFiles ?? 6;
  const normalizedChanged = input.changedFiles.map(normalizeRel);
  const lockedSet = new Set(input.lockedContractPaths.map(normalizeRel));
  const effectiveChangedLines = input.productionChangedLines ?? input.changedLines;
  const productionChangedFiles = normalizedChanged.filter((f) => !isTestOrDocPath(f));

  const highReasons: string[] = [];
  if (input.mediumFirst) {
    if (input.isIntegrationPass || input.sizingTier === 'large' || input.priorMediumRejection) {
      return { tier: 'high', reasons: [input.isIntegrationPass ? 'final_integration_verification' :
        input.priorMediumRejection ? 'prior_medium_rejection' : 'large_tier'] };
    }
    return { tier: 'medium', reasons: ['standard_phase_verification'] };
  }

  if (input.isIntegrationPass) {
    highReasons.push('final_integration_verification');
  }
  if (input.retryCount >= 2) {
    highReasons.push('retry_count_ge_2');
  }
  if (input.isPhaseZero || normalizedChanged.some((f) => lockedSet.has(f))) {
    highReasons.push('phase0_or_locked_contract_modified');
  }
  if (normalizedChanged.some((f) => SENSITIVE_PATH_PATTERN.test(f))) {
    highReasons.push('sensitive_path_touched');
  }
  if (
    normalizedChanged.some((f) => CONTRACT_PATH_PATTERN.test(f)) ||
    PUBLIC_EXPORT_DIFF_PATTERN.test(input.diffText)
  ) {
    highReasons.push('public_api_or_contract_changed');
  }
  if (effectiveChangedLines > maxMediumLines || productionChangedFiles.length > maxMediumFiles) {
    highReasons.push('diff_size_threshold_exceeded');
  }

  if (highReasons.length > 0) {
    return {
      tier: 'high',
      reasons: highReasons,
    };
  }

  const allowSmallSkip = input.allowSmallSkip ?? true;
  if (
    allowSmallSkip &&
    input.mode === 'orchestrator' &&
    input.sizingTier === 'small' &&
    input.deterministicPassed &&
    normalizedChanged.length > 0 &&
    input.changedLines > 0 &&
    normalizedChanged.length <= 2 &&
    input.changedLines <= 25
  ) {
    return {
      tier: 'skipped',
      reasons: ['trivial_small_diff_tests_passed'],
    };
  }

  return {
    tier: 'medium',
    reasons: ['standard_phase_verification'],
  };
}
