# Engineering phases 10 and 11

## Starting point

Branch `checkpoint5-harness-fixes`, HEAD `9d17f51fccf0a226f0331ab4ae64d7b51bb4e715`. The existing working tree contained tracked checkpoint changes, untracked engineering implementation, tests, scripts and handoffs from phases 2–9. Work continued in that tree without resetting any changes.

On Windows the restricted `npx tsx --test tests/*.test.ts` failed at runner initialization (`uv_os_get_passwd ENOMEM`). The same command outside that restriction finished with 307 passing, 9 failing and 15 skipped of 331. The PLE root and real OCR/Calc flags were absent, and the installed Python was missing openpyxl and other previously installed parsers. The requirement file was reinstalled on Windows and Ubuntu before subsequent tests. The Ubuntu runtime needed Python's pip/venv packages restored before reinstalling its existing pinned dependencies.

## Phase 10 — locally verified

Completed the Phase 10 focused offline checkpoint before implementing Phase 11. Run evidence lives under `run/evidence`. The file-map prefix and original index snapshot stay stable. The `governing`, `fact`, `rule`, and `evidence` subcommands and their matching model tools expose the records on reopening. `EngineerIndex.readAndReview` exposes distinct deep-reading and omission-review calls with a stable map prefix and the real tool definitions.

The final focused Ubuntu WSL run exited zero with **8 passed, 0 failed, 0 skipped** after compiling the CLI. The earlier pre-implementation Windows regression recorded 0 passed and 2 failed (missing governing tool and fact method). After adding the initial persistence work, a staged run recorded 3 passed and 1 failed (missing omissions entry point). Final Windows focused run before the multi-page addition was 7 passed, 0 failed, 0 skipped against the compiled CLI.

```bash
export PATH=/root/.local/share/orthogon/engineer-test-runtime/node/bin:/usr/local/bin:/usr/bin:/bin
export ENGINEER_NODE_MODULES=/root/.local/share/orthogon/engineer-test-runtime/project/node_modules
export ENGINEER_PDF_PYTHON=/root/.local/share/orthogon/engineer-test-runtime/geometry/bin/python
export PYTHONPATH=/usr/lib/python3/dist-packages
export ENGINEER_PLE_ROOT=/root/.local/share/orthogon/ple/b3857a3fea39a695e18f845d4a88f29442e96e75
bash scripts/engineer/verify-offline.sh . tests/engineer-facts.test.ts
```

| Criterion | Independent expectation and observed outcome |
| --- | --- |
| Coverage | Text fixture has requirement, long line and exception. Generated PDF has 34 physical pages with the requirement on page 1 and exception on 34. Partial continuation left page 34 unread on reopen, and exhaustion covered pages 1–34. The 5-page drawing with injected page 2 failure kept failures and visual regions separate. |
| Exact citations | Identical line text, wrong location/offset, modified quote, stale digest and unresolved units tested. 20 mm normalized to 0.02 m. Original pinned PDF SHA-256 `14d8463bc8191ca756de1bfb04b6522b5c83f588a3984c969b01248aadbe6109`; direct offline PDFium text-page inspection counted the selected phrase `[1,0]` across its two pages before writing the regression. Compiled CLI verified page 1 and rejected a page-2 citation. |
| Visual confirmation | Controlled independent reads supplied 20 mm, 20 mm, then 21 mm at identical crop coordinates. An unavailable read and another crop could not confirm. The must-pass rule changed unresolved → unchecked → unresolved after reopening. |
| Precedence and omissions | Synthetic Rev A and partial Rev B: only A replaced, B retained; second separate callback found the omitted exception and amended B with reason and stable ID. Unknown conflict and unusable check remain unresolved. |
| Model evidence caps | Independent `js-tiktoken` `cl100k_base` counts entire JSON response (3000 default). Oversized fact and rule reconstructed in order, continuations advanced and invalid/stale pointers failed. Map remained byte-identical across changes and reopening. |

Ubuntu WSL Linux 6.6.87.2, Node 22.22.3, Python 3.12.3, PDFium 145.0.7616.0, Tesseract 5.3.4, LibreOffice 24.2.7.2. No new redistributed parser dependency was introduced. Existing pinned Python packages and licensing are documented in phases 4–9. The offline runner uses `unshare --net` and checks routes and interfaces before compiling and running tests.

Target-container verification, actual live Stage 2 vision, official PLE smoke and A0 remain open.

## Phase 11 — locally verified

The model-free guard is reachable through `ortho /engineer guard <run-dir> <container-root>` and `engineer_guard`. It re-executes saved check definitions on current output bytes, validates the original rule revision and compares the checked digests against the output manifest. The manifest is atomically replaced in `run/hand-in-manifest.json`. The bounded `engineer_evidence` tool exposes checks and the manifest alongside facts, rules and coverage. The CLI uses the same index and evidence implementation.

The guard accepts exact task declarations `Output path:`, `Output directory:`, repeated `Required output:`, `Format:`, repeated `Required archive member:`, and `Final message: required`. The earlier setup parser also extracts supported natural-language path and format instructions. Container paths are resolved under the explicitly selected root with case-sensitive component matching. A missing or conflicting contract remains open. Required directories are inspected recursively, and final messages are checked at `/final_message.md` under the selected root. Regular deliverables and archive members are parsed through the existing engineering readers. Unsupported formats stay unresolved. ZIP contents are read in memory with CRC, path and ambiguity validation. No archive member is extracted to the filesystem.

Check definitions are JSON files. For example, a calculation can use a value from a deliverable line and a previously verified rule fact:

```json
{
  "id": "clearance-calculation",
  "ruleId": "clearance",
  "kind": "calculation",
  "operation": "identity",
  "relation": "at-least",
  "operands": [{"kind":"file", "path":"/submission/memo.txt", "locator":{"line":4}, "unit":"mm"}],
  "target": {"kind":"fact", "factId":"<verified fact ID>"},
  "tolerance": {"value":"0", "unit":"mm"}
}
```

```bash
node dist/index.js /engineer check run container check.json
node dist/index.js /engineer guard run container
node dist/index.js /engineer evidence run checks --budget 3000
node dist/index.js /engineer evidence run manifest --budget 3000
```

Calculation operators are identity, addition and subtraction with compatible dimensions. `agreement` compares cited operands across distinct sources. Spreadsheet operands can cite both an exact value cell and a unit cell. Geometry operands reuse the original indexed query, including measurement method, coordinate frame and unit metadata. Formulas must have a live expression and original numeric cache. The guard independently recalculates a separate copy via the Phase 5 UNO/Calc path and rereads the stored value at the same cell. It preserves the original workbook digest. The deterministic checks cover calculation, agreement, geometry and formula methods. Other rule methods remain unchecked until a suitable check is available.

The first Windows Phase 11 run recorded **0 passed, 2 failed, 0 skipped** (missing check and guard entry points). The first complete offline run of the six initial Phase 11 acceptance tests returned **6 passed, 0 failed, 0 skipped**. On expansion to nine tests the DXF test initially compared a numeric projection result bit-for-bit (0.7620000000030479 m versus hand-derived 0.762 m). The test uses the existing geometry regression's `1e-9 m` numerical tolerance. The full offline run and final Phase 10–11 focused rerun passed.

| Criterion | Independent expectation and observed outcome |
| --- | --- |
| Calculations and geometry | 20 mm = 2 cm = 0.02 m. 1.99 cm fails the minimum, 2 cm and 3 cm pass. Missing units, kg versus length, NaN, and overflowing exponent remain unresolved. DXF length 30 in = 0.762 m from the Phase 8 synthetic placements passes the 700 mm minimum, while the same unitless drawing stays unresolved with the original measurement metadata. |
| Agreement | Synthetic memo at line 1, workbook Results!A1 with units B1 and schedule A2/B2 all normalize to 0.02 m. A nearby decoy is deliberately unchanged. Revised schedule 0.020100 m is allowed by the 0.1 mm tolerance (with documented floating-point roundoff) and 0.020101 m fails. Ambiguous text remains unresolved. Exact locations and current file hashes are persisted. |
| Output contract | Synthetic exact path, required final message, directory and multiple PDF/text outputs exercised. Misplaced or differently cased file, empty file and malformed PDF fail. The generated ZIP has exact required `docs/memo.txt` and `docs/data.json` members. Malformed JSON, CRC corruption, missing required member, escaping member and case-colliding member fail at their paths. Corrected files and archive pass. |
| Live formulas | Synthetic OOXML fixture has `Inputs!A1 * 2`, input 10 and expected cache 20. Input 11 with plausible cache 20 must recalculate to 22 and fail stale-cache verification. Literal substitution, missing and error cache fail. Missing Calc leaves the live-formula check unresolved. Neither recalc nor guard edits original submitted bytes. |
| Pinned workbook | Original SHA-256 `7f8f6fa9a142f3698f43d49d2c1b4ef7a7e187dfcea835c0eac3609c511da169`. Offline original OOXML inspection of sheet 2, C10 gave formula hash `808f4ec40a7cd315875b1bde1881379983e47a40af4718438a6cbbf587c593c4` and cache 42. Separate direct openpyxl read established unit `%` in C5. Production reader resolved the exact value and unit citations, 42% = 0.42, and the synthetic memo comparison passed with 42% and failed with 41.9%. |
| Recovery and evidence | Partial submission persisted a failed manifest. Controlled exception during atomic rename retained the previous complete JSON. Retry published a passing manifest with no duplicates. A throwing model binding received zero calls. Rechecking changed deliverables and amending a rule prevented old evidence from certifying the new revision. Oversized and multi-record checks were reconstructed with the independent `cl100k_base` encoder under the 3000-token cap, with invalidated stale continuations and identical prompt prefix. |

### Verification commands and results

Use the Ubuntu WSL exports above. On the final pinned verification runtime, the Phase 2–11 full focused command passed **70/70 with zero failures and zero skips**, including universal PDF attachments, OCR, Calc, legacy XLS and all pinned development regressions. After tightening unit, method and output-digest matching, the affected tests passed **17/17 with zero failures or skips** in the same isolated network namespace.

```bash
bash scripts/engineer/verify-offline.sh . tests/engineer-checks.test.ts
bash scripts/engineer/verify-offline.sh .
bash scripts/engineer/verify-offline.sh . tests/engineer-facts.test.ts tests/engineer-checks.test.ts
```

The Windows full suite used Node 22.22.3 and CPython 3.14.3 with the pinned development directory and compiled CLI. Both the first full run and the final full rerun passed **344**, failed **0**, skipped **4**, total **348**. The four skipped real OCR, recalculation and legacy-workbook cases ran successfully in the Ubuntu isolated suite. The responsiveness test passed in both Windows full runs with its original 150 ms threshold. The final offline focused invocation including the extra archive CRC and missing-member cases and both rule classifications again passed **17/17 with zero skips or failures**. Windows typecheck, build and `git diff --check` exited zero. The final tracked status matched the original list of modified files, with the new Phase 10–11 implementation, tests and handoff under the prior untracked engineering directories. No gated sources or generated fixture files were added.

```powershell
$env:ENGINEER_PLE_ROOT = (Resolve-Path refs/comp/data).Path
$env:ENGINEER_PDF_PYTHON = (Get-Command python).Source
$env:ENGINEER_TEST_COMPILED = '1'
npm run typecheck
npm run build
npx tsx --test tests/*.test.ts
git diff --check
```

### Runtime and outstanding verification

No new third-party dependencies were added by these phases. The existing Python requirements were restored on both platforms. Windows installed the already pinned openpyxl 3.1.2, et-xmlfile 1.1.0, xlrd 2.0.1, ezdxf 1.4.4, IfcOpenShell 0.8.5 and Trimesh 4.11.3 alongside PDFium 5.3.0 and Pillow 12.3.0. Ubuntu used the corresponding pinned distributions, Pillow 10.2.0, xlwt 1.3.0 and the existing system UNO bridge. The ZIP reader adds only Python standard-library usage. See the earlier phase handoffs for parser redistribution terms and declared task-container tooling. Runtime lookup remains `ENGINEER_PDF_PYTHON` (system Python fallback), with `ENGINEER_SOFFICE` for the Calc executable.

Actual target-container verification still requires `bash scripts/engineer/verify-offline.sh .` there with its installed Node, parser, OCR and Calc tooling and solver-visible pinned development sources. Official PLE smoke, A0 and live Stage 2 vision remain outstanding from earlier phases. No actual target-container performance or competition result is asserted.

The staged pre-implementation failures are recorded above. The later supplementary assertions for individual format failures, locator edge cases and boundary conditions were run on the implementation; separate red runs against the original starting tree were not captured for every supplementary assertion.
