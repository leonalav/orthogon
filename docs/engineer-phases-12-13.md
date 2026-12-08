# Engineering phases 12 and 13

## Starting point

Branch `checkpoint5-harness-fixes` at `9d17f51fccf0a226f0331ab4ae64d7b51bb4e715`. The starting tree contained the checkpoint harness changes and untracked Engineering Mode source, compiled CLI modules, scripts, tests and Phase 2–11 handoffs. Development continued in that checkout.

Initial Windows typecheck passed. The restricted Windows test runner failed during initialization with `uv_os_get_passwd ENOMEM`. The Windows baseline with `ENGINEER_PLE_ROOT` resolved through `refs/comp/data` and `ENGINEER_TEST_COMPILED=1` returned 343 passed, one failed and four skipped out of 348. The responsiveness test measured 175 ms against its existing 150 ms limit. Its isolated rerun returned three passed, zero failed and zero skipped. The network-disabled Ubuntu baseline returned 70 passed, zero failed and zero skipped, including the real parsers, universal PDF attachments and pinned development regressions.

Use these exports in the existing Ubuntu WSL test runtime before running any of the offline commands below.

```bash
export PATH=/root/.local/share/orthogon/engineer-test-runtime/node/bin:/usr/local/bin:/usr/bin:/bin
export ENGINEER_NODE_MODULES=/root/.local/share/orthogon/engineer-test-runtime/project/node_modules
export ENGINEER_PDF_PYTHON=/root/.local/share/orthogon/engineer-test-runtime/geometry/bin/python
export PYTHONPATH=/usr/lib/python3/dist-packages
export ENGINEER_PLE_ROOT=/root/.local/share/orthogon/ple/b3857a3fea39a695e18f845d4a88f29442e96e75
bash scripts/engineer/verify-offline.sh .
```

Node 22.22.3 is installed in both Windows and Ubuntu. Windows Python was CPython 3.14.3 with openpyxl 3.1.2 (MIT) and pypdfium2 5.3.0 (BSD-3-Clause or Apache-2.0, plus dependency terms). The Ubuntu runner reported Linux 6.6.87.2, Python 3.12.3, pypdfium2 5.3.0 with PDFium 145.0.7616.0, Tesseract 5.3.4 and LibreOffice 24.2.7.2. Runtime lookup and the existing pinned helper distributions and redistribution terms are recorded in the Phase 2–11 handoffs. These changes add no runtime dependency or container package.

## Phase 12 local checkpoint

```bash
node dist/index.js /engineer draft run container safe-draft
node dist/index.js /engineer draft run container improve
node dist/index.js /engineer draft run container status
node dist/index.js /engineer draft run container recover
node dist/index.js /engineer evidence run snapshots
bash scripts/engineer/verify-offline.sh . tests/engineer-draft.test.ts tests/engineer-checks.test.ts
```

The first Windows test-first run returned zero passed and three failed because the production model tool was absent. The next test-first run observed the missing Safe draft model role and stale certification after a check definition was replaced. A pagination test also exposed floating-point roundoff (26 mm serialized as `0.026000000000000002 m`). Its expectations use a `1e-12 m` tolerance. The subsequent Windows focused run returned six passed, zero failed and zero skipped. The first combined Ubuntu checkpoint returned 17 passed, zero failed and zero skipped in Node, with a smoke command failure after the test runner exited while its script was being edited. The focused `bash scripts/engineer/verify-offline.sh . tests/engineer-draft.test.ts` rerun returned eight passed, zero failed and zero skipped and completed the CLI smoke step. This checkpoint preceded Phase 13 implementation.

| Criterion | Direct observation |
| --- | --- |
| Safe draft | The model wrote a real workbook, memo and schedule skeleton through the tool. A second process observed all three before the second model call. The guard reported incomplete with otherwise valid formats. An independent openpyxl inspection found a workbook cache of 20. The same model then completed and checked all three. |
| Checked baseline | The synthetic fixture specifies minimum depth 20 mm (0.02 m) and zero-tolerance workbook and memo agreement. The workbook fixture sets its input to 10, uses a live doubling expression and stores 20. Reopening verified file bytes, rule revisions and check evidence. The offline fixture also checkpoints with the live formula as a must-pass rule and inspects Calc's independent result of 20. |
| Checked improvement | 25 mm promoted. 30 mm with a removed workbook and an added candidate-only file was rejected. Saved evidence retained 0.03 m, missing workbook agreement, changed paths and rejection reason. 25 mm remained active byte-for-byte. |
| Rollback | A child exited after replacing the workbook and before replacing the memo. The mixed set failed certification and Hand-in. A second child exited while restoring the deleted schedule. Repeated recovery restored the 20 mm workbook bytes, restored the precisely cased schedule, removed the candidate-only schedule and preserved the unrelated file. A separate test exited before a staged file could be renamed, exposing leftover temporary bytes and an unrecoverable digest mismatch. The recorded transaction ID now identifies and cleans up that temporary file. |
| Interrupted work | A cancelled checkpoint left a completed workbook and an explicitly incomplete memo for the guard. A cancelled candidate retained the baseline, and recovery discarded pending edits. |
| Current evidence | A rule amendment, altered check definition and externally changed deliverable invalidated certification. Snapshot, improvement and objective reads reconstructed multiple records under the cap using the independent `cl100k_base` encoder. Stable map and tool definitions were asserted through the controlled drafting session. |

## Phase 13

```bash
node dist/index.js /engineer review run container fresh-eyes
node dist/index.js /engineer review run container fix FINDING_ID
node dist/index.js /engineer review run container loop
node dist/index.js /engineer review run container status
node dist/index.js /engineer evidence run review-attempts --budget 3000
node dist/index.js /engineer guard run container
bash scripts/engineer/verify-offline.sh . tests/engineer-review.test.ts
```

The first test-first Windows run recorded zero passed and three failed because the review entry point was missing. The Fix test then reached verified finding persistence and failed at the missing Fix entry point. The omitted-rule case initially failed because deterministic verification for a newly discovered rule was unavailable. After adding the exact-quote lookup, its test exposed the parser's retained line terminator. The lookup compares the full record after removing one physical line ending. The loop test failed at the missing loop entry point before it was implemented. The focused WSL checkpoint ran eleven tests with zero failures and skips and passed the compiled CLI smoke step.

| Criterion | Fixture, independent expectation and result |
| --- | --- |
| Isolation | Captured OpenAI-compatible serialized HTTP bodies contained the original task and immutable file-map prefix, no solver sentinels, and only scoped tools. The declared model was the only model invoked. Review requests serialized the existing OpenAI transport's highest mapped effort, `high`. The clean passes had separate persisted attempt IDs and fresh source receipts. |
| Source review and recalculation | A synthetic partial Rev B changes only the Rev A title block. The original minimum and inspection exception remain controlling. Values of 0.2 cm and 20 mm independently imply 0.002 m and 0.02 m. The fresh review recorded both operands and their difference. In a separate fixture a passing solver check reads the 20 mm schedule while the reviewer independently finds 2 mm in the memo. The pinned development workbook at revision `b3857a3fea39a695e18f845d4a88f29442e96e75` has SHA-256 `7f8f6fa9a142f3698f43d49d2c1b4ef7a7e187dfcea835c0eac3609c511da169`. Independent OOXML and openpyxl expectations from Phase 11 are worksheet 2 C10 cache 42 and C5 `%`. The reviewer compared 0.42 to a synthetic memo value of 0.419 and found disagreement. The targeted worksheet reads left the pass incomplete. |
| Findings | The partial addendum fixture returned four findings for the wrong revision, omitted exception, conversion error and disagreement. Each finding retained its exact citations. Both numeric findings carried independent comparison evidence. A reworded duplicate retained its ID and shared the persisted repair cap. Invalid severity and malformed output failed validation. |
| Targeted repair | Changing the memo to the required depth while lowering the schedule to 19 mm was rejected by the original must-pass rule. The corrected memo promoted with the original schedule bytes. A source-cited omission became a new must-pass rule and its exact quote check passed on the published memo. A newly sourced rule survives a rejected artifact repair so Hand-in can report the unresolved obligation. |
| State machine | The clean, blocker, clean, clean loop recorded `1, 0, 1, 2` and stopped. Failed model calls, malformed attempts, incomplete coverage, cap exhaustion and interrupted attempts remain visible. Bounded reads reconstructed findings, attempts and repair history using an independent `cl100k_base` encoder. |
| Deadline | The monotonic clock was forced past its limit before a review, during a reviewer call, during a repair call and after the independent repair operand read. No further attempts were made after those cutoffs. Prior deliverables remained readable and Hand-in reported the persisted deadline and open blockers where applicable. |
| End-to-end | One fixture exercised compiled CLI improvement, status and Hand-in commands with the production review and Fix model sessions. A successful improvement raised the objective to 22 mm and a candidate with 19 mm was rejected. After repair and two clean reviews, both file digests agreed with independently hashed 22 mm outputs. The separate partial-addendum fixture wrote through the draft workflow, identified all four seeded blockers, repaired each via Fix, reopened the run for two clean reviews, and matched both final Hand-in digests. |

Automatic Fix verifies numeric comparisons, revisions with a matching governing quote check, and omissions that can be expressed as a sourced exact-quote check. Other findings stay open when there is no reproducible check that can establish closure. The compiled command uses the configured model. The review API accepts the Contest declaration, monotonic deadline, cancellation signal and provider budget needed by Phase 14.

## Code review regressions

Four Windows regressions reproduced failures before hardening. A failed replacement write allowed a staged skeleton to promote. Unexpected options could inject solver history into a serialized reviewer request. A review could count as clean without reading any deliverable. A reworded finding could downgrade an open Blocker. The candidate completion mark now carries the expected digest, reviewer options are explicitly forwarded, completion requires deliverable read receipts, and a repeated report preserves the highest severity until the issue is resolved.

An additional revision case failed before the revision repair gate was implemented. It now requires a passing current lookup for the exact cited governing quote at the affected output location and a changed output digest.

## Verification runs

Use the Ubuntu WSL environment above, or run from PowerShell with the installed Node and Python runtimes.

```powershell
$env:ENGINEER_PLE_ROOT = (Resolve-Path refs/comp/data).Path
$env:ENGINEER_TEST_COMPILED = '1'
npm run typecheck
npm run build
npx tsx --test tests/engineer-draft.test.ts tests/engineer-review.test.ts
npx tsx --test tests/*.test.ts
npx tsx --test tests/orchestrator-responsiveness.test.ts
git diff --check
```

- Windows typecheck, build and diff checks exited zero. The Phase 13 focused run passed 12 tests with zero failures or skips. The expanded four-repair fixture also passed in isolation against compiled commands.
- The offline focused run passed 23 tests with zero failures or skips, including the formula checkpoint, multiple crash timings, and pinned reviewer workbook comparison.
- The final network-disabled `bash scripts/engineer/verify-offline.sh .` run returned 93 passed, zero failed and zero skipped and passed the compiled CLI smoke check. It exercised the Phase 2–11 regressions, universal PDF attachments, pinned sources, OCR, DXF, BIM, Calc, legacy XLS and the expanded four-defect repair fixture. All five cases skipped on Windows ran in this suite.
- The final Windows full run returned 365 passed, one failed, five skipped and 371 total. The existing responsiveness test measured 220 ms against its 150 ms threshold. Earlier in-progress full runs measured 227 ms and 180 ms. The final isolated rerun passed all three responsiveness cases. The five Windows skips were the real OCR, Calc and legacy XLS cases, including the new draft formula checkpoint.

## Open integration verification

- Run `bash scripts/engineer/verify-offline.sh .` in the actual target task container with declared solver-visible inputs and installed tooling. Ubuntu WSL results are local verification.
- Official PLE smoke and A0 need a configured harness entry and evaluator run. The official smoke entry point is `uv run python -m kit check <entry>` in the PLE checkout.
- Live Stage 2 vision needs `node scripts/engineer/probe-vision.mjs` with an approved Stage 2 binding. Provider thinking and cache pass-through need observed requests and usage from the same proxy.
- General rewrite of an existing rule from a model repair and isolated reviewer-led visual corroboration are outside the verified repair methods. A defect that cannot be resolved through deterministic comparisons or sourced quote checks remains open for Hand-in.
