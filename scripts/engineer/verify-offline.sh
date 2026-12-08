#!/usr/bin/env bash
# Run from a Linux checkout or pass the source checkout as the first argument.
# NODE_PATH is insufficient for ESM; supply Linux node_modules in the source
# checkout or via ENGINEER_NODE_MODULES when the source is on a Windows drive.
set -euo pipefail
source_dir="$(realpath "${1:-.}")"
if [[ $# -gt 0 ]]; then shift; fi
if [[ $# -eq 0 ]]; then
  set -- tests/engineer-files.test.ts tests/engineer-pdf.test.ts tests/pdf-attachments.test.ts tests/engineer-visual.test.ts tests/engineer-spreadsheets.test.ts tests/engineer-ple-spreadsheets.test.ts tests/engineer-documents.test.ts tests/engineer-technical.test.ts tests/engineer-dxf.test.ts tests/engineer-bim.test.ts tests/engineer-facts.test.ts tests/engineer-checks.test.ts tests/engineer-draft.test.ts tests/engineer-review.test.ts tests/engineer-controller.test.ts tests/engineer-entry.test.ts tests/engineer-ple.test.ts tests/engineer-ablation.test.ts tests/engineer-experiment.test.ts
fi
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
cp -r "$source_dir/src" "$source_dir/tests" "$source_dir/scripts" "$source_dir/logo" "$source_dir/package.json" "$source_dir/tsconfig.json" "$scratch/"
if [[ -n "${ENGINEER_PLE_ROOT:-}" ]]; then
  mkdir -p "$scratch/refs/comp/phase1"
  cp "$source_dir/refs/comp/phase1/fixtures.json" "$source_dir/refs/comp/phase1/split.json" "$scratch/refs/comp/phase1/"
fi
modules="${ENGINEER_NODE_MODULES:-$source_dir/node_modules}"
if [[ -d "$modules/ws" && -d "$modules/@types/ws" ]]; then
  ln -s "$modules" "$scratch/node_modules"
else
  # The pinned distributions have no platform binaries. Reuse the source
  # checkout's copies when the previously provisioned WSL runtime lacks them.
  mkdir -p "$scratch/node_modules/@types"
  for dependency in "$modules"/*; do
    [[ "${dependency##*/}" == @types || "${dependency##*/}" == ws ]] && continue
    ln -s "$dependency" "$scratch/node_modules/"
  done
  for dependency in "$modules/@types"/*; do
    [[ "${dependency##*/}" == ws ]] && continue
    ln -s "$dependency" "$scratch/node_modules/@types/"
  done
  ln -s "$source_dir/node_modules/ws" "$scratch/node_modules/"
  ln -s "$source_dir/node_modules/@types/ws" "$scratch/node_modules/@types/"
fi
cd "$scratch"
export ENGINEER_REAL_OCR=1
export ENGINEER_REAL_CALC=1
unshare --net bash -euc '
  test -z "$(ip route show)"
  test "$(ip -o link show | wc -l)" -eq 1
  ip link set lo up
  uname -sr
  node --version
  "${ENGINEER_PDF_PYTHON:-python3}" -B -c "import sys,pypdfium2 as p; print(sys.version,p.PYPDFIUM_INFO,p.PDFIUM_INFO)"
  tesseract --version | sed -n "1,2p"
  libreoffice --version
  node node_modules/typescript/bin/tsc --noEmit
  node node_modules/typescript/bin/tsc
  ENGINEER_TEST_COMPILED=1 node --import tsx --test --test-concurrency=1 "$@"
  printf "Output path: result.txt\n" > task.txt
  mkdir input
  printf "id;reading\n1;verify offline\n" > input/fixture.csv
  node dist/index.js /engineer setup input run task.txt
  file_id="$(node -p "require(process.argv[1]).files[0].id" ./run/file-map.json)"
  node dist/index.js /engineer read run "$file_id" --range B2 | grep -q "verify offline"
' bash "$@"
