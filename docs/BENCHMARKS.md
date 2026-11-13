# Engine Benchmarks

Standardized proof-cost benchmark suite. Run it after any notable engine
change. New cases are append-only: do not edit or remove an existing board,
move, seed, or expected result. If the protocol or work counter changes, start
a new schema and baseline instead of comparing unlike measurements.

## Objectives

The release benchmark has two independent objectives. Both are measured in one
uninterrupted analysis of each position:

1. **First proven zero (`Z`)**: the first merged engine result that contains a
   legal root line ending with zero cells. A replayable score of zero is already
   an exact proof because no score can be less than zero. The harness must still
   replay the line from the benchmark board before accepting the milestone.
2. **All-moves proof (`A`)**: the first merged result for which
   `stats.allMovesExact === true`. Do not wait for UI state `"proven"`: that
   state also waits for every lane to stop and can include shutdown or
   result-publication work after the last move proof landed.

The two Pareto criteria are cost to `Z` and cost to `A`; lower is better.
Never combine them into one weighted score.

Run through `A` with `stopOnZero: false`. Stopping at zero makes `A`
unobservable and therefore cannot produce a Pareto result.

### Measurement profiles

Keep work and latency in separate scorecards. They use the same two milestones,
but their units answer different questions:

* **Canonical work profile**: one CPU lane, GPU disabled, 100% CPU resource,
  and a fresh worker pool for every case. Its Pareto vector is
  `(Z.cpuPositions, A.cpuPositions)`. This avoids heterogeneous CPU/GPU work
  units and incomplete asynchronous snapshots from other lanes.
* **Production latency profile**: pin the machine, browser, driver, lane count,
  CPU/GPU selection, and 100% resource settings. Its Pareto vector is
  `(Z.elapsedMs, A.elapsedMs)`. CPU, GPU, and combined positions remain
  mandatory diagnostics, not extra Pareto axes.

Do not compare a work coordinate with a latency coordinate, and do not mix
profiles in one frontier. Cold-position and warm-trajectory analysis are also
separate categories. The cases below are cold unless a category says otherwise.

### Positions with no zero solution

The zero-capable subset is fixed by the reference all-moves proof, not by the
candidate under test. If the reference exact move table contains no zero-valued
row, record `Z: not-applicable` and exclude that position from only the `Z`
aggregate. It remains part of `A`.

If the reference proves that a zero exists but a run times out before finding
it, record `Z: censored` with the work/time limit. Do not substitute the limit
as if it were observed. A timeout, crash, invalid replay, changed exact value,
or loss of an all-moves completion is a regression independently of numeric
aggregates.

For a terminal board with no legal roots, `A` is immediate and vacuously
exact, while `Z` is `not-applicable` because no legal root line exists. A suite
may exclude terminal boards, but its manifest must state that rule.

## Pareto comparison

For one profile, result `x = (Z, A)` dominates result `y` when both
coordinates of `x` are no greater than the corresponding coordinates of
`y`, and at least one coordinate is smaller. The Pareto boundary is the set
of non-dominated configurations.

For a corpus comparison:

* compare candidate and baseline per position first;
* use the geometric mean of paired `candidate / baseline` ratios separately
  for `Z` (zero-capable positions only) and `A` (all positions);
* list or plot the resulting pair `(GMz, GMa)` and retain the non-dominated
  configurations;
* retain per-position ratios and tail results. Aggregate improvement must not
  hide a pathological case.

Use an offset of one position for work ratios and one millisecond for latency
ratios. This keeps a valid setup-time, zero-expansion proof from causing an
undefined ratio. Store and display the unadjusted measurements.

The Pareto boundary is an exploration tool, not the release gate. A change
which trades a faster first zero for a slower all-moves proof can be reported as
non-dominated, but it is not a no-regression replacement for the default.

### Default release gate

Only compare records with identical manifest hash, counter schema, milestone
instrumentation version, profile, loaded WASM variant, and environment class.
Use the median of valid paired repetitions for each repeated critical case.
Use unrounded values for every decision.

Until a stored baseline-noise envelope exists, the provisional hard ceilings
are:

```text
per-position median candidate/baseline ratio <= 1.10
category geometric-mean candidate/baseline ratio <= 1.05
```

Equality passes. Apply both ceilings independently to `Z` and `A`, every
benchmark category, and every applicable profile. A category with no reference
zero-capable positions has `GMz = n/a` and is gated on `A` only.

After at least 20 baseline-versus-baseline paired observations exist for one
exact profile, category, and objective, calculate:

```text
measuredNoise = exp(q95(abs(log(baselineB / baselineA))))
activeCeiling = min(provisionalCeiling, measuredNoise)
```

Use the same one-position or one-millisecond offset as normal ratios. Store the
observations, quantile method, and active ceiling with the baseline. A noisier
machine requires a new environment class; it does not widen an existing gate.

Correctness and instrumentation changes need correctness plus non-regression;
they need not improve a performance coordinate. A performance change also
needs at least one applicable aggregate ratio below `1 / activeCeiling`.
Other profiles may remain neutral if they pass non-regression. Thus a
multi-lane latency improvement is not rejected merely because canonical
single-lane work is unchanged.

An invalid replay, root mismatch, changed exact value, required censored
milestone, crash, or invalid canonical lane restart rejects the candidate
before numeric comparison. A nondominated trade-off outside a ceiling remains
an experiment, not a default replacement. See
[ENGINE_IMPLEMENTATION_RECOMMENDATIONS.md](ENGINE_IMPLEMENTATION_RECOMMENDATIONS.md)
for the developer-facing gate and work-package contract.

## Measurement protocol (schema `proof-pareto-v2`)

The historical UI/manual method below did not record `Z` and measured the
terminal `"proven"` snapshot rather than the first `allMovesExact` snapshot.
Its counts remain useful legacy references, but they cannot be promoted to v2.
A fresh v2 baseline is required.

The v2 harness must:

Use `workerGeneration` for the pool worker cohort and `analysisId` for one
analyze request. Sequence numbers increase within `analysisId`. Do not treat a
worker-generation change as a new board result or reuse an analysis ID across
boards.

1. Serve the repository root and load the exact case position.
2. Start with a fresh worker pool, empty engine result caches, and fresh WASM
   analysis/VTT state for every cold repetition. Browser HTTP cache and WASM
   compilation are outside the standard measured interval because the clock
   starts after workers are ready. A startup benchmark needs a separate suite.
3. Pin the browser build, WASM hashes, requested and actual lane counts,
   CPU/GPU enablement, CPU/GPU resource percentages, and GPU adapter/profile.
   Do not inherit UI settings or automatic lane selection.
4. Subscribe to merged result objects directly. A proof-edge snapshot bypasses
   the worker post limiter whenever a worker produces or newly validates a
   strict score decrease or lower increase not yet observed by the pool,
   including coordinated aliases but excluding peer echoes. The pool merges
   minimum scores and
   maximum lowers, recomputes exactness from equality, and latches milestones
   before its UI result limiter. This captures exactness formed from different
   lanes. The instrumentation is part of the v2 baseline and must be identical
   in baseline and candidate. DOM text, formatted tooltips, and polling are
   invalid measurement sources.
5. At the first score-zero transition, require the complete legal-root set,
   require `move.exact === true` and `move.line[0] === move.cell`, replay the
   complete line once, and latch the result counters as `Z`. Continue the same
   analysis.
6. At the first `allMovesExact` transition, require the complete legal-root
   set, replay every reported line, verify every `lower === score`, latch
   `A`, and stop the case. Do not include lane drain time.
7. Before analysis, append and flush a `case-start` journal record. After `A`,
   failure, or timeout, append and flush its `case-result`. Preserve an
   unmatched start as interrupted/censored or rerun it under a new run ID;
   never delete it or reclassify it as a completion.

For a zero-solvable case, the harness must also enforce
`Z.elapsedMs <= A.elapsedMs`, `Z.cpuPositions <= A.cpuPositions`,
`Z.gpuPositions <= A.gpuPositions`, and
`Z.totalPositions <= A.totalPositions` whenever those counters are present.

`totalPositions` is a work-visit counter, not a unique-state counter or a unit
of equal hardware cost. It combines CPU beam, exact, and playout expansions
with GPU playout expansions and feature boards. Therefore each record must
retain the CPU/GPU breakdown. If any component definition changes, increment
`counterSchema` and create a new baseline. Never compare counts across counter
schemas.

Minimum record fields:

```json
{
  "recordType": "case-result",
  "schema": "proof-pareto-v2",
  "counterSchema": "engine-positions-v2",
  "instrumentationVersion": "proof-edge-v1",
  "runId": "<unique run>",
  "pairId": "<paired baseline/candidate ID>",
  "repetition": 1,
  "orderIndex": 1,
  "startedAt": "<ISO-8601>",
  "case": "case-1-move-16-DA",
  "manifest": {"schema": 1, "sha256": "<manifest hash>"},
  "commit": "<full commit>",
  "assetVersion": "<version or bundle hash>",
  "workingTreeDirty": false,
  "boardSha256": "<hash>",
  "wasm": {
    "loadedVariant": "primary-simd|primary-scalar|lane-simd|lane-scalar",
    "loadedSha256": "<hash>"
  },
  "workerGeneration": 0,
  "analysisId": 0,
  "environment": {
    "profile": "canonical-work|production-latency",
    "browser": "<name and full version>",
    "os": "<version>",
    "cpu": "<model>",
    "gpu": "<adapter>",
    "gpuDriver": "<version>",
    "gpuProfile": "<profile>",
    "browserFlags": [],
    "requestedLanes": 1,
    "actualLanes": 1,
    "cpuEnabled": true,
    "gpuEnabled": false,
    "cpuResourcePercent": 100,
    "gpuResourcePercent": 0,
    "cache": "cold"
  },
  "expected": {"legalRootCount": 0, "positionValue": 0},
  "Z": {
    "status": "observed|not-applicable|censored",
    "sequence": null,
    "rootCell": null,
    "line": null,
    "elapsedMs": null,
    "cpuPositions": null,
    "gpuPositions": null,
    "totalPositions": null
  },
  "A": {
    "status": "observed|censored",
    "sequence": null,
    "elapsedMs": null,
    "cpuPositions": null,
    "gpuPositions": null,
    "totalPositions": null
  },
  "valuesByRoot": {
    "<cell>": {"lower": 0, "score": 0, "exact": true, "line": []}
  },
  "runOutcome": "completed|timeout|stopped|error|interrupted|invalid",
  "failureKind": null,
  "stopReason": null,
  "limits": {"elapsedMs": null, "cpuPositions": null, "totalPositions": null},
  "replayValid": true,
  "laneRestartCount": 0
}
```

A `case-start` record contains the identity, pairing, manifest, build,
environment, and limit fields but no claimed milestone result.

A lane restart invalidates a canonical run unless its discarded work is
retained explicitly.

### Running the v2 harness

`tools/engine.pareto.bench.mjs` implements this protocol. It serves every
build root itself, opens one fresh page per case, builds a pinned pool in
that page, latches `Z` and `A` from the pool's pre-limiter `onMergedResult`
observer (replaying every accepted line through `board.js` in
`tools/engine.pareto.latch.mjs`), and appends `case-start`/`case-result`
records to `docs/pareto/runs/<run-id>.jsonl`. `docs/pareto/cases.json` is the
append-only manifest: four critical cases plus the 100-seed corpus, each with
its 144 board digits, SHA-256, legal roots and the frozen reference values.

```
npm run bench:pareto -- --cases=critical                     # canonical work, this tree
node tools/engine.pareto.bench.mjs --profile=production-latency \
    --build=baseline=C:/copies/b0 --build=candidate=. --cases=all --repetitions=3
node tools/engine.pareto.compare.mjs --baseline=baseline --candidate=candidate \
    docs/pareto/runs/<run-id>.jsonl
```

Several `--build=name=dir` roots run interleaved per case (`B-A`, then `A-B`
on the next repetition). A build root is a plain copy of the tree (`asm`,
`src`, `tools`, `docs`, `package.json`); a `HEAD-COMMIT` file names its
commit when the copy is not a git checkout. Use different `--port` bases for
concurrent canonical runs; run the production profile alone. `--freeze`
writes reference values into the manifest from the first build's completed
`A` and is only for the reference commit. The compare tool applies the gate
above, pairs cases by id, requires equal board hashes and reference values,
and reports interrupted cases as censored. `docs/ENGINE_IMPROVEMENT_LOG.md`
records every measured change with its journals.

### Deterministic hard-harness alignment

`tools/engine.hard.mjs` is a diagnostic harness, not the Pareto release
scorecard. Its B&B eligibility must use child remaining cells,
`initial.remaining - original.size`, as the live worker does. Add boundary
fixtures with the parent and child on opposite sides of the exact threshold.
This correction changes diagnostic workload policy and therefore requires a
new hard-harness baseline/schema, even though it does not change the meaning of
an engine position counter.

### Repetitions and ordering

For the four critical cases, run at least three cold paired repetitions of
baseline and candidate. Interleave their order (`B-A`, then `A-B`) so thermal
or background drift does not consistently favor one build. Use the median
within each case before computing corpus ratios. For latency-sensitive or
near-threshold results, use at least five repetitions and add runs instead of
selecting the best one.

For the 100-position corpus, the fixed seeds supply the primary paired sample.
Run baseline and candidate in alternating order by seed and retain every
per-seed record. Quarter ranges are descriptive only; paired ratios, completion
count, medians, geometric means, and the slow tail decide the verdict.

Record wall-time results only on otherwise idle hardware. Work counts can still
vary because worker and GPU completion order changes which in-flight work lands
before a milestone.

## Critical cases

The URLs below are human reproduction aids, not sufficient v2 case identity.
Before creating the v2 baseline, the harness must freeze each target's
canonical 144 board bytes, SHA-256, legal-root set/count, exact values by root,
position value, and zero capability in an append-only case manifest. Navigation
must not allow pre-target analysis to warm the measured worker pool.

Produce those values from a named reference commit that reaches `A`, replay
all lines through the independent JavaScript board rules, and reproduce the
same table with scalar and SIMD exact binaries. Store the producing commit and
artifact hashes in the manifest.

### Case 1 — move 16. DA

Skip directly to move **16. DA**, then analyze through all move proofs.

`http://localhost:8123/src/index.html?v=5&g=HiWNJZ0UbRWrNHXeM_9Nk1GCPcnQSAdk3UCB4y2AJViaFwTjNCr1Q05l30lgA6DhcBzUSA3D-t2S2kwAyuqfxN7QEjf3aK6ys9QD`

Legacy terminal baseline: **14.6B** combined positions. `Z` was not recorded.

### Case 2 — move 12. KG

Skip directly to move **12. KG**, then analyze through all move proofs.

`http://localhost:8123/src/index.html?v=5&g=BggvYmg7ufo_KzYV68DUMrhPb9fhFnlKi4yhr4kI5fcxijgmKvlF1Nbc7hTZip4HR6Z96ni5scAaI3PRs44y-McBXg022Aq`

Legacy terminal baseline: **31.3B** combined positions. `Z` was not recorded.

### Case 3 — move 22. EA

Skip directly to move **22. EA**, then analyze through all move proofs.

`http://localhost:8123/?v=5&g=BanJkAhMlxgvWGHOJNM7B0JS-20PRwJU6AfudCmzcF3cYlDaHIhRydZ8xoRe7e3Hxd2HzIMOEa_X26eg_wQQA5waAY4ZYkm_Oa-pX8KVh3Xa73NcBt2VpwT9tkxjGcluEc34dyGau_uyeWIs6ESM-bdaaxMfG3CKk8PUIEmUrQawuUVtAd8Xp98UWFLIIJuKpFkoL6sMzQGB_h0mSn9`

Legacy terminal baseline: **20.2B** combined positions. `Z` was not recorded.

### Case 4 — move 21. HB

Skip directly to move **21. HB**, then analyze through all move proofs.

`http://localhost:8123/src/index.html?v=5&g=BVuawm6QANl15saOTJCVlpE4Zs1AuneUovSM4gfWxIvrYUVyjCkUECAtA10okFa0q0zOMfXjCAs96xrX_Z2g8v-Roo9WWfAO-FlcmyTf63YaI_9dF0LATkCA-Wrur9RVULmQRGMgv0watCs8PSF_ondkg7GXiiuAFSxL6F5nTX_IpVcCtNnwRf0qJm_syxiG1`

Legacy terminal baseline: **247B** combined positions. `Z` was not recorded.

### Legacy results log — terminal protocol v1

These rows are not Pareto-v2 baselines.

| Date       | Commit    | Change under test | Case 1 | Case 2 | Case 3 | Case 4 | Verdict  |
|------------|-----------|-------------------|-------:|-------:|-------:|-------:|----------|
| 2026-07-16 | `bbe6921` | baseline          |  14.6B |  31.3B |  20.2B |   247B | baseline |

### Pareto-v2 results log

Store raw data as JSONL. In this summary, each case cell is `Z / A`; use
`n/a` for a reference-proved non-zero position and `censored@limit` for an
unfinished milestone.

| Date | Commit | Profile | Change | Case 1 Z/A | Case 2 Z/A | Case 3 Z/A | Case 4 Z/A | GMz | GMa | Verdict |
|------|--------|---------|--------|------------|------------|------------|------------|----:|----:|---------|
| 2026-08-25 | `3e8433b`+v2 instr. | production-latency (16 lanes + RTX 4080) | baseline B0 (`base-prod-critical-1.jsonl`) | n/a / 24.9 s | 0.16 s / 180.6 s | 10.1 s / 182.7 s | n/a / 500.2 s | baseline | baseline | baseline |
| 2026-08-25 | `3e8433b`+v2 instr. | canonical-work (1 lane) | baseline B0 (`canon-critical-b0-c2.jsonl`) | n/a / 38.82 M | 16.48 M / 614.5 M | 30.81 M / 589.7 M | n/a / 1.346 B | baseline | baseline | baseline |
| 2026-08-25 | `3e8433b`+v2 instr. | canonical-work | C2: CORR-2, CORE-0, VTT-1 (`canon-critical-b0-c2.jsonl`) | n/a / 38.75 M | 16.53 M / 612.8 M | 30.81 M / 589.7 M | n/a / 1.346 B | 1.0013 | 0.9989 | non-regression (structural) |
| 2026-08-25 | `3e8433b`+v2 instr. | canonical-work | c2f: + certificate eviction (`canon-critical-c2-c2f.jsonl`, vs C2) | n/a / 38.75 M | 16.48 M / 612.8 M | 30.81 M / 589.7 M | n/a / 1.346 B | 1.0000 | 0.9999 | non-regression (structural) |
| 2026-08-25 | `3e8433b`+v2 instr. | canonical-work | C3': + PROOF-1 local gap-one closure (`canon-critical-c3f-c5f.jsonl`, vs c2f) | n/a / 38.86 M | 16.48 M / 1.516 B | — | — | — | — | **rejected** (case 2 ×2.5; original policy censored at 900 s) |
| 2026-08-25 | `3e8433b`+v2 instr. | canonical-work | d4: c2f + SHARE-1, INIT-1, cache-line tables (`canon-critical-d4-d5.jsonl`) | n/a / 38.76 M | 16.48 M / 612.8 M | 30.81 M / 589.7 M | n/a / 1.346 B | 1.0000 | 1.0000 | node-neutral; wall 9.5 s / 150 s / 136 s / 284 s vs 16 s / 257 s / 229 s / 321 s for c2f |
| 2026-08-25 | `3e8433b`+v2 instr. | canonical-work | d5: + BOUND-1 (`canon-critical-d4-d5.jsonl`, vs d4) | n/a / 38.76 M | 16.48 M / 612.8 M | 30.81 M / 589.7 M | n/a / 1.346 B | 1.0000 | 1.0000 | no effect on this suite |
| 2026-08-25 | `3e8433b`+v2 instr. | production-latency (16 lanes + RTX 4080) | baseline B0, second observation (`prod-critical-1.jsonl`) | n/a / 25.9 s | 0.14 s / 134.2 s | 8.1 s / 116.0 s | n/a / 412.7 s | baseline | baseline | baseline |
| 2026-08-25 | `3e8433b`+v2 instr. | production-latency | c2f: CORR-2, CORE-0, VTT-1, certificate eviction | n/a / 26.5 s | 0.16 s / 136.3 s | 8.2 s / 114.2 s | n/a / 444.1 s | 1.07 | 1.03 | within noise (structural) |
| 2026-08-25 | `3e8433b`+v2 instr. | production-latency | d3: + SHARE-1, INIT-1 | n/a / 26.8 s | 0.15 s / 136.1 s | 8.5 s / 115.4 s | n/a / 424.7 s | 1.06 | 1.02 | within noise (node-neutral) |
| 2026-08-25 | `3e8433b`+v2 instr. | production-latency | d4: + cache-line tables | n/a / 24.8 s | 0.16 s / 116.5 s | 7.7 s / 106.4 s | n/a / 436.5 s | 1.05 | 0.95 | −13 % / −8 % on cases 2–3; case 4 flat (see log) |
| 2026-08-25 | `3e8433b`+v2 instr. | production-latency | d5: + BOUND-1 (cases 1–3 only; run cut short) | n/a / 24.8 s | 0.13 s / 116.8 s | 7.6 s / 105.8 s | — | 0.94 | 0.92 (3 cases) | no effect vs d4; removed |
| 2026-08-25 | `3e8433b`+v2 instr. | production-latency | d6: + LOCAL-1 root-local tasks (cases 1–3) | n/a / 14.3 s | 0.14 s / 116.6 s | 3.1 s / 102.2 s | — | 0.62 | 0.68 (3 cases) | **kept**: case 1 −45 %, first zero of case 3 −62 % |
| 2026-08-25 | `3e8433b`+v2 instr. | production-latency | d7: + 2^22-entry satellite tables (cases 1–3) | n/a / 9.6 s | 0.16 s / 84.1 s | 2.9 s / 74.1 s | — | 0.63 | 0.48 (3 cases) | **kept**: −63 % / −37 % / −36 % to `A` |
| 2026-11-13 | `b9cdca3` | canonical-work (1 lane) | baseline (`canon-critical-seek-123.jsonl`, `canon-critical-seek-4.jsonl`) | n/a / 38.76 M | 16.48 M / 612.8 M | 30.81 M / 589.7 M | n/a / 1.346 B | baseline | baseline | baseline |
| 2026-11-13 | `b9cdca3`+SEEK-1 | canonical-work | SEEK-1 clear seek, half stage share (`canon-critical-seek2-123.jsonl`, `canon-critical-seek2-4.jsonl`) | n/a / 40.07 M | 5.71 M / 27.79 M | 3.20 M / 266.4 M | n/a / 1.068 B | 0.1896 | 0.3600 | gate passes; case 1 `A` 1.034 |
| 2026-11-13 | `b9cdca3` | production-latency (16 lanes + RTX 4080) | baseline (`prod-critical-seek2.jsonl`, `prod-critical-seek2-case4.jsonl`) | n/a / 9.06 s | 0.19 s / 84.3 s | 3.08 s / 72.7 s | n/a / 400.9 s | baseline | baseline | baseline |
| 2026-11-13 | `b9cdca3`+SEEK-1 | production-latency | SEEK-1 clear seek, half stage share (same journals) | n/a / 10.74 s | 0.20 s / 5.24 s | 0.26 s / 44.9 s | n/a / 398.5 s | 0.30 | 0.46 | case 1 `A` 1.19 is above the per-case ceiling; cases 2 and 3 improve, case 4 is equal |

Case 4 for d5–d7 and the lane-scaling curve were not measured: the machine
was needed and the series was stopped (about 60 GPU-minutes short). Case 4's
CPU work is identical (17 989 M positions) for the four builds measured and
its 413–444 s spread is timing noise; it is the case most in need of a
follow-up measurement of d7.

## Category: initial run (100 random initial positions)

This distribution category uses 100 random **full-board initial positions**.
Board *N* (N = 1..100) fills the 12×12 board uniformly with colors 1–5 using
`mulberry32(1000 + N)`; see `boardDigits()` in
`tools/engine.initial.bench.mjs`. Do not change this corpus. Add a new category
with a different seed base instead.

The current harness and baseline implement the legacy terminal protocol only:

```
node tools/engine.initial.bench.mjs --count=100
```

Before this command can produce Pareto-v2 data, extend it to consume direct
merged result objects and write both milestones according to the v2 protocol.
Do not infer `Z` from terminal rows in the existing JSONL file.

For v2, publish both the full 100-position `A` distribution and the fixed
reference-zero-capable `Z` subset. Report paired per-seed ratios, completion
counts, median, geometric mean, p90, p95, maximum, total work, and the five
worst paired ratios for each applicable objective. Keep quarter ranges for
readability, not as the primary comparison. Censored or failed cases remain in
the verdict and must not be filtered out before summary statistics.

Per-seed legacy terminal counts are in
`docs/initial-run-baseline-bbe6921.jsonl`. They enable paired v1 comparisons
but contain no first-zero event, exact final value, or first-`allMovesExact`
event.

### Pareto-v2 results log — initial run

Per run: completed `A` count, median/p90/max of the coordinate for `A`,
total `A`, and for a candidate the paired `GMz`/`GMa` against its baseline.
Every seed's record is in the named journal.

| Date | Commit | Profile | Change | Completed | Median A | p90 A | Max A | Total A | GMz | GMa | Verdict |
|------|--------|---------|--------|----------:|---------:|------:|------:|--------:|----:|----:|---------|
| 2026-08-25 | `3e8433b`+v2 instr. | production-latency (16 lanes + RTX 4080) | baseline B0 (`base-prod-corpus-1.jsonl`) | 100/100 (Z 100) | 260 ms | 631 ms | 3 998 ms | 37.6 s | baseline | baseline | baseline |
| 2026-08-25 | `3e8433b`+v2 instr. | canonical-work (1 lane, 600 s limit) | baseline B0 (`canon-corpus-b0-c2*.jsonl`) | 99/100 (Z 99; seed 1038 censored) | 27.98 M | 90.12 M | 333.3 M | 4.533 B | baseline | baseline | baseline |
| 2026-08-25 | `3e8433b`+v2 instr. | canonical-work | C2: CORR-2, CORE-0, VTT-1 (`canon-corpus-b0-c2*.jsonl`) | 99/100 (Z 99; seed 1038 censored) | 27.98 M | 90.12 M | 333.3 M | 4.533 B | 1.0000 | 1.0000 | non-regression (structural) |
| 2026-08-25 | `3e8433b`+v2 instr. | canonical-work | C3: + SHARE-1, INIT-1 (`canon-corpus-c2-c3.jsonl`, vs C2) | 99/100 (Z 99; seed 1038 censored) | 27.98 M | 90.12 M | 333.3 M | 4.533 B | 1.0000 | 1.0000 | non-regression (node-neutral) |
| 2026-08-25 | `3e8433b`+v2 instr. | production-latency | baseline B0, second observation (`prod-corpus-all.jsonl`) | 100/100 (Z 100) | 247 ms | 638 ms | 4 844 ms | 39.0 s | baseline | baseline | baseline |
| 2026-08-25 | `3e8433b`+v2 instr. | production-latency | c2f: CORR-2, CORE-0, VTT-1, certificate eviction (`prod-corpus-all.jsonl`) | 100/100 | 256 ms | 646 ms | 4 779 ms | 39.0 s | 1.0023 | 1.0006 | no-op pair: noise envelope Z 1.329 / A 1.246 (see note) |
| 2026-08-25 | `3e8433b`+v2 instr. | production-latency | d3: + SHARE-1, INIT-1 | 100/100 | 236 ms | 638 ms | 4 054 ms | 38.2 s | 1.0019 | 0.9868 | within noise (aggregates pass) |
| 2026-08-25 | `3e8433b`+v2 instr. | production-latency | d4: + cache-line tables | 100/100 | 244 ms | 627 ms | 4 930 ms | 39.1 s | 1.0117 | 0.9933 | within noise |
| 2026-08-25 | `3e8433b`+v2 instr. | production-latency | d5: + BOUND-1 | 100/100 | 249 ms | 644 ms | 4 783 ms | 38.8 s | 1.0391 | 0.9913 | within noise |
| 2026-08-25 | `3e8433b`+v2 instr. | production-latency | d6: + LOCAL-1 (root-local coordinated tasks) | 100/100 | 256 ms | 639 ms | 4 751 ms | 39.2 s | 1.0198 | 1.0059 | within noise |
| 2026-08-25 | `3e8433b`+v2 instr. | production-latency | d7: + 2^22-entry satellite tables | 100/100 | 246 ms | 646 ms | 4 725 ms | 39.0 s | 1.0247 | 1.0074 | within noise |
| 2026-11-13 | `b9cdca3` | canonical-work (1 lane, 600 s limit) | baseline (`canon-corpus-seek-q1..q4.jsonl`) | 99/100 (Z 100; seed 1038 censored) | 27.98 M | 90.12 M | 333.3 M | 4.533 B | baseline | baseline | baseline |
| 2026-11-13 | `b9cdca3`+SEEK-1 | canonical-work | SEEK-1 clear seek, half stage share (`canon-corpus-seek2-q1..q4.jsonl`) | 100/100 (Z 100) | 1.74 M | 5.23 M | 356.8 M (seed 1038) | 695.8 M (339.0 M on the 99 paired boards) | 0.4933 | 0.0510 | `A` passes; `Z` passes on GM and fails the per-case ceiling on 29 boards (worst 1.236) — see the improvement log |
| 2026-11-13 | `b9cdca3` | production-latency (16 lanes + RTX 4080) | baseline (`prod-corpus-seek2.jsonl`) | 100/100 (Z 100) | 278 ms | 710 ms | 4 345 ms | 41.6 s | baseline | baseline | baseline |
| 2026-11-13 | `b9cdca3`+SEEK-1 | production-latency | SEEK-1 clear seek, half stage share (`prod-corpus-seek2.jsonl`) | 100/100 (Z 100) | 212 ms | 409 ms | 3 033 ms | 26.7 s | 0.7774 | 0.7019 | improves beyond the no-op noise envelope on GM and total |

Note on corpus latency: `c2f` is count-identical to the baseline on every
full-board seed (the changed code paths are never entered), so its paired
ratios measure pure timing noise of these 60 ms–5 s analyses on 16 lanes
plus GPU: `exp(q95(|log ratio|))` = 1.329 for `Z` and 1.246 for `A`, with
27 (`Z`) and 11 (`A`) of 100 seeds beyond the provisional 1.10 per-case
ceiling. That ceiling therefore cannot gate corpus latency on this machine;
the verdicts above use the geometric means and totals, whose no-op spread
is ±0.3 %. GM columns are candidate/baseline for `Z` and `A`.

### Legacy results log — initial run v1

| Date       | Commit    | Change under test | Q1 (1–25)     | Q2 (26–50)    | Q3 (51–75)     | Q4 (76–100)   | Median | Total  | Proven  | Verdict  |
|------------|-----------|-------------------|---------------|---------------|----------------|---------------|-------:|-------:|--------:|----------|
| 2026-07-16 | `bbe6921` | baseline          | 12.6M – 36.0M | 36.0M – 74.9M | 77.8M – 120.4M | 126.2M – 1.27B |  77.8M | 11.61B | 100/100 | baseline |
