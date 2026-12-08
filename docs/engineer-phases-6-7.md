# /engineer Phases 6 and 7

## Read and cite

Use the compiled entry point from the repository root. Create a fresh run for each scan.

~~~bash
node dist/index.js /engineer setup INPUT RUN task.txt
node dist/index.js /engineer map RUN
node dist/index.js /engineer search RUN 'literal phrase'
node dist/index.js /engineer read RUN FILE_ID --record 4
node dist/index.js /engineer read RUN FILE_ID --records 4:7
node dist/index.js /engineer read RUN FILE_ID --section 18
node dist/index.js /engineer read RUN FILE_ID --lines 35:55
node dist/index.js /engineer read RUN FILE_ID --view head --count 20
node dist/index.js /engineer read RUN FILE_ID --view tail --count 20
node dist/index.js /engineer read RUN FILE_ID --view errors --context 2
~~~

The model tool API provides the same selections through `engineer_search`
and `engineer_read` from `createEngineerTools`. Record indexes are zero-based.
Line and record ranges are inclusive. Repeat the original request with the returned
pointer (`--continue` in the CLI) for the next page. Set the cap through `budget`
or `--budget`. The 3,000-token `cl100k_base` default includes the entire
serialized response. Concatenate text in page and item order. The `offset`
counts UTF-16 code units from the start of the record.

- **DOCX.** Cite the returned file ID and record index along with the package
  part and paragraph. Paragraph, table and text-box numbers are one-based
  in XML order per part. Rows and cells are one-based within the enclosing
  table and row. Original and revised records preserve the edited spans
  with XML ID, author, date and insertion or deletion state where available.
  Edit offsets are zero-based and half-open within the corresponding
  paragraph. Comments cite their own part and ID. One anchor is inline.
  Multiple anchors use an inclusive `anchorRecords` range. Anchor columns
  address the revised paragraph and are one-based with an exclusive end.
  Part-level diagnostics identify unreadable XML independently.
- **Email.** Phase 1 inventoried 56 project EMLs and zero MSG or MBOX
  files. There are 63 EMLs across all inventoried file roots. The MIME
  path starts at `1` with one-based child numbers. Decoded body lines retain
  their line endings, and optional whitespace followed by `>` marks a
  quote. Line numbers advance across selected body parts. `partLine`
  appears when the line number within a part differs. Alternatives prefer
  plain text and fall back to HTML source. Date provenance includes the raw
  header and its ISO timestamp when the offset is known. Threads follow
  Message-ID, In-Reply-To, and References. Dated reply edges produce
  revision candidates with header evidence. The map records the original
  attachment filename, parent ID and MIME path along with SHA-256 of
  decoded attachment bytes. Those bytes live under the attachment ID inside
  the run. Structured unencoded MIME attachments whose byte stream is
  unavailable through the parser receive a diagnostic.
- **Text.** UTF-8 reads preserve CRLF, CR, LF and a final unterminated line.
  Lines and columns start at one, and the end column is exclusive.
  Columns count UTF-16 code units. Each ATX heading starts a section in
  TXT and Markdown and the next ATX heading ends it. Select a repeated
  heading by its line in the map.
- **Source.** Relative paths give the source tree. Python outlines include
  named functions, methods and classes. The TypeScript parser supplies
  syntax-only outlines for JS, JSX, MJS, CJS, TS, TSX, MTS and CTS. It covers
  named function and class declarations, methods, constructors, accessors,
  interfaces, aliases, enums and namespaces. Each symbol has its file ID,
  stable ID, named scope, inclusive line range, and start and exclusive end
  columns. Read the line range to recover the physical source lines.
  Recognized code extensions without an outline parser receive a diagnostic.
  The ordinary Read tool truncates long lines and the workspace LSP depends
  on local servers. These adapters share the engineering line and
  continuation contract and parse source without loading the project.
- **JSON.** Validation preserves original line text, including duplicate
  keys and numeric lexemes. Errors use one-based physical lines and
  one-based UTF-16 columns. EOF diagnostics can point after the last
  character or to the empty line created by the final line break.
- **Logs.** Head and tail default to 20 lines. The errors view matches
  case-insensitive whole words `error`, `fatal`, `critical` and `panic`.
  It includes two lines on either side by default. Context is clipped
  at the file boundaries and overlaps appear once in source order. Use
  `context: 0` for just the matching lines and `lines` to read omitted
  source. The complete log is saved under its file ID inside the run.

## Replay

Install the npm lockfile dependencies before disabling networking. Set
`ENGINEER_PLE_ROOT` to the pinned snapshot directory containing `tasks`.
With the Phase 2–5 readers installed, run in Ubuntu or the target container.

~~~bash
export ENGINEER_PLE_ROOT=/root/.local/share/orthogon/ple/b3857a3fea39a695e18f845d4a88f29442e96e75
export ENGINEER_PDF_PYTHON=/usr/bin/python3
bash scripts/engineer/verify-offline.sh .
~~~

For a Windows-mounted checkout, set `ENGINEER_NODE_MODULES` to the Linux
npm installation. If pypdfium2 resides in a separate installation directory,
add it to the Ubuntu test environment's `PYTHONPATH`. The script stages
the code and fixture manifest, checks that the network namespace has
only loopback and no route, typechecks, builds, and runs the eight focused
files serially with real OCR, Calc and legacy XLS readers. The last step
exercises the compiled CLI. Pass test paths after the checkout path to
select a subset.

~~~powershell
$env:ENGINEER_PDF_PYTHON = (Get-Command python).Source
$env:ENGINEER_PLE_ROOT = (Resolve-Path refs/comp/data).Path
npm run typecheck
npm run build
$env:ENGINEER_TEST_COMPILED = '1'
npx tsx --test tests/engineer-documents.test.ts tests/engineer-technical.test.ts
npx tsx --test tests/*.test.ts
git diff --check
~~~

An unset `ENGINEER_PLE_ROOT` runs the synthetic cases alone. Acceptance
uses all five pinned tests. They retain source hashes and locators from
independent inspection of the manifest's development inputs.
[Fixture manifest](../refs/comp/phase1/fixtures.json) · [Declared split](../refs/comp/phase1/split.json)

## Acceptance evidence

The starting branch was `checkpoint5-harness-fixes` at
`9d17f51fccf0a226f0331ab4ae64d7b51bb4e715`. The working tree already
held modified Checkpoint 5 sources, compiled output, package manifests
and tests. Earlier Engineer source, scripts, docs, tests and compiled
readers were untracked. The per-file capture is in
`.agent/engineer-phases67/starting-tree.txt`. The pre-edit Windows suite
ran 304 cases with 298 passes, three failures and three skips. Its event
loop test measured 186 ms against 150 ms. The other two failures reported
missing openpyxl for shared formulas. The prior configured Windows run
had 300 passes, one failure at 211 ms, and three skips.

The table's command is `bash scripts/engineer/verify-offline.sh . <test-file>`
or the combined invocation above. The platform is route-free Ubuntu 24.04
WSL2, kernel 6.6.87.2, Node 22.22.3. The tests use real parsers and independent
fixture construction or inspection. The shared-contract row describes
assertions across the other rows.

| Criterion | Fixture and checked result |
| --- | --- |
| 6.1 Word structure | One test in `engineer-documents.test.ts` with `fixtures/engineer-docx.py`. Verifies the styled heading, split body runs, exact table row and cell, box, header and footer. Search and reopened record reads resolve the target. The identical neighboring cell fails the target's locator assertion. |
| 6.2 Comments and changes | Three tests use independently assigned edit IDs, dates and authors, a comment range, malformed XML and a reserved DEFLATE block. Historical and revised values resolve to paragraph 7. The comment resolves to its part and anchor. Dense edit and anchor metadata remains reachable. Readable parts survive package-part faults. |
| 6.3 Email | Two generated MIME tests cover old and overridden instructions, the quoted copy, exact body and quote positions, encoded headers, timezone, reply and date evidence, and an unrelated same-subject message. Duplicate Unicode names produce distinct hashed attachments, and the CLI reads one through its CSV adapter. Malformed transfer data produces a diagnostic. A path-like name stays in the run and an encoded EML attachment keeps its byte hash and own adapter. |
| 6.4 Text and pinned reads | Four tests cover repeated sections and exact mixed endings across pages, then pinned Word (`word/document.xml` ¶1), EML (MIME `1` line 1 and Date) and Markdown (line 1 and section 1–4). Hashes and locators match independent inspection. |
| 7.1 Source | Four tests in `engineer-technical.test.ts` cover nested TS, JS and Python, same-name scopes, multiline declarations, decoys, malformed and unsupported source, unavailable Python, and a JS Unicode separator. Pinned Python targets independently inspected AST lines 35–55. |
| 7.2 JSON | Two tests use generated and pinned JSON. Duplicate keys, escapes, original number lexemes, deep nesting and mixed endings survive. Errors resolve after multibyte text and at EOF. The pinned original and line 2 match independently calculated digests. |
| 7.3 Logs | One test generates 540 lines with errors at 200, 203 and 432 and a stack trace. Head, tail and context match the original lines. It reconstructs an oversized line, reads omitted lines, checks empty and no-match views, and verifies explicit errors for invalid ranges and pointers. |
| Shared contract | The compiled CLI and model tool outputs match on representative reads, searches and continuations. A separate encoder checks the full serialized response. Tests verify excerpt reconstruction and forward progress, and reject stale pointers after section, view, query, and snapshot changes. Maps and IDs match across absolute roots, creation order and mtimes. Setup makes zero model calls. Reads, diagnostics and reopening preserve prompt bytes. |

The first offline Phase 6 run had one pass and six expected failures.
Word and EML were unsupported and text sections were absent. Phase 6
then passed seven compiled CLI and model regressions with zero skips
before Phase 7 implementation began. The first Phase 7 run had one pass
and five expected failures. It lacked symbol outlines, parser and JSON
diagnostics, and persisted log bytes. The review tests reproduced the
Word budget failure and JS Unicode coordinate error with 13 passes
and two failures. A separate MIME test reproduced partial extraction
before the multipart handling change.

The offline run passed all 43 cases with zero failures or skips. That
includes 10 Phase 6 cases, seven Phase 7 cases, and all 26 existing
Phase 2–5 and universal PDF attachment cases. All five new pinned files
and four previously pinned files ran. The same offline command passed
typechecking, compilation, and the compiled CSV range smoke check.
The test output is in `.agent/engineer-phases67/offline-final.log`.
The final focused replay passed all 17 new tests with the pinned root.
With the root unset and no fixture manifest staged, all 12 synthetic
tests passed and the five pinned tests were skipped as intended.

The final Windows full suite passed 318 tests with zero failures and
three skips (real OCR, Calc recalculation and legacy XLS). The offline
Ubuntu run passed all three. Windows `npm run typecheck`,
`npm run build`, and `git diff --check` exited zero. The final Windows
full suite used a workspace-local Python with access to the installed
openpyxl 3.1.2. An intermediate concurrent run measured 226 ms on the
event-loop test, compared with 186 ms in the pre-edit run and a
threshold of 150 ms. Both the final full suite and the isolated rerun
passed it with the existing assertions and timeouts. The isolated
file passed all three tests with zero skips. Local logs are in
`.agent/engineer-phases67/windows-full.log` and
`.agent/engineer-phases67/windows-timing-isolated.log`.

## Runtime and redistribution

| Component | Version, lookup and distribution | Licence and notices |
| --- | --- | --- |
| CPython standard library | Ubuntu system CPython 3.12.3 and Windows CPython 3.14.3. Selected by `ENGINEER_PDF_PYTHON` or PATH. Helpers use zipfile, zlib, ElementTree, email, base64, ast and json. | PSF licence. External runtimes include their own notices, including Expat and zlib. The repository ships helper source. |
| TypeScript compiler parser | npm registry tarball `typescript@5.9.3` with pinned lockfile integrity. Dynamically imported from the installed runtime dependency during a JS or TS scan. | Apache-2.0. Retain `LICENSE.txt`, `ThirdPartyNoticeText.txt` and applicable notices on redistribution. |
| Tokenizer | Existing npm `tiktoken@1.0.22`, imported by pagination and independently instantiated in tests. | MIT. Retain the package licence and copyright notice. |

Previous parser and OCR distribution terms are in the Phase 4–5 hand-in.
[Runtime and redistribution](engineer-phases-4-5.md#runtime-and-redistribution)

## Still open

- **Actual target container.** Run `bash scripts/engineer/verify-offline.sh .`
  there with dependencies and the pinned fixture root. Capture runtime
  versions, route isolation, compiled CLI checks and pass/fail/skip counts.
- **PLE smoke and A0.** From `refs/ple`, the missing smoke commands are
  `uv run python -m kit check <entry>` and
  `uv run python eval/run.py <entry> --tasks data-hall-mep-routing --no-export --tasks-dir <pinned-tasks-dir>`.
  Docker, Harbor, a configured model and the baseline entry are needed.
  Record grader and harness logs, scores, time and usage. A0 needs three
  baseline repeats per task with held-out outcomes sealed.
- **Stage 2 vision.** Run `node scripts/engineer/probe-vision.mjs` against
  the declared Stage 2 model endpoint with credentials. Capture actual
  image acceptance and token usage.
