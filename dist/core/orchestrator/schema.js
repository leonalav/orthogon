/**
 * Strict runtime types, Draft 2020-12 JSON Schema, and validators for
 * `/orchestrator` and `/plan` mode state manifests and agent payloads.
 */
export const ORCHESTRATOR_STATE_JSON_SCHEMA = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://agent.local/schemas/orchestrator-state.v1.json',
    title: 'AgentRunState',
    type: 'object',
    additionalProperties: false,
};
const VALID_MODES = new Set(['orchestrator', 'plan']);
const VALID_FSM_STATES = new Set([
    'INIT',
    'CONFIG_CHECK',
    'DISCOVERING',
    'CLASSIFYING_TIER',
    'PLANNING',
    'REVIEWING_PLAN',
    'AWAITING_USER_APPROVAL',
    'EXECUTING_PHASE',
    'VERIFYING_PHASE',
    'ESCALATED_TO_ORCHESTRATOR',
    'INTEGRATION_VERIFYING',
    'COMPLETED',
    'BLOCKED_NEEDS_USER',
    'ABORTED',
    'FAILED',
]);
const VALID_SIZING_TIERS = new Set(['unclassified', 'small', 'medium', 'large']);
const VALID_STRATEGIES = new Set(['per_phase', 'per_plan']);
const VALID_VCS_MODES = new Set(['git', 'snapshot_fallback']);
const VALID_REVIEWER_STATUSES = new Set([
    'skipped',
    'pending',
    'approved',
    'revise',
    'exhausted',
]);
const VALID_PHASE_STATUSES = new Set([
    'pending',
    'in_progress',
    'verifying',
    'verified',
    'escalated',
    'blocked',
    'skipped',
]);
const VALID_VERIFIER_TIERS = new Set(['skipped', 'medium', 'high']);
const VALID_VERIFIER_VERDICTS = new Set([
    'PASS',
    'LOCAL_FAIL',
    'ARCHITECTURAL_FAIL',
    'CODER_ESCALATED',
    'CIRCUIT_BREAKER',
]);
const VALID_INTEGRATION_STATUSES = new Set([
    'pending',
    'skipped',
    'running',
    'passed',
    'failed',
]);
function isPlainObject(v) {
    return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}
function isStringArray(v) {
    return Array.isArray(v) && v.every((item) => typeof item === 'string');
}
function isIntMin(v, min) {
    return typeof v === 'number' && Number.isInteger(v) && v >= min;
}
function checkAllowedKeys(obj, allowed, prefix, errors) {
    const allowedSet = new Set(allowed);
    for (const key of Object.keys(obj)) {
        if (!allowedSet.has(key)) {
            errors.push(`${prefix}: unexpected property "${key}"`);
        }
    }
}
export function validateAgentRunState(raw) {
    const errors = [];
    if (!isPlainObject(raw)) {
        return { ok: false, errors: ['root: expected object'] };
    }
    const allowedRoot = [
        'schema_version',
        'run_id',
        'mode',
        'fsm_state',
        'created_at',
        'updated_at',
        'user_goal',
        'auto_approve',
        'sizing_tier',
        'execution_strategy',
        'active_phase_id',
        'models',
        'workspace',
        'discovery',
        'plan',
        'phases',
        'integration_verification',
        'circuit_breaker',
        'telemetry',
        'deviations',
    ];
    checkAllowedKeys(raw, allowedRoot, 'root', errors);
    if (raw.schema_version !== '1.0.0')
        errors.push('root.schema_version: must be "1.0.0"');
    if (typeof raw.run_id !== 'string' || raw.run_id.length < 8) {
        errors.push('root.run_id: must be string of length >= 8');
    }
    if (typeof raw.mode !== 'string' || !VALID_MODES.has(raw.mode)) {
        errors.push('root.mode: invalid mode');
    }
    if (typeof raw.fsm_state !== 'string' || !VALID_FSM_STATES.has(raw.fsm_state)) {
        errors.push('root.fsm_state: invalid fsm_state');
    }
    if (typeof raw.created_at !== 'string' || !raw.created_at) {
        errors.push('root.created_at: required ISO string');
    }
    if (typeof raw.updated_at !== 'string' || !raw.updated_at) {
        errors.push('root.updated_at: required ISO string');
    }
    if (typeof raw.user_goal !== 'string' || raw.user_goal.length < 1) {
        errors.push('root.user_goal: required non-empty string');
    }
    if (typeof raw.auto_approve !== 'boolean')
        errors.push('root.auto_approve: required boolean');
    if (typeof raw.sizing_tier !== 'string' || !VALID_SIZING_TIERS.has(raw.sizing_tier)) {
        errors.push('root.sizing_tier: invalid sizing_tier');
    }
    if (typeof raw.execution_strategy !== 'string' ||
        !VALID_STRATEGIES.has(raw.execution_strategy)) {
        errors.push('root.execution_strategy: invalid execution_strategy');
    }
    if (raw.active_phase_id !== undefined &&
        raw.active_phase_id !== null &&
        typeof raw.active_phase_id !== 'string') {
        errors.push('root.active_phase_id: must be string | null');
    }
    if (!isPlainObject(raw.models)) {
        errors.push('root.models: required object');
    }
    else {
        for (const [k, v] of Object.entries(raw.models)) {
            if (v !== null && typeof v !== 'string') {
                errors.push(`root.models.${k}: must be string | null`);
            }
        }
    }
    if (!isPlainObject(raw.workspace)) {
        errors.push('root.workspace: required object');
    }
    else {
        checkAllowedKeys(raw.workspace, [
            'root_path',
            'vcs_mode',
            'branch_name',
            'run_base_ref',
            'preexisting_dirty_files',
            'locked_contract_paths',
            'workspace_tree_digest_path',
        ], 'root.workspace', errors);
        if (typeof raw.workspace.root_path !== 'string') {
            errors.push('root.workspace.root_path: required string');
        }
        if (typeof raw.workspace.vcs_mode !== 'string' || !VALID_VCS_MODES.has(raw.workspace.vcs_mode)) {
            errors.push('root.workspace.vcs_mode: invalid vcs_mode');
        }
        if (typeof raw.workspace.run_base_ref !== 'string') {
            errors.push('root.workspace.run_base_ref: required string');
        }
        if (!Array.isArray(raw.workspace.preexisting_dirty_files)) {
            errors.push('root.workspace.preexisting_dirty_files: required array');
        }
        else {
            raw.workspace.preexisting_dirty_files.forEach((item, idx) => {
                if (!isPlainObject(item)) {
                    errors.push(`root.workspace.preexisting_dirty_files[${idx}]: expected object`);
                    return;
                }
                checkAllowedKeys(item, ['path', 'sha256', 'status'], `root.workspace.preexisting_dirty_files[${idx}]`, errors);
                if (typeof item.path !== 'string') {
                    errors.push(`root.workspace.preexisting_dirty_files[${idx}].path: required string`);
                }
                if (item.sha256 !== null && typeof item.sha256 !== 'string') {
                    errors.push(`root.workspace.preexisting_dirty_files[${idx}].sha256: must be string | null`);
                }
                if (typeof item.status !== 'string') {
                    errors.push(`root.workspace.preexisting_dirty_files[${idx}].status: required string`);
                }
            });
        }
        if (!isStringArray(raw.workspace.locked_contract_paths)) {
            errors.push('root.workspace.locked_contract_paths: required string[]');
        }
    }
    if (!isPlainObject(raw.discovery)) {
        errors.push('root.discovery: required object');
    }
    else {
        checkAllowedKeys(raw.discovery, ['explorer_artifacts', 'researcher_artifacts'], 'root.discovery', errors);
        if (!isStringArray(raw.discovery.explorer_artifacts)) {
            errors.push('root.discovery.explorer_artifacts: required string[]');
        }
        if (!isStringArray(raw.discovery.researcher_artifacts)) {
            errors.push('root.discovery.researcher_artifacts: required string[]');
        }
    }
    if (!isPlainObject(raw.plan)) {
        errors.push('root.plan: required object');
    }
    else {
        checkAllowedKeys(raw.plan, [
            'version',
            'plan_md_path',
            'review_iterations',
            'max_review_iterations',
            'reviewer_status',
            'last_reviewer_defects',
            'user_approved',
        ], 'root.plan', errors);
        if (!isIntMin(raw.plan.version, 0))
            errors.push('root.plan.version: int >= 0');
        if (raw.plan.plan_md_path !== null && typeof raw.plan.plan_md_path !== 'string') {
            errors.push('root.plan.plan_md_path: string | null');
        }
        if (!isIntMin(raw.plan.review_iterations, 0)) {
            errors.push('root.plan.review_iterations: int >= 0');
        }
        if (!isIntMin(raw.plan.max_review_iterations, 1)) {
            errors.push('root.plan.max_review_iterations: int >= 1');
        }
        if (typeof raw.plan.reviewer_status !== 'string' ||
            !VALID_REVIEWER_STATUSES.has(raw.plan.reviewer_status)) {
            errors.push('root.plan.reviewer_status: invalid');
        }
        if (raw.plan.last_reviewer_defects !== undefined &&
            !isStringArray(raw.plan.last_reviewer_defects)) {
            errors.push('root.plan.last_reviewer_defects: string[]');
        }
        if (typeof raw.plan.user_approved !== 'boolean') {
            errors.push('root.plan.user_approved: boolean');
        }
    }
    if (!Array.isArray(raw.phases)) {
        errors.push('root.phases: required array');
    }
    else {
        raw.phases.forEach((ph, idx) => {
            if (!isPlainObject(ph)) {
                errors.push(`root.phases[${idx}]: expected object`);
                return;
            }
            checkAllowedKeys(ph, [
                'phase_id',
                'index',
                'title',
                'is_phase_zero',
                'status',
                'depends_on',
                'owned_paths',
                'spec_summary',
                'acceptance_criteria',
                'deterministic_checks',
                'git_base_ref',
                'git_verified_ref',
                'coder_session_id',
                'local_retry_count',
                'max_local_retries',
                'attempt_history',
            ], `root.phases[${idx}]`, errors);
            if (typeof ph.phase_id !== 'string' || !/^P[0-9]+$/.test(ph.phase_id)) {
                errors.push(`root.phases[${idx}].phase_id: must match ^P[0-9]+$`);
            }
            if (!isIntMin(ph.index, 0))
                errors.push(`root.phases[${idx}].index: int >= 0`);
            if (typeof ph.title !== 'string')
                errors.push(`root.phases[${idx}].title: string`);
            if (typeof ph.is_phase_zero !== 'boolean') {
                errors.push(`root.phases[${idx}].is_phase_zero: boolean`);
            }
            if (typeof ph.status !== 'string' || !VALID_PHASE_STATUSES.has(ph.status)) {
                errors.push(`root.phases[${idx}].status: invalid`);
            }
            if (!isStringArray(ph.depends_on))
                errors.push(`root.phases[${idx}].depends_on: string[]`);
            if (!isStringArray(ph.owned_paths))
                errors.push(`root.phases[${idx}].owned_paths: string[]`);
            if (typeof ph.spec_summary !== 'string') {
                errors.push(`root.phases[${idx}].spec_summary: string`);
            }
            if (!isStringArray(ph.acceptance_criteria)) {
                errors.push(`root.phases[${idx}].acceptance_criteria: string[]`);
            }
            if (!isStringArray(ph.deterministic_checks)) {
                errors.push(`root.phases[${idx}].deterministic_checks: string[]`);
            }
            if (!isIntMin(ph.local_retry_count, 0)) {
                errors.push(`root.phases[${idx}].local_retry_count: int >= 0`);
            }
            if (!isIntMin(ph.max_local_retries, 0)) {
                errors.push(`root.phases[${idx}].max_local_retries: int >= 0`);
            }
            if (!Array.isArray(ph.attempt_history)) {
                errors.push(`root.phases[${idx}].attempt_history: array`);
            }
            else {
                ph.attempt_history.forEach((att, aIdx) => {
                    if (!isPlainObject(att)) {
                        errors.push(`root.phases[${idx}].attempt_history[${aIdx}]: expected object`);
                        return;
                    }
                    checkAllowedKeys(att, [
                        'attempt',
                        'timestamp',
                        'diff_sha256',
                        'changed_files',
                        'changed_lines',
                        'locked_contract_violated',
                        'deterministic_passed',
                        'error_signature_sha256',
                        'verifier_tier',
                        'verifier_routing_reasons',
                        'verifier_verdict',
                        'summary',
                    ], `root.phases[${idx}].attempt_history[${aIdx}]`, errors);
                    if (!isIntMin(att.attempt, 1)) {
                        errors.push(`root.phases[${idx}].attempt_history[${aIdx}].attempt: int >= 1`);
                    }
                    if (typeof att.timestamp !== 'string') {
                        errors.push(`root.phases[${idx}].attempt_history[${aIdx}].timestamp: string`);
                    }
                    if (typeof att.diff_sha256 !== 'string') {
                        errors.push(`root.phases[${idx}].attempt_history[${aIdx}].diff_sha256: string`);
                    }
                    if (!isStringArray(att.changed_files)) {
                        errors.push(`root.phases[${idx}].attempt_history[${aIdx}].changed_files: string[]`);
                    }
                    if (!isIntMin(att.changed_lines, 0)) {
                        errors.push(`root.phases[${idx}].attempt_history[${aIdx}].changed_lines: int >= 0`);
                    }
                    if (typeof att.deterministic_passed !== 'boolean') {
                        errors.push(`root.phases[${idx}].attempt_history[${aIdx}].deterministic_passed: boolean`);
                    }
                    if (att.error_signature_sha256 !== null &&
                        typeof att.error_signature_sha256 !== 'string') {
                        errors.push(`root.phases[${idx}].attempt_history[${aIdx}].error_signature_sha256: string | null`);
                    }
                    if (typeof att.verifier_tier !== 'string' ||
                        !VALID_VERIFIER_TIERS.has(att.verifier_tier)) {
                        errors.push(`root.phases[${idx}].attempt_history[${aIdx}].verifier_tier: invalid`);
                    }
                    if (typeof att.verifier_verdict !== 'string' ||
                        !VALID_VERIFIER_VERDICTS.has(att.verifier_verdict)) {
                        errors.push(`root.phases[${idx}].attempt_history[${aIdx}].verifier_verdict: invalid`);
                    }
                });
            }
        });
    }
    if (!isPlainObject(raw.integration_verification)) {
        errors.push('root.integration_verification: required object');
    }
    else {
        checkAllowedKeys(raw.integration_verification, ['required', 'status', 'commands', 'retries', 'max_retries', 'last_report_path'], 'root.integration_verification', errors);
        if (typeof raw.integration_verification.required !== 'boolean') {
            errors.push('root.integration_verification.required: boolean');
        }
        if (typeof raw.integration_verification.status !== 'string' ||
            !VALID_INTEGRATION_STATUSES.has(raw.integration_verification.status)) {
            errors.push('root.integration_verification.status: invalid');
        }
        if (!isStringArray(raw.integration_verification.commands)) {
            errors.push('root.integration_verification.commands: string[]');
        }
        if (!isIntMin(raw.integration_verification.retries, 0)) {
            errors.push('root.integration_verification.retries: int >= 0');
        }
        if (!isIntMin(raw.integration_verification.max_retries, 0)) {
            errors.push('root.integration_verification.max_retries: int >= 0');
        }
    }
    if (!isPlainObject(raw.circuit_breaker)) {
        errors.push('root.circuit_breaker: required object');
    }
    else {
        checkAllowedKeys(raw.circuit_breaker, [
            'max_total_steps',
            'current_steps',
            'max_replan_cycles',
            'current_replan_cycles',
            'max_token_budget',
            'tripped',
            'trip_reason',
        ], 'root.circuit_breaker', errors);
        if (!isIntMin(raw.circuit_breaker.max_total_steps, 1)) {
            errors.push('root.circuit_breaker.max_total_steps: int >= 1');
        }
        if (!isIntMin(raw.circuit_breaker.current_steps, 0)) {
            errors.push('root.circuit_breaker.current_steps: int >= 0');
        }
        if (!isIntMin(raw.circuit_breaker.max_replan_cycles, 1)) {
            errors.push('root.circuit_breaker.max_replan_cycles: int >= 1');
        }
        if (!isIntMin(raw.circuit_breaker.current_replan_cycles, 0)) {
            errors.push('root.circuit_breaker.current_replan_cycles: int >= 0');
        }
        if (typeof raw.circuit_breaker.tripped !== 'boolean') {
            errors.push('root.circuit_breaker.tripped: boolean');
        }
        if (raw.circuit_breaker.trip_reason !== null &&
            typeof raw.circuit_breaker.trip_reason !== 'string') {
            errors.push('root.circuit_breaker.trip_reason: string | null');
        }
    }
    if (!isPlainObject(raw.telemetry)) {
        errors.push('root.telemetry: required object');
    }
    else {
        checkAllowedKeys(raw.telemetry, ['by_role', 'total_cost_usd'], 'root.telemetry', errors);
        if (!isPlainObject(raw.telemetry.by_role)) {
            errors.push('root.telemetry.by_role: required object');
        }
        else {
            for (const [role, stats] of Object.entries(raw.telemetry.by_role)) {
                if (!isPlainObject(stats)) {
                    errors.push(`root.telemetry.by_role.${role}: expected object`);
                    continue;
                }
                checkAllowedKeys(stats, ['calls', 'input_tokens', 'output_tokens', 'cached_input_tokens', 'latency_ms'], `root.telemetry.by_role.${role}`, errors);
                for (const field of [
                    'calls',
                    'input_tokens',
                    'output_tokens',
                    'cached_input_tokens',
                    'latency_ms',
                ]) {
                    if (!isIntMin(stats[field], 0)) {
                        errors.push(`root.telemetry.by_role.${role}.${field}: int >= 0`);
                    }
                }
            }
        }
        if (typeof raw.telemetry.total_cost_usd !== 'number' || raw.telemetry.total_cost_usd < 0) {
            errors.push('root.telemetry.total_cost_usd: number >= 0');
        }
    }
    if (!Array.isArray(raw.deviations)) {
        errors.push('root.deviations: required array');
    }
    else {
        raw.deviations.forEach((dev, idx) => {
            if (!isPlainObject(dev)) {
                errors.push(`root.deviations[${idx}]: expected object`);
                return;
            }
            checkAllowedKeys(dev, ['id', 'timestamp', 'phase_id', 'reason', 'resolution'], `root.deviations[${idx}]`, errors);
            if (typeof dev.id !== 'string')
                errors.push(`root.deviations[${idx}].id: string`);
            if (typeof dev.timestamp !== 'string')
                errors.push(`root.deviations[${idx}].timestamp: string`);
            if (dev.phase_id !== null && typeof dev.phase_id !== 'string') {
                errors.push(`root.deviations[${idx}].phase_id: string | null`);
            }
            if (typeof dev.reason !== 'string')
                errors.push(`root.deviations[${idx}].reason: string`);
            if (typeof dev.resolution !== 'string') {
                errors.push(`root.deviations[${idx}].resolution: string`);
            }
        });
    }
    return errors.length === 0 ? { ok: true, value: raw } : { ok: false, errors };
}
export function validateOrchestratorPlanPayload(raw) {
    const errors = [];
    if (!isPlainObject(raw)) {
        return { ok: false, errors: ['plan: expected JSON object'] };
    }
    if (raw.sizing_tier !== 'small' && raw.sizing_tier !== 'medium' && raw.sizing_tier !== 'large') {
        errors.push('sizing_tier: must be "small" | "medium" | "large"');
    }
    if (raw.execution_strategy !== 'per_phase' && raw.execution_strategy !== 'per_plan') {
        errors.push('execution_strategy: must be "per_phase" | "per_plan"');
    }
    if (typeof raw.rationale !== 'string' || !raw.rationale.trim()) {
        errors.push('rationale: non-empty string required');
    }
    if (!isStringArray(raw.locked_contract_paths)) {
        errors.push('locked_contract_paths: string[] required');
    }
    if (!isStringArray(raw.integration_checks)) {
        errors.push('integration_checks: string[] required');
    }
    if (!isStringArray(raw.open_assumptions)) {
        errors.push('open_assumptions: string[] required');
    }
    if (!Array.isArray(raw.phases) || raw.phases.length === 0) {
        errors.push('phases: non-empty array required');
    }
    else {
        const seenIds = new Set();
        raw.phases.forEach((ph, idx) => {
            if (!isPlainObject(ph)) {
                errors.push(`phases[${idx}]: expected object`);
                return;
            }
            if (typeof ph.phase_id !== 'string' || !/^P[0-9]+$/.test(ph.phase_id)) {
                errors.push(`phases[${idx}].phase_id: must match ^P[0-9]+$`);
            }
            else if (seenIds.has(ph.phase_id)) {
                errors.push(`phases[${idx}].phase_id: duplicate "${ph.phase_id}"`);
            }
            else {
                seenIds.add(ph.phase_id);
            }
            if (typeof ph.title !== 'string' || !ph.title.trim()) {
                errors.push(`phases[${idx}].title: non-empty string required`);
            }
            if (typeof ph.is_phase_zero !== 'boolean') {
                errors.push(`phases[${idx}].is_phase_zero: boolean required`);
            }
            if (!isStringArray(ph.depends_on))
                errors.push(`phases[${idx}].depends_on: string[] required`);
            if (!isStringArray(ph.owned_paths)) {
                errors.push(`phases[${idx}].owned_paths: string[] required`);
            }
            if (typeof ph.spec_summary !== 'string' || !ph.spec_summary.trim()) {
                errors.push(`phases[${idx}].spec_summary: non-empty string required`);
            }
            if (!isStringArray(ph.acceptance_criteria)) {
                errors.push(`phases[${idx}].acceptance_criteria: string[] required`);
            }
            if (!isStringArray(ph.deterministic_checks)) {
                errors.push(`phases[${idx}].deterministic_checks: string[] required`);
            }
        });
    }
    return errors.length === 0
        ? { ok: true, value: raw }
        : { ok: false, errors };
}
export function validateExplorerOutput(raw) {
    const errors = [];
    if (!isPlainObject(raw)) {
        return { ok: false, errors: ['explorer: expected JSON object'] };
    }
    if (typeof raw.query_answered !== 'string')
        errors.push('query_answered: string required');
    if (!Array.isArray(raw.relevant_files)) {
        errors.push('relevant_files: array required');
    }
    else {
        raw.relevant_files.forEach((f, idx) => {
            if (!isPlainObject(f)) {
                errors.push(`relevant_files[${idx}]: expected object`);
                return;
            }
            if (typeof f.path !== 'string')
                errors.push(`relevant_files[${idx}].path: string required`);
            if (typeof f.role !== 'string')
                errors.push(`relevant_files[${idx}].role: string required`);
            if (!Array.isArray(f.key_symbols)) {
                errors.push(`relevant_files[${idx}].key_symbols: array required`);
            }
            if (!Array.isArray(f.snippets)) {
                errors.push(`relevant_files[${idx}].snippets: array required`);
            }
        });
    }
    if (!Array.isArray(raw.callers_and_dependencies)) {
        errors.push('callers_and_dependencies: array required');
    }
    if (!isPlainObject(raw.build_and_test_commands)) {
        errors.push('build_and_test_commands: object required');
    }
    else {
        for (const k of ['build', 'typecheck', 'lint', 'test']) {
            const val = raw.build_and_test_commands[k];
            if (val !== null && typeof val !== 'string') {
                errors.push(`build_and_test_commands.${k}: string | null required`);
            }
        }
    }
    if (!isStringArray(raw.risks_and_implicit_constraints)) {
        errors.push('risks_and_implicit_constraints: string[] required');
    }
    if (!isStringArray(raw.not_found)) {
        errors.push('not_found: string[] required');
    }
    return errors.length === 0
        ? { ok: true, value: raw }
        : { ok: false, errors };
}
export function validateResearcherOutput(raw) {
    const errors = [];
    if (!isPlainObject(raw)) {
        return { ok: false, errors: ['researcher: expected JSON object'] };
    }
    if (typeof raw.topic !== 'string')
        errors.push('topic: string required');
    if (!Array.isArray(raw.verified_dependencies)) {
        errors.push('verified_dependencies: array required');
    }
    if (!isStringArray(raw.compatibility_constraints)) {
        errors.push('compatibility_constraints: string[] required');
    }
    if (!isStringArray(raw.unverified_gaps)) {
        errors.push('unverified_gaps: string[] required');
    }
    return errors.length === 0
        ? { ok: true, value: raw }
        : { ok: false, errors };
}
export function validatePlanReviewerOutput(raw) {
    const errors = [];
    if (!isPlainObject(raw)) {
        return { ok: false, errors: ['plan_reviewer: expected JSON object'] };
    }
    if (raw.verdict !== 'APPROVE' && raw.verdict !== 'REVISE') {
        errors.push('verdict: must be "APPROVE" | "REVISE"');
    }
    if (!isPlainObject(raw.grounding_check) || !isStringArray(raw.grounding_check.ungrounded_references)) {
        errors.push('grounding_check.ungrounded_references: string[] required');
    }
    if (!Array.isArray(raw.stress_test_failure_modes) || raw.stress_test_failure_modes.length < 3) {
        errors.push('stress_test_failure_modes: array with at least 3 concrete failure modes required');
    }
    else {
        raw.stress_test_failure_modes.forEach((fm, idx) => {
            if (!isPlainObject(fm)) {
                errors.push(`stress_test_failure_modes[${idx}]: object required`);
                return;
            }
            if (typeof fm.scenario !== 'string' || !fm.scenario.trim()) {
                errors.push(`stress_test_failure_modes[${idx}].scenario: string required`);
            }
            if (fm.severity !== 'blocking' && fm.severity !== 'minor') {
                errors.push(`stress_test_failure_modes[${idx}].severity: "blocking" | "minor" required`);
            }
            if (typeof fm.affected_phase !== 'string') {
                errors.push(`stress_test_failure_modes[${idx}].affected_phase: string required`);
            }
        });
    }
    if (!Array.isArray(raw.required_revisions)) {
        errors.push('required_revisions: array required');
    }
    else {
        raw.required_revisions.forEach((rev, idx) => {
            if (!isPlainObject(rev)) {
                errors.push(`required_revisions[${idx}]: object required`);
                return;
            }
            if (typeof rev.phase_id !== 'string')
                errors.push(`required_revisions[${idx}].phase_id: string`);
            if (typeof rev.defect !== 'string')
                errors.push(`required_revisions[${idx}].defect: string`);
            if (typeof rev.concrete_fix !== 'string') {
                errors.push(`required_revisions[${idx}].concrete_fix: string`);
            }
        });
    }
    return errors.length === 0
        ? { ok: true, value: raw }
        : { ok: false, errors };
}
const VALID_DEFECT_CATEGORIES = new Set([
    'bug',
    'missing_spec',
    'broken_caller',
    'contract_violation',
    'reward_hacking',
    'wiring',
]);
export function validateVerifierOutput(raw) {
    const errors = [];
    if (!isPlainObject(raw)) {
        return { ok: false, errors: ['verifier: expected JSON object'] };
    }
    if (raw.verdict !== 'PASS' &&
        raw.verdict !== 'LOCAL_FAIL' &&
        raw.verdict !== 'ARCHITECTURAL_FAIL') {
        errors.push('verdict: must be "PASS" | "LOCAL_FAIL" | "ARCHITECTURAL_FAIL"');
    }
    if (!Array.isArray(raw.criteria_audit)) {
        errors.push('criteria_audit: array required');
    }
    else {
        raw.criteria_audit.forEach((c, idx) => {
            if (!isPlainObject(c)) {
                errors.push(`criteria_audit[${idx}]: object required`);
                return;
            }
            if (typeof c.criterion !== 'string')
                errors.push(`criteria_audit[${idx}].criterion: string`);
            if (c.status !== 'met' && c.status !== 'partial' && c.status !== 'missing') {
                errors.push(`criteria_audit[${idx}].status: "met" | "partial" | "missing"`);
            }
            if (typeof c.evidence !== 'string')
                errors.push(`criteria_audit[${idx}].evidence: string`);
        });
    }
    if (!Array.isArray(raw.defects)) {
        errors.push('defects: array required');
    }
    else {
        raw.defects.forEach((d, idx) => {
            if (!isPlainObject(d)) {
                errors.push(`defects[${idx}]: object required`);
                return;
            }
            if (typeof d.id !== 'string')
                errors.push(`defects[${idx}].id: string`);
            if (d.severity !== 'blocking' && d.severity !== 'warning') {
                errors.push(`defects[${idx}].severity: "blocking" | "warning"`);
            }
            if (typeof d.category !== 'string' || !VALID_DEFECT_CATEGORIES.has(d.category)) {
                errors.push(`defects[${idx}].category: invalid`);
            }
            if (typeof d.location !== 'string')
                errors.push(`defects[${idx}].location: string`);
            if (typeof d.description !== 'string')
                errors.push(`defects[${idx}].description: string`);
            if (typeof d.required_fix !== 'string')
                errors.push(`defects[${idx}].required_fix: string`);
        });
    }
    if (raw.escalation_reason !== null && typeof raw.escalation_reason !== 'string') {
        errors.push('escalation_reason: string | null required');
    }
    if (raw.verdict === 'ARCHITECTURAL_FAIL' &&
        (typeof raw.escalation_reason !== 'string' || !raw.escalation_reason.trim())) {
        errors.push('escalation_reason: non-empty string required when verdict is ARCHITECTURAL_FAIL');
    }
    return errors.length === 0
        ? { ok: true, value: raw }
        : { ok: false, errors };
}
export function validateCoderPassOverPayload(raw) {
    const errors = [];
    if (!isPlainObject(raw)) {
        return { ok: false, errors: ['pass_over: expected object'] };
    }
    if (!isPlainObject(raw.implemented_criteria)) {
        errors.push('implemented_criteria: object mapping criterion -> evidence required');
    }
    else {
        for (const [k, v] of Object.entries(raw.implemented_criteria)) {
            if (typeof v !== 'string') {
                errors.push(`implemented_criteria.${k}: string required`);
            }
        }
    }
    if (!Array.isArray(raw.commands_run)) {
        errors.push('commands_run: array required');
    }
    else {
        raw.commands_run.forEach((cmd, idx) => {
            if (!isPlainObject(cmd)) {
                errors.push(`commands_run[${idx}]: object required`);
                return;
            }
            if (typeof cmd.command !== 'string')
                errors.push(`commands_run[${idx}].command: string`);
            if (typeof cmd.exit_code !== 'number')
                errors.push(`commands_run[${idx}].exit_code: number`);
        });
    }
    if (typeof raw.notes_for_verifier !== 'string') {
        errors.push('notes_for_verifier: string required');
    }
    return errors.length === 0
        ? { ok: true, value: raw }
        : { ok: false, errors };
}
export function validateEscalateBlockerPayload(raw) {
    const errors = [];
    if (!isPlainObject(raw)) {
        return { ok: false, errors: ['escalate_blocker: expected object'] };
    }
    if (typeof raw.reason !== 'string' || !raw.reason.trim()) {
        errors.push('reason: non-empty string required');
    }
    if (!isStringArray(raw.affected_contracts)) {
        errors.push('affected_contracts: string[] required');
    }
    if (typeof raw.suggested_change !== 'string' || !raw.suggested_change.trim()) {
        errors.push('suggested_change: non-empty string required');
    }
    return errors.length === 0
        ? { ok: true, value: raw }
        : { ok: false, errors };
}
