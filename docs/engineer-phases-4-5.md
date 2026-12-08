# Engineering drawing and spreadsheet evidence

## Local use

Install Node dependencies with `npm ci` and install
`scripts/engineer/requirements.txt` in the Python environment selected by
`ENGINEER_PDF_PYTHON`. The defaults are `python` on Windows and `python3`
on Linux. Install Tesseract and its English data for OCR. The reader uses
`ENGINEER_TESSERACT` or resolves `tesseract` on PATH. Recalculation and
legacy formula conversion use LibreOffice Calc and its system Python UNO
module. Set `ENGINEER_SOFFICE` to override the `soffice` executable.

```text
node dist/index.js /engineer setup input new-run task.txt
node dist/index.js /engineer map new-run
node dist/index.js /engineer search new-run "18 mm"
node dist/index.js /engineer render new-run FILE_ID --page 4 --scale 0.5
node dist/index.js /engineer render new-run FILE_ID --page 4 --box 134,116,149,146 --scale 4
node dist/index.js /engineer sweep new-run FILE_ID
node dist/index.js /engineer inspect new-run CROP_ID "Read the dimension."
node dist/index.js /engineer inspect new-run CROP_ID "Read the dimension." --confirm EVIDENCE_ID
node dist/index.js /engineer visual-evidence new-run EVIDENCE_ID
node dist/index.js /engineer read new-run BOOK_ID --range "'Hidden Sheet'!A1:D20"
node dist/index.js /engineer recalculate new-run BOOK_ID checked.xlsx
```

PDF bounds use displayed top-left coordinates after crop and rotation.
Standalone images use original pixels. The output includes original source
bounds, displayed region, exact raster dimensions, and transform
`[sx, sy, tx, ty]`. Crop pixels equal `[sx*x + tx, sy*y + ty]`.
Fractional crop edges enclose the requested region on the rendered pixel grid.
Original files needed for cropping or XLSX recalculation are stored privately
in the run with SHA-256 verification. Keep the run directory with the inputs.

Setup indexes top-level scanned PDF images with positioned local OCR and
retains vector text and table records. Scans embedded inside PDF Form
XObjects are flagged for visual inspection and require a sweep or targeted
crop. Full-sheet overview is a navigation aid. Sweeps persist text, page
coverage, image observations, and unresolved regions. Corroboration compares
independent calls for the same question and crop, requiring matching wording,
value, units, and an unambiguous region match within two source units.
The engine exposes evidence as data for Phase 10 rule evaluation.

The optional Stage 2 binding uses the declared `MODEL_API`, plus
`MODEL_BASE_URL` and `MODEL_API_KEY` (with the OpenAI endpoint and key
aliases). Each request carries one crop and its question. Attempt records
include source region, model, dimensions, capability, usage, and the
provider-reported charge when available. A successful response without
provider cost records the missing pricing basis. Reproduce the live probe
with `node scripts/engineer/probe-vision.mjs`; it generates synthetic crops
at 256×256, 768×512, and 1536×1024. Keep gated fixture work offline.

The CLI and the exported `createEngineerTools` use the same index.
`engineer_render`, `engineer_inspect`, `engineer_sweep`,
`engineer_visual_evidence`, and `engineer_sweep_read` return JSON text.
The two evidence reads support continuations. Engineering stage-runner
registration is a later integration, as in Phases 2 and 3. The universal
attachment registry exposes its existing PDF search and read pair.

Workbook records keep formula, cache, comment, and named-range evidence
with original sheet and cell locators. Numeric OOXML cache text preserves its
original lexeme. A cache state and value type interpret the lexeme. Shared
formulas expand with openpyxl and array expressions are exposed at their
stored anchors. Threaded comments and unreadable sheets produce diagnostics.
CSV reads include each decoded value and exact field lexeme, with logical
cells and physical line spans. Use `--lines` for the exact decoded CSV
source, including BOM and original line endings. CSV dialect detection
compares repeated widths for comma, semicolon, tab, and pipe. Supported
encodings are UTF-8 with or without BOM and BOM-marked UTF-16.

Use one inclusive sheet-qualified A1 selection per workbook read. Quote
sheet names with spaces and double internal apostrophes. Repeat a selection
with `--continue` to resume. The default 3,000-token limit counts the full
serialized JSON response, including coordinates and cursor metadata.

For legacy XLS, xlrd reads original BIFF values, and the Calc conversion
supplies reconstructed formulas. The XLS adapter records the conversion
limitation with its results. A failed converter leaves original values
available. The synthetic XLS regression uses independently checked BIFF8
from xlwt. XLSM evidence reads XML without executing macros. The public
inventory and release metadata contain no XLSM output declaration. Macro
package preservation and XLSM recalculation remain unverified.

The recalculator uses a private profile and a local UNO pipe with
`--headless --nologo --nodefault --norestore`. It opens a read-only copy
with `MacroExecMode.NEVER_EXECUTE` and `UpdateDocMode.NO_UPDATE`, calls
`calculateAll()`, and exports `Calc MS Excel 2007 XML`. It reopens the
result to check formula addresses and expressions and the presence of
stored results before publishing a new XLSX. A separate regression inspects
the output ZIP/XML and checks results against known arithmetic.

## Verification commands

Starting branch `checkpoint5-harness-fixes` was at
`9d17f51fccf0a226f0331ab4ae64d7b51bb4e715`. The working tree already
contained Checkpoint 5 edits, Phases 2–3, and universal PDF attachments.
Build verification kept the related outputs and preserved unrelated
generated files from the starting tree.

```powershell
$env:ENGINEER_PDF_PYTHON = (Get-Command python).Source
$env:ENGINEER_PLE_ROOT = (Resolve-Path refs/comp/data).Path
npm run typecheck
npm run build
npx tsx --test tests/engineer-files.test.ts tests/engineer-pdf.test.ts tests/pdf-attachments.test.ts tests/engineer-visual.test.ts tests/engineer-spreadsheets.test.ts tests/engineer-ple-spreadsheets.test.ts
npx tsx --test tests/*.test.ts
git diff --check
```

Run the offline suite in Ubuntu after installing dependencies. When the
checkout is mounted from Windows, set `ENGINEER_NODE_MODULES` to the Linux
installation of the same project dependencies. Point `ENGINEER_PLE_ROOT`
at the pinned snapshot root containing `tasks`. With the dependencies
installed in normal Linux lookup locations, run:

```bash
export ENGINEER_PDF_PYTHON=/usr/bin/python3
export ENGINEER_PLE_ROOT=/root/.local/share/orthogon/ple/b3857a3fea39a695e18f845d4a88f29442e96e75
bash scripts/engineer/verify-offline.sh .
```

The script prepares a fresh scratch copy, checks that its network namespace
contains only loopback and has no route, runs the six test files with real
OCR, XLS and Calc enabled, builds, and exercises the compiled range command.

| Run | Pass | Fail | Skip | Exit |
| --- | ---: | ---: | ---: | ---: |
| Original Windows full suite, with the pinned PLE PDF | 289 | 1 | 0 | 1 |
| Final Windows full suite, with pinned development files | 300 | 1 | 3 | 1 |
| Final Windows focused suite, with pinned development files | 23 | 0 | 3 | 0 |
| Isolated Windows `tests/orchestrator-responsiveness.test.ts` | 3 | 0 | 0 | 0 |
| Network-disabled Ubuntu focused suite, with pinned development files | 26 | 0 | 0 | 0 |

The Windows full-suite failure was the existing event-loop timing
assertion. It measured 187 ms before edits and 211 ms on the final run,
against the 150 ms limit. An intermediate post-edit run measured 172 ms.
The final Windows full suite skipped the three real-runtime cases for OCR,
Calc recalculation and legacy XLS. All three ran in the Ubuntu suite.
`npm run typecheck`, `npm run build`, the compiled offline smoke check,
and `git diff --check` exited zero. Windows logs are local under
`.agent/engineer-phases45-*-final.log` and
`.agent/engineer-phases45-windows-baseline.log`.

## Acceptance evidence

| Criterion | Evidence |
| --- | --- |
| Drawing vector and OCR provenance | The mixed PDF contains independent vector title, sheet, revision, repeated dimensions and bitmap-only text. The test checks source type, page label, text and region, including another copy of the value on a different sheet. The pinned development PNG has SHA-256 `4718ba769559930354c60af6b4c109fa1d65af45f0f67cb676f7574ca8188674`, 1600×1100 pixels and an independently measured label region `[901,895,937,903]`. |
| Rendering and transform | A rotated PDF crop uses physical page 4, label A-22, rotation 90°, CropBox `[20,30,300,270]`, known glyph geometry, and a 1-pixel raster tolerance. PNG crops verify original source pixels and white compositing at neighboring regions. A reopened run resolves the same crop after the input path disappears. |
| Sweep and independent reads | The sweep tests check five physical pages, exact values and units, region locators, retry persistence, and a bitmap-only exception. The one-shot stub captures the declared model, question and exact PNG. The model-facing tool result and persisted evidence contain text only. A single read and a disagreeing read remain unresolved. |
| Offline and failure handling | Scoped OCR fault leaves vector evidence and another OCR page accessible. A rejected model request records a diagnostic without losing prior reads. Stage 2 live acceptance, usage, and cost remain open because the endpoint and credentials were absent. |
| Workbook fidelity | Synthetic XLSX/XLSM verify hidden and very hidden sheets, hidden rows, merges, names, comments, and repeated values. The pinned hydrology workbook has SHA-256 `7f8f6fa9a142f3698f43d49d2c1b4ef7a7e187dfcea835c0eac3609c511da169`. Its second sheet C10 cache is 42 and the formula digest comes from the original worksheet XML. |
| Formula and cache states | The synthetic package defines literal numeric text, zero, false, empty and nonempty text caches, errors, missing caches and blanks. Source expressions include a cross-sheet formula, shared formula and array anchor. |
| CSV, XLS and bounded reads | The model tool tests assert logical rows, original CSV quoting and multibyte text, source line spans, stable item order and exact reconstruction using an independent tokenizer. Synthetic XLS retains original value 21 and Calc reconstructs `=A1*2`, independently verified against the BIFF opcode stream. The pinned CSV regression checks the original source digest and first-cell text digest. |
| Offline recalculation | The generated copy updates 999 and 888 to 42 and 43. Independent ZIP/XML reopening verifies both expressions and the stored answers. The original hash stays identical. The missing-engine case reports an unavailable check and produces no output. |

Synthetic fixture definitions and the independent expected values are in
the linked tests. Pinned source paths come from the declared development
split. The test assertions retain hashes and locators for gated contents.
[Visual regressions](../tests/engineer-visual.test.ts) ·
[Spreadsheet regressions](../tests/engineer-spreadsheets.test.ts) ·
[Workbook generator](../tests/fixtures/engineer-workbooks.py) ·
[Pinned spreadsheet regressions](../tests/engineer-ple-spreadsheets.test.ts)

## Runtime and redistribution

The Windows suite used Node 22.22.3 and CPython 3.14.3. Ubuntu WSL used
Linux 6.6.87.2-microsoft-standard-WSL2, Node 22.22.3, and system Python
3.12.3. The following distributions were exercised through local runtime
lookup. The repository ships source and a requirements file.

| Component | Exercised distribution | Applicable terms |
| --- | --- | --- |
| pypdfium2 / PDFium | 5.3.0 wheel / 145.0.7616.0 on both hosts | BSD-3-Clause / Apache-2.0 wrapper and PDFium/third-party notices supplied by the wheel. Retain license and third-party notices in redistribution. |
| Pillow | Ubuntu `10.2.0-1ubuntu1.5`, Windows wheel 12.3.0 | HPND-style Pillow license for 10.2.0 and MIT-CMU for 12.3.0. Preserve the license and notices for bundled codecs if distributing wheels. |
| Tesseract / English data / Leptonica | Ubuntu `5.3.4-1build5` / `1:4.1.0-2` / 1.82.0 | Apache-2.0 engine and trained data, BSD-2-Clause Leptonica. Retain the package notices. |
| openpyxl / et_xmlfile | Ubuntu `3.1.2+dfsg-6` / `1.0.1-2.1`; Windows PyPI 3.1.2 / 1.1.0 | MIT for both distributions. Retain copyright and license notices. |
| xlrd / xlwt | Ubuntu `2.0.1-2` / `1.3.0-4` | BSD-3-Clause. Retain distribution notices. xlwt is used only by the fixture generator. |
| LibreOffice Calc / Python UNO | Ubuntu `4:24.2.7-0ubuntu0.24.04.7`, engine 24.2.7.2 | LibreOffice MPL-2.0 and LGPL-3.0-or-later licensing and distribution-specific third-party terms. It runs as an installed external process. |
| pngjs / tiktoken | npm 7.0.0 / 1.0.22 | MIT, with the package notices retained. |

Dockerfile declarations from Phase 1 are inventory evidence. Official PLE
smoke, A0 baseline, and actual target-container verification remain open.
