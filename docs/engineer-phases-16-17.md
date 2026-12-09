# Engineering Mode phases 16 and 17

## Manual alternatives regression

The original synthetic staffing comparison (run `20261208-172132-dfea90a3`) had three unresolved must-pass rules for each output and no deterministic checks. The model used free-form check method descriptions. The prompts and tool definitions now document supported methods, including a source-backed clock schedule check that parses written job and crew assignments, computes durations and time bounds, and checks staffing assumptions and overlapping assignments.

The repeated three-job CLI comparison at `manual-a5/runs/20261208-185351-a920bb15/comparison.json` used the same configured model, `gpt-6.1-terra`. Every output passed the shared baseline checks with zero outstanding must-pass rules. The baseline remained selected. The native A5 run `3145bb2a-f77e-400a-81e9-45788f13bd5b` took 214 seconds and recorded 180,680 tokens across the baseline and both candidate sessions. Both candidates passed the recorded checks, and the controller retained the passing baseline on the tie. Evidence is in `manual-a5/native-a5-20261208-185626/result.json` with separate candidate output folders under that run's evidence directory. The three output sets also passed fresh guards with the final compiled source.

A5 is an explicit opt-in via `/engineer run ... --configuration A5`. The controller records an alternative trigger based on cited ambiguity or two recorded unsuccessful Fix attempts, generates two isolated candidates within the existing stage reserve and provider admissions, and compares the results using the baseline checks. Promotion is restricted to a fully checked candidate that improves an incomplete baseline with no outstanding review blockers. Closing a review-only conflict independently during selection, end-to-end transport recovery and fault injection for the new candidate stage still require evidence. The synthetic comparison establishes schedule-check and alternatives behavior, while benchmark retention still depends on matched development measurements.

## Local PLE evaluator on A:

The live GLM A5 trial `eval-a5-eqavlM1k` scored 0.000 after 911 s. The PLE trace shows nine task requests (one listing and eight reads), zero file writes, and a terminal message reporting no confirmed files. The task's required relative path appeared in prose under “Expected output”. Hand-in initially failed to extract it and the PLE relay read the preexisting script stub as an input. The saved trace does not contain per-stage controller state, so it cannot establish whether Try alternatives started. The other 28 missing tasks were outside this one-task run.

The corrected local entry `nvidia-glm-a5-ea696d8-handin-fix` records the workspace patch hash in `source-overrides.sha256`. The compiled parser recovered exactly `output/solution.py` from the original solver instruction. A synthetic PLE regression verified replacement bytes at the correct task-relative path, and the corrected entry and pinned task passed preflight. Rerun with `node A:\orthogon\.agent\ple-runtime\check-glm.mjs eval-a5`. The corrected entry's live score is pending.

The dedicated WSL distribution `Orthogon-PLE` keeps its virtual disk, setup scripts, staged entries and logs under `A:\orthogon\.agent\ple-runtime`. It uses Ubuntu Base 24.04.5, Docker Engine 29.1.3, Buildx 0.30.1, Docker Compose 2.40.3, uv 0.12.10 and Harbor 0.20.0 with WebSockets. The PLE kit and its resolved Python environment are under `/opt/orthogon-ple/kit` inside that same virtual disk. Ubuntu came from Canonical and matched the published SHA-256. The existing Ubuntu installation supplied the pinned corpus. The evaluator verified the SHA-256 of each of the 21 copied development task trees against `eval/dev_set.yaml`.

The NVIDIA entry declares `openai-compatible/z-ai/glm-5.3-flash`. The Windows launcher reads the exact NVIDIA binding from Orthogonalis, sends the key to the Linux process through stdin, and leaves it out of the entry and logs. PLE supports this provider declaration for local evaluation. The Contest entry still requires an approved `google-cloud/<id>` model and proxy. From the workspace root, run the kit smoke, MCP and cancellation checks or the one-task development smoke using these commands.

```powershell
node .agent/ple-runtime/check-glm.mjs check
node .agent/ple-runtime/check-glm.mjs check-a1
node .agent/ple-runtime/check-glm.mjs eval-smoke
```

The launcher restarts Docker when needed. The development smoke selects `data-hall-mep-routing`, an A1 configuration with a four-minute deadline, six admitted calls and a 48,000-token reservation limit. It produces a new `/opt/orthogon-ple/eval-smoke-*` folder and uses `--no-export`. The Windows log records the exact result path. The setup and check logs are in `.agent/ple-runtime/logs`.

The direct NVIDIA synthetic tool call returned HTTP 200 and reported 211 tokens. The live A1 controller wrote the six expected bytes to `Memo.txt` and passed Hand-in in 27.5 s using two provider calls. The PLE kit built the A4 Lab harness and verified GLM through its egress proxy. That exact harness image, `sha256:0c9f517d0d8e1cf73dfc7b0d6bcb4bdbf06a33f56894534fe3ae82edaf6180f2`, then passed all five Phase 2 file-map and bounded-read tests with Docker networking disabled. See `nvidia-glm-probe.json`, `glm-engineer-smoke.json`, `kit-check-glm.log` and `file-map-ple-container.tap`.

The first kit smoke exposed a missing output path for the prose declaration “Create a file named …”. Hand-in now recognizes named output files and paths following “into”. The new regression failed before the fix and passed along with seven other file-map and PLE tests afterward. See `kit-output-contract-red.tap`, `kit-output-contract-green.tap` and `kit-check-glm-initial.log`. The first two development attempts stopped at missing Buildx and Compose before a model ran. See `eval-smoke-glm-initial.log` and `eval-smoke-glm-before-compose.log`.

The A4 rerun with relative paths reached the Safe draft cutoff without publishing the smoke file. The subsequent fix resolves named files under a working directory explicitly stated in the task. The A1 kit run on that source wrote `/app/hello.txt` in 67 s and used the advertised MCP tool to write `/app/mcp.txt` in 67 s. It sent `done` within 10 s of the evaluator's cancellation. The kit exited 0, with a warning for the absent artifact export and a local-only model notice. The A4 configuration still needs a separate successful check with the final path fix. All six Phase 2 tests passed with Docker networking disabled in the A1 image `sha256:0e763437473c512665a9c3828bde975b9aad7ef83e4db848d8713e647666272e`. The focused Windows suite passed all 12 tests after the fix. See `kit-check-glm-a1.log`, `file-map-ple-container-final.tap` and `glm-focused-final.tap`.

The stock WSL kernel failed to apply Harbor's `inet` rule `fib daddr type local`. The custom kernel `6.6.87.2-microsoft-standard-WSL2-orthogon-ple` builds the nftables IPv4, IPv6, and combined routing expressions into the kernel. The build used Microsoft tag `linux-msft-wsl-6.6.87.2` at `427645e3db3a8896714f22a3d3fe0c3f7b317ad4` and the prior WSL kernel's configuration as its starting point. The image, modules, configuration, hashes, and build log are under `.agent/ple-runtime/kernel`. The Windows user's `.wslconfig` points both WSL 2 distributions to those artifacts. `verify-orthogon-wsl.sh` verified the boot and applied the exact rule in an isolated network namespace. `restore-stock-wsl.ps1` restores the previous WSL configuration and restarts WSL.

`pwsh -NoProfile -File .agent/ple-runtime/kernel/run-scored-smoke.ps1` ran Harbor with its network policy and produced a measured A1 GLM-5.3 Flash score of 0.000 in 125 seconds for `data-hall-mep-routing`. The evaluator marked the trial `ok` and returned exit 1 after artifact checks found no grader-readable deliverable under `files/`. The run used `--no-export`. Raw evidence is in `/opt/orthogon-ple/eval-smoke-C50iNa7t/results.json` and `attempt1/jobs/dev/data-hall-mep-routing__ad3hjR3/` within the run directory. The Windows copy is `.agent/ple-runtime/logs/eval-smoke-glm-custom-kernel-results.json`. This single A1 trial verifies the evaluator path. The native A0 run and matched A1–A4 development results remain open.

## Status on 8 December 2026

Phase 16 has a local development runner and synthetic regression evidence. There are zero matched PLE development trials and zero live model comparisons. The Phase 17 decision is **open** pending development failure evidence. The internal holdout stays sealed. There is no frozen release hash, final comparison, target-container verification or official export.

## Starting point and source identity

- Branch `checkpoint5-harness-fixes` at `9d17f51fccf0a226f0331ab4ae64d7b51bb4e715`. The initial status had 47 modified tracked files and 124 individual untracked paths. The full status is in `%TEMP%/orthogon-phase16-start-status.txt` (SHA-256 `5db3a9601227677031371d32616cdb381a65dbcd3b3db21597ccbdb0b1d6827e`). The original tree supplied the native baseline identity. Its exact source manifest, including dirty and untracked files under `src` and `scripts` and the root package and TypeScript files, has 166 entries. See `%TEMP%/orthogon-phase16-start-source.sha256` (SHA-256 `2447fb8da024c2288f5022717d434b713aeBD65161210fe4700140d6cd39136a`). A baseline executable entry and its evaluator settings still need to be recovered or built and verified against that source. The shared Git commit identifies only the committed base.
- The final source manifest is `%TEMP%/orthogon-phase16-final-source.sha256` (SHA-256 `9f855e9d139cdcffe5eaa351f6607be7d7f295a6670f2d79a3ddf3f0e3ae57a8`). The allowlisted staging directory at `%TEMP%/orthogon-phase16-linux-replay/entry` has entry SHA-256 `0d40f6a318236bf4e6f7077b016844fcc8fd9fabc250c43f776b0e37d4ddab1e`. That directory uses the existing Claude entry declaration for preflight. This model is provisional. The staging directory contains the TypeScript sources, package and TypeScript files, Python helpers and requirements, and root submission YAML. The evaluator and data directories live separately.
- The kit checkout is `5cf736f8b6e6f28eea71cae52de0c3bedaa88fa2`. The local public manifest file has SHA-256 `efac03413ffe2d7c4b1dc719305687b98004222f2523de85335e77cfff137885`. The Phase 1 task snapshot is `b3857a3fea39a695e18f845d4a88f29442e96e75` and the split SHA-256 is `0830255633e2aad4b5ae81d29a22f54ed2f81d1f281d9ec85cedc2dba0bbad96`. Windows resolves the case-sensitive task tree via the existing Ubuntu link. The runner checks the Phase 1 split and uses the evaluator's folder-digest function on selected development tasks before dispatch. No task inputs or holdout outcomes were copied into a harness entry. [Snapshot](../refs/comp/phase1/snapshot.json) · [Split](../refs/comp/phase1/split.json)
- Windows used Node 22.22.3, npm 10.9.8, Python 3.14.3, uv 0.12.10 and existing npm dependencies. Ubuntu WSL has the Phase 10–15 offline runtime with Node 22.22.3, Python 3.12.3, pypdfium2 5.3.0, PDFium 145.0.7616.0, Tesseract 5.3.4 and LibreOffice 24.2.7.2. Docker, Harbor and uv were absent from the WSL command path. The approved model-proxy and judge environment variables were absent. The NVIDIA configuration was left unused. No requests went to the OpenCode Argon endpoint.

## Fresh local evidence

Historical handoff figures were 380 passed and five skipped out of 385 on Windows, and 107 passed in Ubuntu before the expanded composer and cancellation assertions. The historical focused results were 14 passing on both platforms. The historical 261 ms responsiveness measurement and its three-test isolated pass are separate from the fresh results below.

| Command and platform | Independent expectation and observed result |
| --- | --- |
| Pre-edit Windows `npx tsx --test tests/*.test.ts`, expanded in PowerShell, without the compiled or PLE fixture flags | Managed execution failed before tests at `uv_os_get_passwd ENOMEM`. The alternate execution ran 385 tests, with 362 passed, three failed and 20 skipped. Both CLI cases hit the Windows absolute loader-path error in source mode. Responsiveness measured 234 ms against 150 ms. See `%TEMP%/orthogon-phase16-preedit-windows.tap`. |
| Windows `node --import tsx --test tests/orchestrator-responsiveness.test.ts` | Three passed, zero failures and skips. The original 150 ms assertion ran. The parallel pre-edit run also ran Python subprocesses and other heavy fixtures. See `%TEMP%/orthogon-phase16-responsiveness.tap`. |
| Windows `npm run typecheck`, `npm run build`, and `git diff --check` | All exited 0 after mapping the new solve stage in Ink and using the existing edit activity type. |
| Windows `ENGINEER_TEST_COMPILED=1 node --import tsx --test --test-concurrency=1 tests/engineer-ablation.test.ts tests/engineer-experiment.test.ts tests/engineer-controller.test.ts tests/engineer-ple.test.ts tests/engineer-entry.test.ts` | 18 passed, zero failures and skips. Prior focused source-mode execution had 16 passed and two CLI loader failures. The compiled-mode run verified both entry cases. See `%TEMP%/orthogon-phase16-final-focused.tap`. |
| Windows `npx tsx --test tests/*.test.ts`, with compiled mode and the mounted development fixtures | First post-edit concurrent run had 382 passed, zero assertion failures, one cancellation at the existing 15-second CLI/Ink timeout and five skipped out of 388 tests. The timed-out case passed in the focused compiled run above. See `%TEMP%/orthogon-phase16-full.tap`. |
| Windows `npx tsx --test --test-concurrency=4 tests/*.test.ts`, with compiled mode and the mounted development fixtures | 383 passed, one failed and five skipped out of 389 tests. The CLI/Ink test passed. The only failure was the existing workspace-snapshot test at 270 ms against 150 ms. The failing code path uses the workspace VCS snapshot fallback and does not enter Engineering Mode. All three responsiveness tests passed again in isolation with the 150 ms assertion. See `%TEMP%/orthogon-phase16-full-rerun.tap` and `%TEMP%/orthogon-phase16-responsiveness-final.tap`. |
| Ubuntu `bash scripts/engineer/verify-offline.sh .` | 110 passed, zero failures and skips. The script verified only loopback and no route, compiled the CLI and passed its diagnostic smoke. This snapshot preceded the retry regression. See `%TEMP%/orthogon-phase16-offline.tap`. |
| Ubuntu `bash scripts/engineer/verify-offline.sh . tests/engineer-ablation.test.ts tests/engineer-experiment.test.ts` | Four passed, zero failures and skips, including the report CLI and retry/raw-hash regression. The compiled diagnostic smoke passed. See `%TEMP%/orthogon-phase16-offline-focused.tap`. |

The controller regression first failed with A1 entering Read instead of Solve. The paired-analysis and runner fixtures first failed at their absent implementation modules. The retry regression subsequently recorded one attempt where three were required, and a second attempt after kit-managed judge regrades. The corresponding Windows red logs are `%TEMP%/orthogon-phase16-controller-red.tap`, `%TEMP%/orthogon-phase16-experiment-red.tap` and `%TEMP%/orthogon-phase16-retry-red.tap`.

## Phase 16 acceptance

| Criterion | Fixture, expectation and observed result | Remaining measurement or implementation |
| --- | --- | --- |
| 16.1 cumulative execution | `engineer-ablation.test.ts`, synthetic memo. The independent matrix expects A1 Setup, Solve and Hand-in. A2 inserts Read and Rules. A3 substitutes Safe draft and Improve for Solve. A4 adds Review. The regression matches all four stage sequences, provider-call counts of 2, 4, 5 and 9, hidden tools in Solve, exact file digest, and no draft state on A1 or A2. Existing controller tests exercise real Fix and partial Hand-in. | A0 has an external entry slot in the runner. The injected synthetic evaluator receives the A0 trial. A production native PLE entry and trace of actual A0 native dispatch are open. A1 and A2 use scoped direct output writes followed by the same deterministic guard. Their shipping PLE settings path has only compile and surrounding transport coverage. |
| 16.2 matched repeats and resume | `engineer-experiment.test.ts`, synthetic `matched/memo/{1,2,3}/{A0,A1}`. Delay A0 so arrivals can reorder. Six trials dispatch once. After fault injection at observation publication, resume imports the complete raw result. A second resume dispatches zero trials. Duplicate observations are refused. Retry fixture expected and observed 3, 1 and 1 invocations for a never-started run followed by missing reward and graded partial output, judge failure, and image failure respectively. Changed result bytes are refused on read. | The condition ID represents a fixed plan row. Kit revision, task tree digest, declared model, judge model from the result, settings file, and entry tree are checked for PLE. The plan records container identity but the runner does not independently verify the executing image digest or approved route identity. A0 effective settings require evidence from the native entry. Supported seed dispatch is open. The current kit interface records seed support as `unsupported`. |
| 16.3 metrics and traceability | `engineer-experiment.test.ts`, hand-calculated scores, known and unknown hard-rule outcomes, token and cost coverage, one cost source, evaluator fault, harness failure with a partial score and ungraded result. Also invokes the shipped report CLI on six stored evaluator-shaped observations and verifies six elapsed-time points with raw locators. | Live evaluator integration currently supplies normalized grade and elapsed time. Hard-rule status, complete token usage, price provenance and per-rule failure classifications need independently grounded live observations. The adapter reports those fields as unknown or empty when the kit result lacks the evidence. |
| 16.4 model and time selection | Zero official matched repeats. Windows offline kit and evaluation preflights both exited 1 while resolving dependencies. See commands below. | Run the planned 21-task development ladder, including native replay, use two approved model families for the Lab comparison, measure time caps, and observe the official model route. The shipped evaluator adapter uses PLE submission entries; a native NVIDIA Lab experiment adapter remains open. |
| 16.5 replay and final evaluation | Staged an allowlisted candidate source entry and calculated its byte fingerprint. No freeze or holdout admission occurred. | Pin the actual builder, serve and task image digests and dependency artifacts. Rebuild and replay in the target, run official smoke/MCP/cancel, make the frozen holdout comparison, then export and independently verify all 29 tasks. The Linux test runtime and Windows preflight do not supply target-container evidence. |

### Synthetic score and failure table

| Fixture cell | Official mean over planned trials | Measured grades | Known all-must-pass fraction | Time, token and cost coverage |
| --- | ---: | ---: | ---: | --- |
| Model A / A0 | `(0.5 + 0.2 + 0) / 3 ≈ 0.2333` | 2/3 | 1/2 | 2/3 each |
| Model A / A1 | `(0.7 + 0 + 0.3) / 3 ≈ 0.3333` | 2/3 | 1/1 | 2/3 time, 1/3 tokens and cost |
| Model A / A0 → A1 | +0.10 difference of official aggregates | +0.20 measured delta for repeat 1, two missing pairs | 0 on repeat 1 | +4 s, +30 tokens and +$0.02 for repeat 1 |
| §9 failure count | 1 wrong output format or path | A0 / repeat 2 | Failed | `trace.json#item-2` points to the hand-calculated case in the test |

The official mean uses every planned task and repeat with zero for missing scores. In-progress reports expose the pending count. Paired deltas use complete evidence for each metric and show missing-pair counts. The all-must-pass rate uses known outcomes with explicit denominator and coverage. The report includes individual pairs, sample standard deviation when at least two deltas are known, and the score-versus-compute plot for time, reported tokens and measured cost. The test's other §9 categories have zero entries. The test values carry no benchmark ranking or pricing inference.

A retained CLI replay at `%TEMP%/orthogon-phase16-synthetic-replay` has six raw results. For example, `synthetic/memo/1/A0/attempt-1/results.json#/tasks/0` holds score 0.30 and 10 s, with trace `synthetic/memo/1/A0/attempt-1/trial/result.json`. The A1 fixture independently supplies 0.50 and 15 s on every repeat. `report.json` has SHA-256 `759a64d1093dfeb79d764d63bd302898f090c6048cc87ff2cc2ad1204e9577c7`. `score-versus-compute.svg` has SHA-256 `a0e4e8971e940d7ee900870861feab4086f2b1e5256ce6ba472cd462fe2eb76c`. Use the retained `plan.json` and run directory with the report command below.

The independent reviewer checked the synthetic denominator and complete-case delta, pairing keys, retry rules, stage activation, budget accounting, artifact provenance and the holdout boundary. The follow-up corrected retry classification, added pinned task verification and raw-result digests, and exposed pending rows and the official aggregate difference. Actual provider input can exceed its prior estimated reservation on settlement. Hard usage and spend guarantees require provider-side evidence.

## Reproduce

After installing the project dependencies, use the WSL offline runtime from the preceding handoff. Run the full script on the Linux checkout and again in the target task container with the declared parser dependencies available. [Phase 14–15 runtime](engineer-phases-14-15.md)

```bash
npm run typecheck
npm run build
node --import tsx scripts/engineer/experiment.ts matrix
bash scripts/engineer/verify-offline.sh .
ENGINEER_TEST_COMPILED=1 npx tsx --test tests/*.test.ts
git diff --check
```

Use an allowlisted staging directory for each entry. Run this from the Orthogonalis root and choose a new directory for each configuration. Set the model declaration to the approved condition's model. Write `experiment-settings.json` before fingerprinting, with the configuration, target milliseconds, budget limits, and any pricing or evidence-token settings. The runner checks the selected configuration, target and limits and requires the rest of the settings to match across the condition's Engineering Mode entries.

```bash
entry=$(mktemp -d)
mkdir -p "$entry/scripts/engineer"
cp package.json package-lock.json tsconfig.json "$entry/"
cp -r src "$entry/"
cp scripts/engineer/*.py scripts/engineer/requirements.txt "$entry/scripts/engineer/"
cp scripts/engineer/submission.yaml "$entry/submission.yaml"
# For A1–A4, append {src}/experiment-settings.json to the serve command in submission.yaml.
node --import tsx scripts/engineer/experiment.ts fingerprint "$entry"
```

The plan records version 1, the dataset revision, the Phase 1 split digest, the development task IDs, configurations, replicate IDs `[1,2,3]`, attempts, concurrency, evaluator kit revision and manifest digest. Each condition records ID, model, judge, container identity, time milliseconds, budget, seed support and each staged entry path and fingerprint. Plan order is condition then task then repeat, with the configuration order rotated across repeats. Retries reuse the same logical trial ID. Every experimental kit invocation uses `--no-export`. The report rebuilds from saved observations and verifies their raw result hashes. Preserve the entire run tree to retain `attempt-N/results.json#/tasks/0`, the Harbor trial result and regrade locators, subprocess logs, invocation records, and the plot tooltips.

```bash
node --import tsx scripts/engineer/experiment.ts run "$plan" "$runs" "$kit" "$tasks_dir" refs/comp/phase1/split.json "$local_env"
node --import tsx scripts/engineer/experiment.ts report "$plan" "$runs"
```

Windows preflight ran `uv run --offline python -m kit check "$entry" --cancel-test` and `uv run --offline python eval/run.py "$entry" --tasks data-hall-mep-routing --tasks-dir "$tasks_dir" --no-export --out "$smoke_eval"` from the pinned kit checkout. Missing cached PyYAML 6.0.4 and huggingface-hub prevented both invocations from reaching the evaluator. The raw logs are `%TEMP%/orthogon-phase16-kit.tap` and `%TEMP%/orthogon-phase16-eval.tap`. The actual Linux commands after provisioning the dependencies and approved routes are below. The final command requires the Phase 17 decision and frozen entry.

```bash
cd "$kit"
uv run python -m kit check "$entry" --cancel-test
uv run python eval/run.py "$entry" --tasks data-hall-mep-routing --tasks-dir "$tasks_dir" --no-export
uv run python eval/run.py "$frozen_entry" --tasks-dir "$tasks_dir"
```

After the final command, keep the kit-written manifest byte-for-byte. Verify all 29 task records, compare case-exact file and final-message paths against the public deliverable declarations, and hash the exported bytes independently against the evaluator's collected snapshot. That verification currently awaits the official export. The official competition page accessed 8 December 2026 lists 9 November 2026 through 5 January 2027 and six hours per task. The pinned kit lists 2 CPUs and 4 GB of memory in the serve container, a 120-second startup limit, 30 minutes to build, and 1 GiB per host-graded deliverable and 4 GiB total. The pinned rules leave hidden-test ranking open and the Kaggle evaluation fetch returned the page shell without evaluation text. Compute-cost ranking, cutoff time of day and timezone remain open. [Competition](https://ple-bench.com/competition) · [Kaggle evaluation](https://www.kaggle.com/competitions/physical-engineerings-last-exam/overview/evaluation) · [Rules and scoring](../refs/ple/docs/rules.md) · [Kit limits](../refs/ple/kit/README.md) · [Artifact declarations](../refs/ple/eval/dev_set.yaml)

## Phase 17 and freeze

Acceptance 17.1–17.4 remains open. There is no admitted A5 experiment, candidate comparison, selected bytes or shipped behavior change. An A5 trigger requires measured development failure evidence and a predeclared subset and selection criteria. Then run three A4/A5 repeats per eligible task, evaluate must-pass outcomes, score, time and cost, and record retain, remove or skip. In the event of a supported skip, record the measured failure breakdown and verify the chosen A1–A4 entry still follows its declared matrix.

The freeze record is pending. It must contain the A5 decision, frozen configuration and source fingerprint, A0 fingerprint, model and approved inference path, pinned datasets and split, dependency and image digests, exact evaluator arguments and raw locators for the clean rebuild and replay. Run the predeclared final comparison only after those identities are fixed, and open the eight holdout tasks at that point.
