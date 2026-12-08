# Checkpoint 5 Harness Fixes Implementation Plan

> **For agentic workers:** Work through the items in order within each task. Prove failures with offline regressions before changing behavior; the controller independently verifies implementation. Do not commit or push.

**Goal:** Fix audit findings 1–11 without spending a paid benchmark run to prove the harness works.

**Architecture:** Keep one durable provider budget per run, explicit per-conversation evidence, and harness-owned deterministic gates. Keep the benchmark prerequisite check outside the model loop and run it on the original workspace against the same interpreter and environment as the benchmark itself.

**Tech stack:** Existing TypeScript/Node orchestrator, CLI, `node:test`, and the original Python/pytest benchmark.

**Spec:** `docs/checkpoint5-harness-audit.md`, findings 1–11 only.

## Constraints

- Existing verified phases, lock/provenance rules, phase acceptance and interruption/resume semantics must survive. Load existing state and continuation files compatibly; fail closed on invalid graphs and stale evidence.
- Run provider tests with fake responses, including failures and concurrent requests. No live benchmark or provider credentials in tests; no changes to benchmark dependencies or original tests. Keep failed/incomplete checks visible and do not reuse an execution merely because its command text matches.
- One writer for `src/` and existing orchestrator tests during implementation. The controller owns `scripts/` and the benchmark regression suite; do not touch historical captures or the audit.

## Task 1 — Run admission, resumption and completion (1, 3, 5)

Files: `src/core/orchestrator/{circuitBreaker,engine,roleRunner,schema,stateStore}.ts`, `src/core/llm.ts`, and the existing CLI resume surfaces as necessary.

- [ ] Prove a one-call planner never dispatches its repair/tool follow-up, two simultaneous discovery roles cannot consume a single slot twice, and retries count before dispatch. Check token denial and output cap against the actual request; count cached reads and writes without double-counting provider-inclusive input. Simulate interruption after a reservation and verify durable accounting. Charge retries (including actual transport sends), not only successful logical turns. Do not bypass a budget error with retry, escalation, fallback, or an interrupted-state loop.
- [ ] Surface all independently known blockers on the same run. Add explicit budget increases to `resumeAgentRun` and a reachable user-facing resume path. A regular owner reply is not budget authorization; reopening does not reset spending, the original goal, the current stage, or validated phases. Exercise a saved prerequisite stop that is independently out of budget, and a budget stop during a verifier that resumes without redoing accepted work.
- [ ] Submit and replan reject cycles and unknown dependencies with phase IDs. Exercise a legacy/persisted deadlock, skipped/failed/pending phases, and dependency scheduling. No integration or `COMPLETED` unless all phases are accepted (preserve plan-only behavior).

## Task 2 — Roles, evidence and routing (4, 8–11)

Files: `src/core/orchestrator/{engine,autoclassify,prompts,roleRunner,stateStore}.ts`, `src/core/tools/builtin/read.ts` and file-cache helpers as necessary.

- [ ] Fresh roles including concurrent siblings each see their first read; exact version and fully covered ranges can be elided only if the evidence remains in the current conversation. A discarded/truncated/trimmed read is not evidence. Failed reads and partial edits are not full delivery.
- [ ] Give plan review relevant, bounded observations and a targeted read-only tool. Give each revision the rejected plan, objections/feedback and evidence rather than only discovery reports. Wrap repository/materialized artifacts as untrusted data.
- [ ] An unrelated installed/declared dependency such as `tzdata` does not by itself send the goal to research. Unresolved library/API/version/install questions do. Retain evidence about local/runtime uncertainties without sending generic standard-library implementation work to research.
- [ ] Coder starts with one copy of the assigned criteria/checks, relevant cross-phase boundaries, and a pointer to the approved plan. Keep a compact, authoritative assignment separate from trimmable history and use it for hydrated or cold resume (including old checkpoints), with the latest unresolved findings exactly once. Test resume after the original assignment has fallen out of the saved tail.

## Task 3 — Gate ownership and narrow verification (6, 7)

Files: `src/core/orchestrator/{engine,prompts,autoclassify,roleRunner}.ts` and a focused helper if needed.

- [ ] Authoritative gates run in the harness, not the normal coder loop. Prevent identical automatic reruns only for demonstrably identical command/cwd/interpreter/env/workspace/known inputs; invalidate on source, env, executable, external fixture or gate side effects, and require fresh final acceptance. Never reuse failures or untrustworthy/external context just on string equality. A resumed verifier should consume its existing gate evidence when it is still valid.
- [ ] A signature-only retry with passing focused checks should receive the unresolved prior finding, small incremental change and evidence refs rather than the cumulative phase diff. Keep full evidence retrievable. Narrow paths must not weaken lock/provenance/scope checks or bypass a real unresolved blocker; broader or inconclusive repairs get normal verification. Exercise automatic classifier trivial-skip reachability without changing conservative defaults for nontrivial first audits.

## Task 4 — Exact benchmark environment preflight (2, controller)

Files: `scripts/checkpoint5-hardening.mjs`, `tests/checkpoint5-benchmark.test.ts`.

- [ ] Execute the original workspace `tests/test_cli.py::test_cli_database_environment_precedence` via the exact same selected Python and workspace environment as normal pytest. Use its real pytest-created temporary cwd and its own child `PYTHONPATH` replacement, not a file copied under the frozen directory. Exercise a dependency import that is visible only in the inherited path: a frozen or parent-only import can pass, but preflight must stop before model dispatch.
- [ ] Run that same preflight before a fresh or resumed benchmark, persist/report status/outcome, carry the exact test into the handoff and use it again for final acceptance. Do not change original tests or install anything. Keep the frozen suite separate. Support an offline preflight-only invocation for verification.

## Independent verification

- [ ] Run `npm run typecheck`, `npm run build`, `node --import tsx --test tests/*.test.ts`, and `git diff --check`. Inspect working-tree changes including new files. Run offline probe(s) at relevant persisted/transport boundaries instead of relying solely on model assertions. Report any environment failure separately from implementation and leave findings 12–19 out of scope except shared prerequisites.
