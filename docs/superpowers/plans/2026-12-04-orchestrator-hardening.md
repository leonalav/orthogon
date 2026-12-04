# Orchestrator hardening

Goal: implement the supplied P0–P3 fixes while preserving existing local edits and the non-Git benchmark workspace.

1. Add regression coverage for typed owner blocking, consecutive prerequisite failures, mutation/read-only phases, zero-diff rejection, and blocked-session replies. Implement schema, circuit breaker, engine, and session routing changes first.
2. Add deterministic workspace facts, SHA-256 test/contract baselines, staged scaffold locks, generated-artifact filtering, and cross-platform path normalization. Enforce these before phase and integration verifiers.
3. Verify advisory-only findings, retry finding locks, medium-first routing, dependency/greenfield skips, and structural planning hints.
4. Add role caps, wind-down notices, context pruning, stable prompt prefixes, useful output truncation, and persisted run-health metrics.
5. Run focused regressions, typecheck, full tests, and build. Run Checkpoint 5 in /mnt/a/orthotest without creating Git metadata; compare the frozen v1–v4 tests and report actual cost/routing evidence.

Validation uses Node's test runner with tsx. Existing fixture payloads will declare phase kind explicitly; old persisted manifests migrate missing kinds to mutation. No existing source edits will be reverted.
