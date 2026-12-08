# /engineer source indexing and text PDFs

## Run locally

Install Node dependencies with `npm ci`. Install the pinned PDF parser in the
Python environment that will run the helper.

```powershell
python -m pip install -r scripts/engineer/requirements.txt
$env:ENGINEER_PDF_PYTHON = (Get-Command python).Source
npm run build
node dist/index.js /engineer setup .\inputs .\run-1 .\task.txt
node dist/index.js /engineer map .\run-1
node dist/index.js /engineer search .\run-1 "clearance"
node dist/index.js /engineer read .\run-1 <file-id> --pages 1:3
```

Use a fresh run directory outside the input tree. Its parent must exist. The
same subcommands are available in the local TUI. Hand-in declarations in
`task.txt` can use `Output path: ...`, `Format: ...`, or direct instructions
such as `Save to "results/Design.PDF" as PDF.` The setup record keeps the
original task and declaration lines for later resolution.

To attach a PDF in Code, Ask, Plan, or Orchestrator, type or copy its file
path, press `Alt+V`, and enter your request. You can also attach a PDF before
submitting `/engineer setup` to include it in the file map. Chat modes use
`pdf_search` and `pdf_read` to retrieve passages from a local index. These
tools cap each response at 3,000 tokens and work with text-only models.
The application retains the extraction in its local data directory for
follow-ups and resumed runs. Scans and drawings still require visual
inspection. The PDF parser installation above applies to all modes.

`file-map.json` is the immutable prompt-prefix block. It sorts files by
relative path and derives each ID from that path. SHA-256 hashes cover the
original bytes and are independent of the paths. Each ID has a separate JSON
file with its extraction and diagnostics. Revision hints retain their source
cues and both documents stay searchable. Text reads preserve original line
endings and use one-based lines and one-based, end-exclusive UTF-16 columns.

`createEngineerTools(index)` supplies the `engineer_search` and `engineer_read`
tool definitions for the engineering stage runner. This release ships their
execution through the search and read API and the local commands. Registration
with the engineering stage runner is separate from the chat attachment
tools.

The bounded response is the compact UTF-8 JSON object returned by the model
tool. `tiktoken@1.0.22` counts ordinary `cl100k_base` tokens for the complete
serialized object, including punctuation, Unicode escapes where applicable,
file IDs, locators, record offsets, and the continuation. The terminal adds a
newline to its copy of the JSON. `cl100k_base` is the defined budget metric
across providers. The default is 3,000 tokens. An independently instantiated
encoder checks the actual model tool output, and known phrases verify token
counts independently of pagination.

Repeat the same query or range with `--continue POINTER` until the response
omits `continuation`. A pointer belongs to its extraction snapshot and
selection. A malformed cursor returns `INVALID_POINTER`, a cursor for a
different snapshot or selection returns `STALE_POINTER`, and a limit that
cannot fit a single item fragment plus its cursor returns `BUDGET_TOO_SMALL`.
Large uninterrupted records use bounded tokenizer probes and may paginate
early. Concatenate the returned text slices in order to recover a record.

## PDF extraction and citations

The TypeScript adapter locates `scripts/engineer/pdf_extract.py` relative to
the package root from either `src` or `dist`. It uses `ENGINEER_PDF_PYTHON` as
an executable path, with `python` on Windows and `python3` on Linux as defaults.
The adapter passes source bytes over stdin. PDFium loads a local wheel and
returns extraction JSON over stdout. Keep the two helper scripts beside each
other in deployments.

Physical pages, table indices, rows, and columns are one-based. PDF page labels
are captured when available. Explicit printed footer labels of the form
`Page N` or `Page N of M` are recognized as a fallback. Bounding boxes use
`[left, top, right, bottom]` in PDF points relative to the displayed crop's
top-left corner after page rotation. Text hit boxes enclose the matched glyphs.
Cell boxes describe the ruled cell. A stored record and zero-based UTF-16
offset identify the exact quotation in its extracted text. On a page read,
page markers and cells appear alongside positioned text. Concatenating the
`text` records reconstructs the stored positioned page text.

The adapter handles ruled tables with at least two rows and two columns.
Borderless tables and merged cells lack a verified cell-extraction contract.
Raster objects and drawing paths can flag a page for visual inspection while
its text and cells remain available. The PDF reader leaves visual interpretation
to the later visual adapter. A page can be `extracted`, `empty`, or `failed`.
The file map and bounded reads carry page-local diagnostics.

## Reproduce the regressions

On Windows, run the synthetic suite with the installed Python environment
above. Set `ENGINEER_PLE_ROOT` for the explicit pinned fixture run.

```powershell
npm run typecheck
npm run build
npx tsx --test tests/engineer-files.test.ts tests/engineer-pdf.test.ts
npx tsx --test tests/*.test.ts
$env:ENGINEER_PLE_ROOT = (Resolve-Path 'refs/comp/data').Path
npx tsx --test tests/engineer-pdf.test.ts
git diff --check
```

The Linux run used Ubuntu 24.04 WSL2, kernel `6.6.87.2-microsoft-standard-WSL2`,
Node `22.22.3`, CPython `3.12.3` and the Linux x86-64 wheel noted below. Install
the same dependencies in a Linux checkout before entering the network
namespace. Use the local pinned snapshot parent directory, which contains
`tasks/`.

```bash
npm ci
python3 -m venv .venv
.venv/bin/python -m pip install -r scripts/engineer/requirements.txt
export ENGINEER_PDF_PYTHON="$PWD/.venv/bin/python"
export ENGINEER_PLE_ROOT=/root/.local/share/orthogon/ple/b3857a3fea39a695e18f845d4a88f29442e96e75
unshare --net bash -ec '
  ip -brief addr
  test -z "$(ip route show)"
  test "$(ip -o link show | wc -l)" -eq 1
  node --import tsx --test tests/engineer-files.test.ts tests/engineer-pdf.test.ts
'
```

Use root or `unshare --user --map-root-user --net` on systems that permit
unprivileged user namespaces. The observed namespace had only a down loopback
interface and zero routes. The complete setup, search, and read tests ran
inside it.

The synthetic PDF generator makes labeled, text-only, mixed, image-only,
rotated/cropped, and empty pages. The suite injects a parser error on page 2.
[Synthetic fixture generator](../tests/fixtures/engineer-pdf.ts)

The explicit real-file regression uses
`tasks/backfeed-energization-reply/environment/files/Equipment/Norstead_NPC-38_DNP3_Device_Profile.pdf`
from the declared development split at revision
`b3857a3fea39a695e18f845d4a88f29442e96e75`. The test checks source SHA-256
`14d8463bc8191ca756de1bfb04b6522b5c83f588a3984c969b01248aadbe6109`.
Poppler 26.11.0 rendered both pages at 144 dpi for visual inspection. On page 1,
the requirement below the third table was checked at approximately
`[60.5, 722.5, 368.5, 732]` with a 2.5 pt tolerance. The Frequency row's Units
cell in the second table read `Hz`. Its grid boundaries were
`[446, 526, 546, 544]` with a 1 pt tolerance. The adjacent row and column each
fail that same assertion. The PDF supplies no page label for that citation.
The full requirement is checked by a hash of the wording read on the original.
[PLE regression](../tests/engineer-pdf.test.ts)

## Dependency and redistribution evidence

The verified parser is `pypdfium2 5.3.0` with upstream PDFium
`145.0.7616.0`. The Windows x64 wheel ran with CPython `3.12.13` and the
Linux wheel `pypdfium2-5.3.0-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl`
ran with CPython `3.12.3`. The Linux wheel SHA-256 is
`b3ff1071e9a782625822658dfe6e29e3a644a66960f8713bb17819f5a0ac5987`.
The wheel declares zero Python runtime requirements. Keep the full
`pypdfium2-5.3.0.dist-info/licenses` directory with any redistributed wheel.
[Pinned distribution](https://pypi.org/project/pypdfium2/5.3.0/#files)

| Notice in the tested platform wheels | Terms to carry through redistribution |
| --- | --- |
| pypdfium2 | Apache-2.0 or BSD-3-Clause for binding code. Retain the applicable license, notices and disclaimers. Apache redistribution also requires marking changed files and carrying applicable NOTICE material. CC-BY-4.0 applies to licensed documentation and requires attribution and an indication of changes when shared. |
| PDFium and pdfium-binaries | PDFium BSD-3-Clause requires notices and disclaimers in source and in accompanying binary materials, with its non-endorsement clause. The binary-packaging notice is MIT and must accompany copies or substantial portions. |
| Abseil and LLVM libc | Apache-2.0 for Abseil and Apache-2.0 with LLVM exceptions for LLVM libc. Preserve the licenses, applicable NOTICE material, exceptions, and change notices. |
| Anti-Grain Geometry 2.3, fast_float, Little CMS | AGG 2.3 requires its copyright in every copy. fast_float has an MIT notice. Little CMS uses an MIT-style notice. Retain both notices and disclaimers. |
| FreeType and ICU | Keep the FreeType Project License and binary acknowledgement/disclaimer. ICU uses Unicode License V3, which requires its copyright and permission notice with copies or accompanying documentation. |
| libjpeg-turbo | Retain IJG, modified BSD-3-Clause and embedded zlib notices. The included guide describes source change notices, the IJG binary-documentation acknowledgement, and non-endorsement terms. |
| OpenJPEG, libpng, libtiff, zlib | Keep OpenJPEG's BSD-2-Clause notices and disclaimer. Preserve the PNG Reference Library License and mark changes to source as required. Preserve libtiff notices with software and documentation and honor its publicity clause. Preserve zlib's origin, altered-source and source notice terms. |
| tiktoken | MIT. Keep the copyright and permission notice with redistributed copies or substantial portions. |

Python wheels and gated PDFs are local dependencies. The repository change
includes the helper sources, dependency pin and synthetic generator.

## Native harness baseline

The starting branch was `checkpoint5-harness-fixes` at
`9d17f51fccf0a226f0331ab4ae64d7b51bb4e715`. It had working-tree changes
for Checkpoint 5 across the agent and model calls, orchestrator planning,
roles, gates and budgets, file state and read evidence, provider configuration,
benchmarks, audit documentation, tests and corresponding generated output.
The pre-edit path inventory is in `.agent/engineer-start-status.txt`. The
starting suite passed 277 tests and failed one Windows timing assertion
in `orchestrator-responsiveness.test.ts` with a 234 ms event-loop delay.
Official PLE smoke, A0 baseline, and target-container verification are pending.

## Verification results

Phase 2 passed its five focused tests and typecheck on Windows before work
began on the PDF adapter. The final route-free WSL run verified both phases,
including the pinned PLE fixture.

| Platform and command | Pass | Fail | Skip |
| --- | ---: | ---: | ---: |
| Windows, `npx tsx --test tests/engineer-files.test.ts` before Phase 3 | 5 | 0 | 0 |
| Windows, `node --import tsx --test tests/engineer-pdf.test.ts` with the local PLE root | 3 | 0 | 0 |
| Ubuntu WSL2 without network, `node --import tsx --test tests/engineer-files.test.ts tests/engineer-pdf.test.ts` | 8 | 0 | 0 |
| Windows, `npx tsx --test tests/*.test.ts` with PLE and the original pytest interpreter | 285 | 1 | 0 |

On Windows 11 23H2 build 22631 and Node 22.22.3, `npm run typecheck`,
`npm run build`, and `git diff --check` all exited zero. The compiled
`dist/index.js` also passed a setup, search and line-read smoke test. The
full-suite failure was the same event-loop assertion as the baseline,
at 174 ms against a 150 ms threshold. The Windows PDF parser ran from
the cached pinned wheel with `uv --offline`. The WSL run isolated network
access at the OS level.
