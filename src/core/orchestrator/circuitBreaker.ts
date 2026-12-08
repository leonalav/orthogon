import crypto from 'node:crypto';
import type { CircuitBreakerState, PhaseAttemptRecord } from './schema.js';

export const ROLE_TURN_CAPS: Record<string, number> = {
  explorer: 5, researcher: 3, coder: 28, executor: 28, verifier: 10,
  plan_reviewer: 4, orchestrator: 14, planner: 14,
};

/**
 * Strip volatile tokens (ANSI colors, timestamps, durations, hex pointers, PIDs,
 * and temp directories) so identical failures produce identical error signatures.
 */
export function normalizeErrorOutput(raw: string): string {
  return raw
    // ANSI escape sequences
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    // ISO-8601 timestamps
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<TS>')
    // Wall-clock times HH:MM:SS(.ms)
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '<TIME>')
    // Durations like 124ms, 1.45s, 250 us
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|us|ns|s|sec|secs|seconds|minutes|min)\b/gi, '<DUR>')
    // Hex addresses / hashes like 0x7fff1234
    .replace(/\b0x[0-9a-f]+\b/gi, '<HEX>')
    // Temp file paths (Unix /tmp, macOS /var/folders, Windows Temp)
    .replace(/(?:\/tmp\/|\/var\/folders\/[^\s:'"]+|(?:[A-Za-z]:)?[\\/][^\s:'"]*?[\\/]Temp[\\/])[^\s:'"]+/gi, '<TMP_PATH>')
    // PIDs like pid=1234 or (PID 1234)
    .replace(/\b(pid[=:\s]+)\d+/gi, '$1<PID>')
    // Spill-file names carry capture timestamps, not failure identity.
    .replace(/gate_\d+_(stdout|stderr)/g, 'gate_<CAPTURE>_$1')
    // Collapse whitespace
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function hashErrorSignature(raw: string): string {
  const normalized = normalizeErrorOutput(raw);
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export interface CircuitBreakerEvaluationInput {
  breaker: CircuitBreakerState;
  attemptHistory: PhaseAttemptRecord[];
  diffSha256: string;
  errorSignatureSha256: string | null;
  totalTokensUsed?: number;
  /** Execution failures have their own retry policy; provider limits are checked on dispatch. */
  ignoreProviderBudget?: boolean;
}

export interface CircuitBreakerEvaluationResult {
  tripped: boolean;
  reason:
    | 'max_total_steps_exceeded'
    | 'max_replan_cycles_exceeded'
    | 'max_token_budget_exceeded'
    | 'repeated_failure_signature'
    | 'oscillation_detected'
    | null;
  detail: string | null;
}

export function evaluateCircuitBreaker(
  input: CircuitBreakerEvaluationInput,
): CircuitBreakerEvaluationResult {
  const { breaker, attemptHistory, diffSha256, errorSignatureSha256, totalTokensUsed } = input;

  if (!input.ignoreProviderBudget && breaker.current_steps >= breaker.max_total_steps) {
    return {
      tripped: true,
      reason: 'max_total_steps_exceeded',
      detail: `Reached max_total_steps (${breaker.current_steps}/${breaker.max_total_steps}).`,
    };
  }

  if (breaker.current_replan_cycles > breaker.max_replan_cycles) {
    return {
      tripped: true,
      reason: 'max_replan_cycles_exceeded',
      detail: `Exceeded max_replan_cycles (${breaker.current_replan_cycles}/${breaker.max_replan_cycles}).`,
    };
  }

  if (
    !input.ignoreProviderBudget &&
    typeof breaker.max_token_budget === 'number' &&
    breaker.max_token_budget > 0 &&
    typeof totalTokensUsed === 'number' &&
    totalTokensUsed >= breaker.max_token_budget
  ) {
    return {
      tripped: true,
      reason: 'max_token_budget_exceeded',
      detail: `Reached max_token_budget (${totalTokensUsed}/${breaker.max_token_budget}).`,
    };
  }

  const failingPrior = attemptHistory.filter((a) => a.verifier_verdict !== 'PASS');
  const previous = attemptHistory.at(-1);
  if (errorSignatureSha256 && previous?.verifier_verdict !== 'PASS' &&
      previous?.error_signature_sha256 === errorSignatureSha256) {
    return { tripped: true, reason: 'repeated_failure_signature',
      detail: 'Two consecutive attempts failed on the same normalized blocker/command signature.' };
  }

  // Detect A -> B -> A oscillation across consecutive attempts BEFORE generic repeat check
  if (attemptHistory.length >= 2) {
    const twoBack = attemptHistory[attemptHistory.length - 2];
    const prev = attemptHistory[attemptHistory.length - 1];
    const diffOscillated =
      twoBack.diff_sha256 === diffSha256 && prev.diff_sha256 !== diffSha256;
    const errorOscillated =
      Boolean(errorSignatureSha256) &&
      twoBack.error_signature_sha256 === errorSignatureSha256 &&
      prev.error_signature_sha256 !== errorSignatureSha256;

    if (
      twoBack.verifier_verdict !== 'PASS' &&
      prev.verifier_verdict !== 'PASS' &&
      (diffOscillated || errorOscillated)
    ) {
      return {
        tripped: true,
        reason: 'oscillation_detected',
        detail: `Oscillation detected (A -> B -> A) across attempts ${twoBack.attempt} -> ${prev.attempt} -> ${attemptHistory.length + 1}.`,
      };
    }
  }

  if (errorSignatureSha256) {
    const exactRepeat = failingPrior.some(
      (a) =>
        a.diff_sha256 === diffSha256 &&
        a.error_signature_sha256 === errorSignatureSha256,
    );
    if (exactRepeat) {
      return {
        tripped: true,
        reason: 'repeated_failure_signature',
        detail: `Identical (diff_sha256, error_signature_sha256) failure repeated (${diffSha256.slice(0, 8)} / ${errorSignatureSha256.slice(0, 8)}).`,
      };
    }
  }

  return {
    tripped: false,
    reason: null,
    detail: null,
  };
}
