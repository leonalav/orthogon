# /engineer CAD and BIM evidence

## Phase 8 complete in Ubuntu WSL

Use `/engineer setup ROOT RUN TASK`, `map RUN`, `search RUN QUERY`, and
`read RUN FILE_ID --entity SELECTOR`. Run
`geometry RUN FILE_ID bounds SELECTOR` for supported extents. The same index
backs `engineer_map`, `engineer_search`, `engineer_read`, and
`engineer_geometry`. An unflagged CLI map prints the prompt prefix verbatim.
Use `map RUN --budget 3000` for the model-equivalent response. Follow
`--continue POINTER` with the same selection. Geometry and map items carry
JSON as text. Concatenate chunks in offset order before parsing.

DXF locators carry a source handle, containing insert handles in outermost-first
order, layout and effective layer. The layer table counts placed entities across
layouts, including each traversed INSERT record and expanded child. Attached
attributes and unplaced block definitions are excluded from the counts. Layer
`0` inside an insert inherits the effective insert layer. TEXT and ATTRIB
retain the decoded source value. MTEXT yields its visible plain text with
paragraph breaks. Known sheet, revision and title attribute tags appear in the
map when their values agree. The complete values remain addressable at the
individual attribute records.

INSERT coordinates use ezdxf's row-vector matrices. The child matrix applies
the block base-point offset, scale, OCS orientation, rotation and insertion
translation. `child @ parent` maps the child definition into layout WCS.
Position returns the DXF insertion anchor. Bounds are axis-aligned world
extents of LINE, straight LWPOLYLINE centerlines, and transformed ARC and
CIRCLE curves. Arc bounds evaluate endpoints and in-sweep coordinate extrema.
Length supports LINE and straight LWPOLYLINE centerlines. The map's modelspace
aggregate covers only those supported shapes. Results retain floating-point
precision and normalize lengths and XYZ coordinates to metres. Synthetic tests
use 1e-9 absolute tolerance. Missing, zero or unsupported `$INSUNITS` and
conflicting explicit BLOCK_RECORD units withhold normalized values.
Paper layouts use their own BLOCK_RECORD unit declaration. Broken
insert scans report the affected locator and leave valid records available.

The Phase 1 inventory contains zero solver-visible DWG in the inventoried
project roots. Encountered DWG maps as unsupported. Supplied PDF or image views
use Phase 4's positioned text, overview and crop commands. The pinned DXF
assertion uses its exact vector entity and needs no raster inspection.

### Phase 8 verification

The pre-edit Windows checkout was `checkpoint5-harness-fixes` at
`9d17f51fccf0a226f0331ab4ae64d7b51bb4e715`. Git reported 47 tracked modified
files including Checkpoint 5 sources and compiled output, package manifests and
existing tests. Prior engineer adapters, tests, scripts, docs and compiled
output were untracked. The pre-edit full suite reported 306 pass, 3 fail, 12 skip
with the pinned-root and optional Windows readers unset. Two failures were
shared workbook formulas without openpyxl. The event-loop regression measured
198 ms against its 150 ms limit. The first restricted shell could not initialize
the `tsx` runner.

Run from Ubuntu with Linux npm dependencies, the Python requirements installed,
and `ENGINEER_PLE_ROOT` set to the source snapshot directory containing
`tasks`. `ENGINEER_NODE_MODULES` can point to a Linux npm installation when
the source checkout is Windows-mounted.

~~~bash
export ENGINEER_PLE_ROOT=/root/.local/share/orthogon/ple/b3857a3fea39a695e18f845d4a88f29442e96e75
export ENGINEER_PDF_PYTHON=/usr/bin/python3
bash scripts/engineer/verify-offline.sh . tests/engineer-dxf.test.ts
bash scripts/engineer/verify-offline.sh .
~~~

Ubuntu 24.04 WSL2 x86_64, Node 22.22.3 and Python 3.12.3 ran with a separate
network namespace containing only loopback and no IP routes. The focused DXF
command initially had 0 pass, 4 fail, 0 skip with no DXF adapter or geometry
tool, no exact pinned locator, and no oversized DXF continuation. The completed
command had 4 pass, 0 fail, 0 skip with the independent JavaScript
`cl100k_base` encoder. The full focused script passed 47 tests with zero failures
or skips, including the prior drawing, OCR, Calc, legacy XLS and PDF attachment
regressions. The focused round with the independent encoder verified:

| Criterion | Fixture and expected/observed evidence |
| --- | --- |
| Map, citations and failure locality | `tests/fixtures/engineer-dxf.py` generates two placements of DETAIL, a title block, a missing reference and both TEXT and MTEXT. Six WIRING entities, exact SHEET and REVISION values, distinct insert paths after reopening, a locatable broken insert, failed corrupt DXF and unsupported DWG all matched. |
| Geometry and units | The same generator writes inch ASCII, equivalent millimetre binary, and missing, zero and conflicting unit fixtures. Analytical line endpoints bound the first occurrence at x −20 to 10 and y 20 in inches. The second runs from y 60 to 66 at x 50. The first length is 0.762 m in both files. Nested circle bounds are x 0–20, y 8–32 in inches. All unresolved unit cases retained raw length. |
| Pinned development DXF | The manifest DXF SHA-256 is `c49eb8b4957824af153a60d6ae0a3be14194d3fdd26f361d0b62f4832323d0e5`. Reading original group-code pairs before implementing confirmed handle `35`, TEXT on LABELS, insertion (1122, 730, 0), 30 text characters and unit code 2. Production results matched. |
| Model and CLI contract | The generator produces a 2,500-segment MTEXT and 160 repeated records. Full JSON including locators and cursors stayed within 3,000 tokens. A 128-token geometry read also resumed exactly. Invalid and stale pointers failed, equivalent roots yielded identical maps, the throwing model stub stayed unused, and the prompt prefix survived all reads. |

### DXF runtime and redistribution

`ezdxf==1.4.4` ran from the PyPI
`ezdxf-1.4.4-cp312-cp312-manylinux_2_17_x86_64.manylinux2014_x86_64.whl`.
Lookup follows `ENGINEER_PDF_PYTHON` and defaults to `python3` on Linux or
`python` on Windows. ezdxf uses MIT. The tested resolver installed fonttools
4.69.1 (MIT with external notices), NumPy 2.5.5 (BSD and bundled notices),
pyparsing 3.3.3 (MIT), and typing_extensions 4.16.0 (PSF-2.0).
Redistribution requires retaining the wheel's license and third-party notices,
including native libraries packaged with NumPy. The repository pins the parser
and does not vendor wheels. Test-only js-tiktoken 1.0.21 and base64-js 1.5.1 are
MIT and resolved by the npm lockfile.

The pinned drawing's container declares ezdxf 1.4.4. The installed WSL version
was checked separately. Actual target-container verification remains open
until `bash scripts/engineer/verify-offline.sh .` runs inside that container
with its solver-visible sources and installed tooling.

## Phase 9 complete in Ubuntu WSL

IFC selectors use STEP instance numbers such as `ifc:30`. Citations also
carry the element type and GlobalId. The map stores spatial nodes and their
parent STEP IDs. Targeted reads return the spatial path, local placement
chain and world placement matrix. Searchable property, material and
quantity records carry source definition and relationship IDs and any
explicit unit reference. Declared quantities remain available alongside
computed measurements.

IFC placement uses column vectors. Parent matrices compose on the left.
RefDirection is projected onto the plane perpendicular to Axis. Bounds
cover tessellated Body geometry in the model placement frame, before
geospatial map conversion. Computed volume integrates one closed,
consistently oriented and connected triangle shell. Curves are subject to
tessellation error. Volume scales by the cube of the project length factor
and is reported in m³. Synthetic bounds and volumes use 1e-8 absolute
tolerance in SI units. Invalid representations or placements produce
element-local diagnostics. Unresolved units withhold normalized results.
Multipart volumes and disconnected interior shells remain unresolved.
The development evidence supported bounds and volume. The query interface
rejects clash and clearance requests.

PLY 1.0 supports ASCII and little-endian binary vertices with scalar
properties and optional uniform-length face index lists. The reader
returns XYZ and face indices in source order. Other vertex properties,
such as intensity, are outside the returned XYZ record. Select
`ply:vertex:0`, `ply:vertex:256` or later 256-row blocks. Use `ply:face:0`
and later blocks for faces. Locators use inclusive zero-based rows.
`ply:mesh` provides raw bounds, with normalized bounds unresolved because
PLY has no standard length-unit field.

### Format scope

- Phase 1 counted two PLY inputs in diaphragm-shear project trees. The
  seismic scan is in development and is a binary little-endian point cloud
  without faces. The other input is in holdout and was excluded from
  fixture selection. Synthetic tests cover uniform faces for both
  supported encodings.
- Six FreeCAD files span three project trees, including four files in two
  development project trees. The pinned `OAS-WUI-01_revC.FCStd` has SHA-256
  `2a3fca869ba269d465939b6d49dffc2426f7f7d1cdfa4096803606b9e15372c2`.
  The archive contains `Document.xml`, `GuiDocument.xml` and a BREP member.
  `Document.xml` identifies one `Part::Feature`. The companion
  `Geometry/OAS_wall_assembly_section.png` is a 1600 × 2000 Phase 4 source
  with SHA-256 `830d0a8264f04a996dcbf0cb8764e7c6dd78a2abd71a49e27ef29885b236a7cf`.
  FCStd maps as unsupported. A supplied section or PDF can be read via
  `render RUN FILE_ID` and a detail `--box`. On Windows, compiled setup
  recorded the expected hashes and support status for the FCStd and
  companion PNG. The overview and crop at `--box 0,0,320,400` produced
  distinct crop IDs tied to file ID `38b0dbac4b2ca486eba7dc12`.
  Native BREP dimensions require a supported export. Neither development
  task container declares FreeCAD.
- The solver-visible project inventory contains zero STEP or STP files.
  Published STEP paths occur under application tooling. Encountered STEP
  files map as unsupported, with an IFC export or supplied PDF or image
  available as a path to the supported readers.

### Phase 9 verification

Use the Ubuntu WSL environment from Phase 8.

~~~bash
bash scripts/engineer/verify-offline.sh . tests/engineer-bim.test.ts
bash scripts/engineer/verify-offline.sh .
~~~

| Criterion | Fixture and expected/observed evidence |
| --- | --- |
| Identity and source fields | `tests/fixtures/engineer-ifc.ts` generates two same-named beams. STEP IDs 30 and 34 resolve independently after reopening. Beam 30 follows Project → Site → Building → Level 2. The property, declared volume and material citations preserve distinct source and relationship IDs. |
| Placement and geometry | The synthetic rectangular solids in metres and millimetres match the analytically calculated first bounds (4, 23, 38)–(6, 27, 41) m and volume 24 m³. Tests exercise a skew reference direction, a cyclic chain, invalid Body geometry and missing project units. |
| Pinned IFC | SHA-256 `73f50c8fac0a8fb38a7aceb87fd6046bb0856313c16c37f3cd365c7eccf678cd`. Direct STEP inspection identified entity #111 as IFC Slab with a GlobalId hashing to `d083d54b91dc9baed10202f73bc9ef895a4a50d7c9cb4c71b828faa4afe06906`. The compiled read matched the identity and the geometry query resolved its bounds. |
| PLY | Hand-written ASCII and binary fixtures contain three known vertices and one known face. Both match bounds (−1, 2, 3)–(4, 8, 5). Truncated binary faces, entirely missing face bytes, fractional indices and wrong face index counts fail. The pinned scan SHA-256 is `bc7ff72593e61aa246301bc91eecce7990dfdd2c1fe2298dac92d022badf123b`. Independent float decoding established 313,102 vertices, zero faces and first XYZ JSON hash `f6b247aed4a977b1eec3f54245596b72325057addcaddc622b08f9e590a5eba8`. The production reader matched those checks. |
| Model and compiled CLI | A synthetic property contains 1,700 repeated patterns. An independent encoder counts the full serialized responses and verifies reconstruction, order and stale-pointer rejection. Reopened and independent runs retain identical maps and locators. Setup leaves the throwing model stub unused. |

The pre-implementation Phase 9 run had 0 pass, 5 fail, 0 skip. Both readers
reported unsupported and the pinned sources had no usable entity selectors
or mesh map. Follow-up regressions reproduced the missing world placement
matrix, a wrongly accepted binary PLY with zero available face bytes, and a
wrongly rejected skew IFC placement before correcting them.

The final Ubuntu WSL offline script passed 53 tests, with zero failures
and zero skips. Its six BIM tests and four DXF tests include all three
pinned development sources. The earlier Windows workbook failures cleared
with the pinned Python dependencies installed. The Windows full suite
passed 328 tests, with zero failures and three skips. The skipped OCR,
Calc and legacy XLS cases passed in the final WSL run. The event-loop
test passed in the final Windows suite and the isolated responsiveness
file passed 3/3 using the original 150 ms threshold.

~~~powershell
$env:ENGINEER_PDF_PYTHON = (Get-Command python).Source
$env:ENGINEER_PLE_ROOT = (Resolve-Path refs/comp/data).Path
$env:ENGINEER_TEST_COMPILED = '1'
npm run typecheck
npm run build
npx tsx --test (Get-ChildItem tests -Filter '*.test.ts').FullName
npx tsx --test tests/orchestrator-responsiveness.test.ts
git diff --check
~~~

The final full suite ran on Windows x64 with Node 22.22.3 and Python
3.14.3. Typecheck, build and diff checks exited zero.

### Phase 9 runtime and redistribution

Lookup follows `ENGINEER_PDF_PYTHON`, as for DXF. The Ubuntu x86_64 runtime
used PyPI `ifcopenshell-0.8.5-py312-none-manylinux_2_31_x86_64.whl` and
`trimesh-4.11.3-py3-none-any.whl` (MIT). The Windows runtime used
`ifcopenshell-0.8.5-py314-none-win_amd64.whl`, the same Trimesh wheel and
`ezdxf-1.4.4-py3-none-any.whl`. IfcOpenShell is an external LGPLv3+
dependency installed separately. Redistribution of its runtime would
require the applicable LGPL notices and corresponding source or a source
offer, as well as compliance with native dependency terms. The repository
does not vendor Python packages or gated inputs.

The installed IFC dependency versions were NumPy 2.5.5, Shapely 2.2.0
(BSD-3-Clause with GEOS LGPL notices), isodate 0.7.2 (BSD), python-dateutil
4.0.0 (BSD-3-Clause), lark 1.3.1 (MIT), typing_extensions 4.16.0 (PSF-2.0)
and tzdata 2026.6 (Apache-2.0 and IANA data notices). Trimesh used NumPy
with texture resolution disabled. The pinned IFC task declares
IfcOpenShell 0.8.5. The pinned PLY task has no declared mesh reader.
Installed target-container versions and runtime behavior remain open.

### Open verification

Run `bash scripts/engineer/verify-offline.sh .` in the actual target
container with its installed tools and solver-visible inputs. This is the
remaining target-container check for both phases. The official PLE smoke,
A0 baseline, and live Stage 2 vision retain their earlier open status.
Their replay paths and missing dependencies are recorded in the earlier
handoff. [Phase 6–7 handoff](engineer-phases-6-7.md#still-open)
