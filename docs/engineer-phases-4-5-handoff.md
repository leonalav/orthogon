# /engineer handoff for Phases 4 and 5

Implement Phase 4 drawings, scans, and images, then Phase 5 spreadsheets in
`A:\orthogon`. Deliver working adapters through the shipped interfaces,
automated regressions, and reproducible verification evidence. Verify
Phase 4 before building Phase 5 against the shared source contract. Keep
working through failures until each acceptance criterion has direct evidence
or a specific external blocker has been reproduced and recorded.

## Starting point

- Read both phase briefs, the Phase 1 corpus notes, and the merged spec
  sections 5, 6, and 12. Consult the Phase 10 and 11 briefs for the evidence
  and recalculation contracts these adapters must support. [Phase 4](../refs/engineer_mode/04-drawings-scans-and-images.md) · [Phase 5](../refs/engineer_mode/05-spreadsheets.md) · [Merged spec](<../refs/Engineering Mode Merged Harness Spec.md>) · [Phase 1](../refs/engineer_mode/01-corpus-and-offline-capabilities.md) · [Phase 10](../refs/engineer_mode/10-facts-and-rules.md) · [Phase 11](../refs/engineer_mode/11-checks-and-hand-in.md)
- Start from the current working tree. At handoff, branch
  `checkpoint5-harness-fixes` is at
  `9d17f51fccf0a226f0331ab4ae64d7b51bb4e715` with pre-existing Checkpoint 5
  work, Phase 2–3 code, and universal PDF attachments still in the working
  tree. Capture `git status --short --branch`, `git rev-parse HEAD`, and
  the pre-edit verification results. Preserve existing edits and review
  generated `dist` changes against the source changes.
- Reuse `setupEngineer`, `EngineerIndex`, `createEngineerTools`, the
  serialized JSON tokenizer and cursor contract, and the Phase 3 PDFium
  helper. Setup is model-free. The file map is immutable for the run.
  The 3,000-token default covers the complete serialized tool payload.
  PDF regions use points from the top-left of the displayed crop after
  page rotation. Extend typed locators and selectors through the CLI and
  model tool schemas as needed. Preserve existing file, PDF, and attachment
  behavior, including saved-run resume across modes. [Phase 2–3 verification](engineer-phases-2-3.md) · [Shared types](../src/core/engineer/types.ts) · [PDF helper](../scripts/engineer/pdf_extract.py) · [Attachment integration](../src/core/pdfAttachments.ts)
- Use PLE revision `b3857a3fea39a695e18f845d4a88f29442e96e75` through
  `refs/comp/data` and the native Ubuntu WSL path in the snapshot. Select
  only solver-visible files from the declared development split. Keep
  gated files, rendered crops, and extracts local. Exclude the eight
  holdout tasks and evaluator-only material from implementation and
  test selection. Use a reproducible synthetic or independently sourced
  XLS fixture because the only corpus XLS is held out. [Snapshot](../refs/comp/phase1/snapshot.json) · [Split](../refs/comp/phase1/split.json) · [Candidate fixtures](../refs/comp/phase1/fixtures.json)

## Phase 4 acceptance

1. **Vector text, OCR, and provenance.** Exercise the production adapters
   via setup, file map, search, and bounded reads. Use a generated drawing
   PDF with small vector callouts, a mixed page with embedded text and a
   scanned region, and a scan with no text layer. Add a transparent PNG
   with thin line art. Verify exact sheet number, revision, title-block
   values, and representative callouts against independently established
   source regions. Assert that vector text retains priority where both
   sources cover the same content, OCR contributes scanned-only text,
   and the two sources remain distinguishable. Test white compositing
   with pixel assertions on both the background and the line art. Verify
   that OCR failure leaves the original page or image addressable with
   an actionable diagnostic.
2. **Overview, detail crop, and transforms.** Navigate from a low-resolution
   overview to a full-resolution region on a rotated or cropped page.
   Use known source geometry and an independent rendering or pixel
   oracle to check the mapping between PDF points and raster pixels.
   Exercise nonzero crop origins and edge bounds. Declare tolerances in
   points and pixels before running the adapter. Check output dimensions
   and that a small callout survives the crop. An adjacent callout or
   shifted crop must fail the location check. Repeat on the scan and PNG.
   Reopen the run and verify that crop references still resolve to the
   same source bytes, physical page, and region.
3. **Sweep and inspection.** Run a page-by-page sweep over a governing
   drawing and find a requirement or exception visible only in a
   graphical detail. Persist page coverage and incomplete regions.
   Exercise the production one-shot inspection path with a captured
   request and structured result. Assert that it receives the selected
   crop and question, records the file ID and exact region, and leaves
   image bytes outside subsequent solver messages. Verify matching,
   disagreeing, and missing independent second reads. Only the
   corroborated case can supply image evidence for a must-pass rule.
   Inject an image rejection and check the capability record, run
   evidence, remaining OCR or vector results, and unresolved requirement
   status. Check that interrupted or retried work preserves successful
   results and records unresolved coverage.
4. **Pinned fixture and proxy.** Run a production regression against a
   development vector PDF and drawing image selected from the fixture
   manifest, or document the choice of development substitutes. Verify
   source hashes and establish expected values and locations from the
   originals before asserting them. With authorized Stage 2 access,
   use a synthetic crop to probe actual image support and measure
   representative crop sizes. Record model, proxy, pixel dimensions,
   reported usage, cost or unavailable pricing, and any rejection.
   Keep the live probe distinct from the offline adapter suite and
   report its status independently of mocked transport.

## Phase 5 acceptance

1. **Workbook fidelity.** Use generated XLSX and XLSM fixtures with a
   visible sheet, hidden and very hidden sheets, hidden rows, merged
   cells, workbook- and sheet-scoped names, and comments. Exercise the
   same cell address for formula text and its stored result. Assert
   distinct states for a blank cell, an empty string, a formula with
   no cache, cached zero or false, a cached error, and a deliberately
   stale cache. Validate addresses and values against a fixture oracle
   independent of the production reader, such as known OOXML entries.
   Exercise supported shared or array formulas and document any surfaced
   limitations. Confirm that a requirement in a hidden sheet or comment
   is searchable and resolves back to the correct address.
2. **Range reads and CSV fidelity.** Invoke the shipped read and search
   interfaces with inclusive sheet-qualified ranges. Cover quoted
   sheet names, boundaries, empty selections, invalid ranges, and
   continuation replay across a changed selection or extraction.
   Generate CSVs with quoted delimiters, escaped quotes, multiline
   fields, Unicode, missing or blank fields, and a supported alternate
   delimiter or encoding. Check detected dialect and encoding, exact
   source representation, logical row and column locators, and the
   distinction between a field and the physical lines it spans.
   Count the entire serialized tool response independently, including
   locators and cursors. Exercise oversized cells or comments and
   reconstruct the expected ordered results without gaps or duplicates.
3. **Pinned development and XLS regressions.** Run the
   `DSR_Ph3_Hydrology_Worksheet.xlsx` development fixture or an
   independently justified development substitute. Verify the source
   hash, sheet identity, formula expression, and stored value directly
   against the original workbook. Use the declared development CSV or
   an equivalent development fixture for CSV acceptance. For legacy
   XLS, compare the selected reader or converter to independently
   known values and formula expressions. If a converter loses formula
   evidence, record the loss and the usable fallback. Keep corrupt,
   unsupported, and partially readable files visible with actionable
   diagnostics.
4. **Offline recalculation.** Recalculate a generated workbook copy
   containing a known stale stored result and at least one dependent
   formula across sheets. Independently reopen the produced file and
   inspect stored values without evaluating the formulas in the reader.
   Assert that live formula expressions remain and stored results
   match independently computed answers. Check source byte integrity
   and a failed recalculation path. Inspect the corpus evidence for XLSM
   output requirements. Where applicable, verify macro project bytes
   and required workbook features survive the round trip with macros
   disabled. Record the actual recalculator version, invocation, and any
   target-container limitation.

## Verification and completion

- Use `node:test` and `tsx` conventions. Start each regression with a
  meaningful failure, use generated fixtures with known expected data,
  and test the compiled entry point as well as the model tool results.
  Keep synthetic tests runnable without PLE. Verify stable map bytes
  across equivalent fresh runs, including after search, read, sweep,
  diagnostics, and recalculation. Use real parsers, rendering, OCR,
  and recalculation for their acceptance tests. Use controlled fault
  injection and mock providers for deterministic failure cases.
- Run production parser and recalculation regressions with networking
  disabled after dependencies are installed. Report exact platform,
  runtime, helper paths, package and binary versions, and applicable
  license and redistribution terms for shipped components. Record
  independently verified container capabilities as such. Windows or
  WSL results leave target-container verification pending.
- Run the following from the checkout. Provide the actual focused test
  paths and commands in the results if they differ. Configure the pinned
  parser and PLE paths and run the real-file regressions explicitly so
  a default fixture skip cannot count as acceptance.

```powershell
npm run typecheck
npm run build
npx tsx --test tests/engineer-files.test.ts tests/engineer-pdf.test.ts tests/pdf-attachments.test.ts
npx tsx --test tests/engineer-visual.test.ts tests/engineer-spreadsheets.test.ts
npx tsx --test tests/*.test.ts
git diff --check
```

- Require green focused tests, typecheck, build, and a green full suite
  for an unqualified completion claim. The latest full Windows run had
  289 passes, one pre-existing event-loop timing failure, and zero skips.
  An earlier adjacent run passed 290 of 290. Reproduce the timing failure
  in isolation and against the starting tree if it recurs. Keep the
  threshold and test coverage intact. Fix regressions introduced by
  this work and record any independently reproduced baseline failure
  with its measured result. [Timing assertion](../tests/orchestrator-responsiveness.test.ts)
- Deliver a criterion-by-criterion evidence record with commands,
  platform, exit status, pass/fail/skip counts, fixture or generator
  paths, source hashes, baselines, and the observed results. Review
  the final diff and verify that each new code path is reachable from
  its supported entry point. Mark any missing live proxy, real fixture,
  or calculator evidence as open and identify the exact requirement
  it prevents from passing. The official PLE smoke run and A0
  comparison remain pending at handoff.
