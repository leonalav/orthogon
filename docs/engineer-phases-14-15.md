# Engineering phases 14 and 15

Phase 14 is open. The local controller, provider admission, and Hand-in evidence are implemented. With the user's approval, Phase 15 proceeded while the live checks stayed open. The composer, compiled CLI and PLE server now use the controller. External acceptance remains open.

## Starting checkout and runtimes

- Branch `checkpoint5-harness-fixes` at `9d17f51fccf0a226f0331ab4ae64d7b51bb4e715`. The starting tree had 47 modified tracked paths and 49 untracked status entries with Git's default directory grouping. The modified paths included source, existing tests, dependencies and compiled output. Untracked entries included the previous Engineering Mode implementation, compiled files, tests and handoffs. Work proceeded in that checkout.
- Windows Node 22.22.3, npm 10.9.8 and the existing `node_modules`. The restricted Windows runner failed at initialization with `uv_os_get_passwd ENOMEM`. The pre-edit full run outside that restriction executed 371 tests with 364 passing, two failing and five skipped. The existing responsiveness test measured 261 ms against 150 ms and an adjacent case reported a missing Git tree hash. The isolated pre-edit command passed all three tests. The prior handoff's distinct Windows baseline was 365 passing, one failing at 220 ms and five skipped.
- The pre-edit network-disabled Ubuntu baseline passed 93 tests with zero failures or skips and ran the compiled diagnostic CLI smoke check. The runtime reported Linux 6.6.87.2 WSL2, Node 22.22.3, Python 3.12.3, pypdfium2 5.3.0, PDFium 145.0.7616.0, Tesseract 5.3.4 and LibreOffice 24.2.7.2. Initial Windows typecheck passed.
- The pinned corpus snapshot is `b3857a3fea39a695e18f845d4a88f29442e96e75`, per `refs/comp/phase1/snapshot.json`. The network-disabled run used the existing case-sensitive Ubuntu corpus directory, which has no Git metadata. The checked-in PLE kit in `refs/ple` is at `5cf736f8b6e6f28eea71cae52de0c3bedaa88fa2`. The SHA-256 of `refs/comp/phase1/fixtures.json` is `c5c456f870cd83f4c041c9a01f5e6c74426278774c909f76e3d849d410df55eb` and the SHA-256 of `split.json` is `0830255633e2aad4b5ae81d29a22f54ed2f81d1f281d9ec85cedc2dba0bbad96`. The new controller fixtures are synthetic. They use text literals and independent SHA-256 expectations. No gated inputs, holdout task payloads, evaluator-only sources or new dependencies were added. Existing helper and dependency terms are recorded in the Phase 10–11 handoff. [Phase 10–11 handoff](engineer-phases-10-11.md)

## Reproduce local results

On Windows, use PowerShell with the previously installed parser runtime and the pinned development link.

```powershell
$env:ENGINEER_PLE_ROOT = (Resolve-Path refs/comp/data).Path
$env:ENGINEER_TEST_COMPILED = '1'
$env:ENGINEER_PDF_PYTHON = (Get-Command python).Source
npm run typecheck
npm run build
node --import tsx --test tests/engineer-controller.test.ts
node --import tsx --test tests/engineer-entry.test.ts tests/engineer-ple.test.ts
npx tsx --test tests/*.test.ts
node --import tsx --test tests/orchestrator-responsiveness.test.ts
git diff --check
```

On Ubuntu WSL, use the existing runtime from the Phase 10–11 handoff. The script checks that its network namespace has only the loopback interface and no routes before compiling or executing tests.

```bash
export PATH=/root/.local/share/orthogon/engineer-test-runtime/node/bin:/usr/local/bin:/usr/bin:/bin
export ENGINEER_NODE_MODULES=/root/.local/share/orthogon/engineer-test-runtime/project/node_modules
export ENGINEER_PDF_PYTHON=/root/.local/share/orthogon/engineer-test-runtime/geometry/bin/python
export PYTHONPATH=/usr/lib/python3/dist-packages
export ENGINEER_PLE_ROOT=/root/.local/share/orthogon/ple/b3857a3fea39a695e18f845d4a88f29442e96e75
bash scripts/engineer/verify-offline.sh . tests/engineer-controller.test.ts tests/engineer-review.test.ts tests/engineer-visual.test.ts
bash scripts/engineer/verify-offline.sh .
```

Windows typecheck and build exited zero. At the Phase 14 checkpoint, the Windows controller suite passed 11 with zero failures or skips. The Windows full suite passed 377 with zero failures and five skips, 382 total. The existing 150 ms responsiveness assertion passed. Its corresponding WSL full suite passed 104 with zero failures or skips, including the compiled diagnostic smoke check.

After Phase 15 integration, Windows passed 380 of 385 with zero failures and five skips. The WSL full suite passed 107 with zero failures or skips and ran the compiled diagnostic smoke check. That WSL snapshot preceded the expanded composer and persisted cancellation assertions. The first WSL run with the expanded composer test failed because the scratch checkout did not contain the existing startup logo files. The verifier now stages them. The final focused controller, CLI/Ink and PLE command passed all 14 tests without skips on Windows and in network-isolated Ubuntu, including the expanded assertions.

## Phase 14 evidence

The controller owns an exclusive run lease, records the clock and routes on creation, and publishes stage results and provider reservations to disk. Index, draft, check and review state stay in the evidence directory of the run. The run folder sits outside the grader output root. The deadline defaults to three hours and is bounded by the evaluator's initial limit when present and by six hours in every case. The spend cap uses supplied pricing assumptions. A cap on dollars requires a configured rate. Absent usage retains the attempt's reservation. Run IDs, model IDs, endpoint routes, pricing assumptions, usage, and stop reasons are inspectable without storing provider keys in controller state.

The Windows controller command above runs the following cases from `tests/engineer-controller.test.ts`. Each row gives its independent expectation and observed local result.

| Acceptance | Fixture, expectation and result | Outstanding evidence |
| --- | --- | --- |
| 14.1 Persistent stages | `controller resumes across a committed output` compares seven literal transitions and reasons. A new Node process reads the persisted Safe draft stage and the independently hashed memo while the original process is still running. A competing resume is rejected. The state records nine admitted attempts at 30 tokens each. The runner throws on an unexpected stage invocation or model activity after completion. `a failed stage transition publication` fails the atomic rename to Rules list and observes one Read charge and one transition after resume. `unsupported Fix` reaches Fix with a source-cited finding, retains the original memo digest, and shows the open finding in Hand-in. All pass. | Reopen across an actual controller process crash after starting an in-flight stage, with the ledger and review state checked together in a single fixture. Observe deterministic recovery after publication faults in other stages. |
| 14.2 Deadline and reserve | `schedule fits the evaluator limit` asserts explicit millisecond cutoffs for 9,000,000 ms and 10,000 ms, plus zero and the 21,600,000 ms cap. `land exactly at read cutoff` advances a fake clock to 1,500 ms before the tool result can cause a write. Hand-in reports the missing file. `Lab explicit stage selection and cancellation` aborts an in-flight model after one completed deliverable. It observes one file with its exact digest, a missing second file and no late output. All pass. Existing review cases also exercise cuts during a provider call and independent repair validation. | Direct controller evidence for resume with elapsed downtime, local helper and tool overruns at their stage boundary, the exact Hand-in reserve transition, and evaluator cancellation through the shipped transport. |
| 14.3 Rules and spend | `unchecked and failed must-pass rules` writes a 19 mm memo against a cited 20 mm minimum and independently checks the two distinct transition reasons, absence of Improve and final failure status. `provider denial in fresh-eyes` admits four 30-token attempts, checks the expected $0.000364 using synthetic rates, blocks a fifth attempt, and retains the memo digest. `provider failure` checks that no usage retains a reservation and reaches Hand-in. All pass. | Controller coverage for successful provider retry and serialization fallback under the same ceiling, estimated usage separately from absent usage, and spend exhaustion during Fix and vision. The existing provider-budget suite covers general retry and fallback behavior. |
| 14.4 Contest and Lab | `Contest pins the declaration and endpoint` uses a real `submission.yaml` declaration with the production serializer and rejects the wrong model and endpoint before `fetch`. A reopened run rejects a changed binding. `Claude marks the stable system` attempts web and undeclared MCP calls, observes their tool errors, and completes an allowed local file-map call. `Lab explicit stage selection` selects the alternate model only for explicitly configured Safe draft. The Phase 15 evaluator fixture exercises the advertised task MCP relay. All pass. | Direct controller tests for same-model vision and Fix dispatch through the wire, provider retry paths, and an official evaluator run with actual advertised task MCP. Lab supports per-stage routing. |
| 14.5 Stable prompts and bounded context | The actual serializer makes stable Claude system blocks and tool definitions byte-identical and adds the documented `ephemeral` breakpoints. Synthetic usage reports 13 cache-read and seven cache-write tokens and those values persist. Controlled Argon sends `high` for Read and `medium` for Rules. The existing offline evidence tests use independent `cl100k_base` encoding to reconstruct oversized records, and cover invalid and stale pointers. | Direct end-to-end controller wire assertions for the configurable response cap and logs/crops across calls. Required live endpoints, accepted settings including Argon `low`, provider-reported usage and cache metrics, and provider-sourced prices, discounts and price tier thresholds. |

### Test-first record

- The initial Windows focused run had two failures and zero passes because the controller import did not exist. The same cases pass now.
- `node --import tsx --test --test-name-pattern 'failed stage transition|provider failure' tests/engineer-controller.test.ts` initially had zero passing and two failing. The transition fault caused two Read provider invocations, and the injected provider exception escaped without producing a Hand-in manifest. Both cases pass after saving a stage outcome before transition publication and routing provider errors to Hand-in.
- `node --import tsx --test --test-name-pattern 'unsupported Fix' tests/engineer-controller.test.ts` initially did not reach Fix because the fixture had not marked its governing source. The corrected fixture built a valid finding and reached Fix. It then failed because the manifest omitted non-blocking open findings. The corrected fixture passes with the open finding visible and unchanged memo bytes.
- The later clock, spend, rule routing, cancellation and serialized-request assertions first ran after their relevant implementation existed. Separate pre-implementation failures were not captured for those assertions.

### Live provider verification

With a dedicated, approved Stage 2 environment, run the following after building. The two models need their respective `MODEL_API`, `MODEL_NAME`, `MODEL_BASE_URL` and `MODEL_API_KEY` settings. The probe prints model, requested effort, acceptance, a synthetic prefix hash, and usage without raw response text or credentials.

```bash
node scripts/engineer/probe-stage2.mjs
node scripts/engineer/probe-vision.mjs
```

The local Stage 2 probe exited 2 because no approved environment was configured. The OpenCode Argon configuration refers to a separate lab endpoint. Automatic approval review rejected using its stored key for an authenticated request, and the endpoint owner directed that it not be used. The Orthogonalis CLI has an active NVIDIA provider at `integrate.api.nvidia.com`, with MiniMax, Kimi, Step and GLM configured. The NVIDIA models do not match either Stage 2 probe. No request was sent to either of these endpoints.

## Phase 15 and external checks

Start a local Lab run with `ortho /engineer run task.txt --input inputs --output hand-in` or reopen it with `ortho /engineer resume <run-id>`. Select the same command from the composer to follow the run in Ink. The CLI uses its current directory and the composer uses its selected workspace. The default output folder is `engineering-output` under that workspace. The task text and model output paths determine file names inside it. The run directory lives under the Orthogonalis home in `engineer-runs`, outside the output folder. Local reads and model writes check path containment, symlinks, explicit deny rules and sensitive paths. The local command does not request interactive permission for individual writes inside the explicitly selected output root.

The WebSocket server uses `ws@8.23.1` and `@types/ws@8.18.1`, both MIT. The lockfile records the exact npm tarball distributions and integrity hashes. The original starter's `ws@8.22.0` triggered an audit advisory during installation. The installed `8.23.1` resolved that report. The WSL verifier reuses the pinned platform-independent packages from the source checkout if its pre-existing Linux dependency directory lacks them. Its isolated network namespace enables loopback for the fixtures. Target-container package availability remains unverified.

```bash
entry=$(mktemp -d)
cp package.json package-lock.json tsconfig.json "$entry"
cp -r src "$entry/"
mkdir -p "$entry/scripts/engineer"
cp scripts/engineer/*.py scripts/engineer/requirements.txt "$entry/scripts/engineer/"
cp scripts/engineer/submission.yaml "$entry/submission.yaml"
cd refs/ple
uv run python -m kit check "$entry" --cancel-test
```

The staged entry selects the declared Claude model and expects the PLE model variables. It contains the source and bundled local parsers. It excludes the corpus, worktree metadata, credentials and existing run data. The kit supplies `PORT`; the server uses `/engineer serve <submission.yaml>`.

| Acceptance | Status and concrete verification still needed |
| --- | --- |
| 15.1 Composer and compiled CLI | The Windows `tests/engineer-entry.test.ts` suite drives the compiled CLI through start, Hand-in and reopening with an independently hashed memo and nine synthetic provider calls. It exercises the supported diagnostic and unknown-run cases. It drives Tab selection for `/engi` and submits the full command in production App, then checks the distinct chosen output path and exact bytes. The first compiled test run failed because CLI help lacked `/engineer run`. Both cases pass. Direct compositor and CLI cancellation through both interactive entry points remains open. |
| 15.2 Ink screen | The production App fixture sees live Hand-in and the separate Ink render reopens persisted state, checks the status, profile, stage, thinking and outstanding counts, and compares the visible path to the independently hashed memo. The output directory contains only the memo. Direct partial, rejected and interrupted screen cases and live Rules list evidence before the first guard remain open. |
| 15.3 Headless protocol | `tests/engineer-ple.test.ts` opens two real WebSockets against the production server with independent evaluator file maps. It sends interleaved out-of-order read replies, one malformed frame per job, confirms a real execution request and usage frames, and hashes both distinct outputs at `/app/submission/Memo.txt`. The fixture makes no live network calls. Explicit evaluator error and socket-loss cases are open. The headless index currently enumerates the advertised workdir, uses a 128 MiB staging cap, and reads regular files up to the protocol's single-read limit. Broader task layouts and larger or truncated source inventories need target-container evidence. |
| 15.4 Advertised MCP and cancellation | The same local evaluator asserts the advertised HTTP URL, `initialize`, the negotiated version and session headers, `notifications/initialized`, catalog, one successful call and one tool error. It cancels an in-flight provider after an acknowledged write, observes one `done`, verifies both exact grader digests, and checks the cancelled persisted stage issue. Cancellation while a task helper is active, exact races with normal completion, and official relay behavior remain open. |
| 15.5 Official verification | Open. Windows `uv` 0.12.10 is available. With the clean staged entry, `uv run --offline python -m kit check "$entry" --cancel-test` exited 1 before admission because PyYAML 6.0.4 and the required huggingface-hub distribution were unavailable in the cache. Docker and an approved model proxy or target task container were unavailable. Run the exact kit command above with dependencies, Docker and a configured model. Record MCP/smoke/cancellation evidence and independently verify exported solver-visible digests. Run `bash scripts/engineer/verify-offline.sh .` inside the actual task container separately. |

A0 is open. Record the evaluator configuration and run the baseline from the pinned starting harness revision `9d17f51fccf0a226f0331ab4ae64d7b51bb4e715` after the evaluator is configured.
