import type { RunMode, SizingTier, VerifierTier } from './schema.js';

export interface VerifierClassificationInput {
  mode: RunMode;
  verifierModelConfigured: boolean;
  sizingTier: SizingTier;
  isPhaseZero: boolean;
  isIntegrationPass: boolean;
  retryCount: number;
  changedFiles: string[];
  changedLines: number;
  diffText: string;
  lockedContractPaths: string[];
  deterministicPassed: boolean;
  allowSmallSkip?: boolean;
  maxMediumLines?: number;
  maxMediumFiles?: number;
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

  const maxMediumLines = input.maxMediumLines ?? 250;
  const maxMediumFiles = input.maxMediumFiles ?? 6;
  const normalizedChanged = input.changedFiles.map(normalizeRel);
  const lockedSet = new Set(input.lockedContractPaths.map(normalizeRel));

  const highReasons: string[] = [];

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
  if (input.changedLines > maxMediumLines || normalizedChanged.length > maxMediumFiles) {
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
