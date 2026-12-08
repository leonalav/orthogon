# /engineer Phases 2 and 3

Phase 2 establishes model-free setup, immutable file-map bytes, on-disk
extraction, and token-bounded search and reads. The CLI and model tools use
the same stored index and response serializer.

- [x] Write Phase 2 regressions for determinism, hashes, hand-ins, search,
  pagination, failures, and revision evidence. Observe the failing tests.
- [x] Implement and verify Phase 2 with the pinned cl100k_base tokenizer.
- [x] Write Phase 3 regressions with a generated PDF and one pinned PLE
  development PDF. Establish reference regions from the rendered source.
- [x] Implement PDFium extraction through the shared adapter contract, with
  positioned text, tables, page metadata, and page-local diagnostics.
- [x] Verify with networking disabled, rerun the build and full suite, and
  record the dependency terms and the reproducible commands.
