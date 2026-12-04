# Orchestrator hardening validation

Implemented against the supplied P0–P3 request on 2026-12-04, preserving the pre-existing working-tree changes.

| Area | Implemented behavior |
| --- | --- |
| Termination | Typed owner-block decisions halt immediately; identical consecutive command/blocker signatures halt across changed diffs and integration retries. Spill timestamps do not change failure identity. |
| Phase semantics | Plans declare mutation/read_only. Mutations need meaningful source/test/config changes; read-only roles have inspection and handoff tools. Empty mutations cannot reach a verifier or trivial-diff skip. |
| Continuation | Blocked-session replies retain the run and goal, persist ownerResolution, and resume the paused stage. Approved unlocks and conversation context persist. Integration blocking preserves verified phases. /cancel and /new provide explicit exits. |
| Workspace facts | Node measures Git status, manifests, source/test counts, greenfield state, and large-module signals before planning/discovery/review. |
| Provenance | SHA-256 baselines cover all existing test/contract files, newly frozen P0 files, and external frozen suites. Legacy-test edits require explicit plan authorization when compatibility is requested. Non-Git gates reject Git commands. |
| Locks and paths | New scaffolds retain owning phases and stay unlocked until verification. Repository keys normalize Windows/WSL paths to relative POSIX form before overlap validation. External frozen files use a separate provenance manifest. |
| Verification | Deterministic gates precede phase and integration verifiers. Python projects infer compilation, tests, and executable-package help checks. Small/medium phases route first to verifier_medium, escalating after medium rejection; final integration uses high. Advisory-only findings cannot reject a handoff; retries retain prior blocking findings and the incremental fix diff. |
| Cost and context | Greenfield exploration and unnecessary dependency research are skipped. Structural boundaries and modules above 450 LOC influence planning. Role loops prune at 75% context, cap turns including structured repairs, and send wind-down notices. Verifier prompts retain stable system/repository/plan prefixes. |
| Tool output | Noisy commands retain useful head, diagnostics, exit code, and tail; deterministic capture keeps a bounded rolling tail. Root editable installs are rejected for orchestrator packaging checks. |
| Health | State and completion reports include per-role cache-hit rates, medium-verifier share, added/deleted lines, churn, deterministic bounces, and rejection categories. Unavailable custom-provider pricing is explicitly unknown. |

Validation: TypeScript build and all 178 repository tests passed. Regression coverage is in `tests/orchestrator-p0-p3.test.ts` with updated existing phase/discovery fixtures. `git diff --check` passed for source, tests, and documentation.

Checkpoint 5 ran directly in `/mnt/a/orthotest` without Git initialization. All five original test files match the recorded pre-Checkpoint-5 SHA-256 snapshot. The first live attempt exposed external frozen-path handling; that case now has regression coverage and the same run was resumed. P0 and P1 used `verifier_medium` first; the P1 rejection escalated its focused retry to high. Medium calls represented 5 of 7 verifier calls (71%).

The model run ended `BLOCKED_NEEDS_USER` after one owner-block decision about missing `tzdata` in a subprocess that replaces PYTHONPATH. It exceeded its validation limits (91 calls against 90, approximately 1.72M cumulative tokens against 1.5M), so this does **not** demonstrate clean first-run completion or the requested cost target. P3 and final integration did not receive their final LLM audits. The isolated Python environment was repaired without changing original source dependencies or legacy tests, and independent deterministic validation then passed: all **365 workspace tests**, all **252 frozen v1–v4 tests**, compilation, both CLI help checks, and original/external SHA-256 checks. No Git metadata was created.

Evidence: `.agent/checkpoint5-result.json` and `.agent/checkpoint5-report.md` preserve the model-run outcome; `.agent/checkpoint5-free-validation.json` records the independent checks. WSL temporary directories were recreated from the verified original snapshot when the WSL session restarted. The interpreter uses an isolated PYTHONUSERBASE path under `.agent/benchmark-runtime`; no workspace-root editable install was used.

The provider does not publish pricing for the configured custom model aliases, so the approximately $1.20 target cannot be independently verified. A numeric zero must not be interpreted as free usage.
