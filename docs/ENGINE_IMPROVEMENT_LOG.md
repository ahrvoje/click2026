# Engine Improvement Log

Record of every improvement tried against the analysis engine, with its
measured effect under the `proof-pareto-v2` protocol of
[BENCHMARKS.md](BENCHMARKS.md). Read this before proposing an engine change:
a proposal listed here as rejected was measured, not guessed.

Entries are append-only. Each entry names the work package of
[ENGINE_IMPLEMENTATION_RECOMMENDATIONS.md](ENGINE_IMPLEMENTATION_RECOMMENDATIONS.md)
it implements (or `extra` for an experiment outside that list), the
comparison journals in `docs/pareto/runs/`, and the verdict.

Verdicts: **kept** (in production), **kept (structural)** (correctness or
instrumentation, no performance claim), **rejected** (measured regression or
no measurable gain for its complexity), **not implemented** (analysis showed
it cannot pay off; reasons given).

## Measurement setup (2026-08-25)

* Machine: i9-13900K (32 logical processors), RTX 4080 (WebGPU adapter
  `nvidia lovelace RTX4080`, driver 32.0.16.1088), Chrome 151.0.7922.170,
  Windows 11 10.0.26200. Pool default on this machine: 16 lanes.
* Baseline `B0` = commit `3e8433b` plus the v2 instrumentation that must be
  identical in every compared build: the worker proof-edge channel, the pool
  observer, merged exactness from equality, the central exact setter
  (`CORR-3`) and the terminal-board proof (`CORR-1`). Legacy v1 counts are
  not comparable to any v2 number.
* Canonical work profile: one lane, GPU off, coordinate `cpuPositions`.
  Production latency profile: 16 lanes + GPU, coordinate `elapsedMs`.
* Corpus reference: all 100 initial positions are zero-capable (value 0), so
  both `Z` and `A` apply to every seed. Critical cases: case 1 (move 16 DA,
  73 cells) has value 1 and no zero; cases 2 and 3 have value 0; case 4
  (move 21 HB, 69 cells) has value 1.
* Baseline production milestones (`base-prod-critical-1.jsonl`): case 1
  `Z n/a, A 24.9 s`; case 2 `Z 0.16 s, A 180.6 s`; case 3 `Z 10.1 s,
  A 182.7 s`; case 4 `Z n/a, A 500 s`. Baseline canonical work
  (`canon-critical-b0-c2.jsonl`): case 1 `A 38.8 M`; case 2 `Z 16.5 M,
  A 614.5 M`; case 3 `Z 30.8 M, A 589.7 M`; case 4 `A 1.35 B`.

* Latency noise on the corpus: the no-op pair `c2f` vs baseline (identical
  work on every full-board seed) shows `exp(q95(|log ratio|))` of 1.329 (`Z`)
  and 1.246 (`A`) — 27 and 11 of 100 seeds beyond the provisional 1.10
  per-case ceiling. Corpus latency verdicts therefore rest on geometric means
  and totals (no-op spread ±0.3 %); the per-case ceiling is applied to work
  counts and to the critical cases only.

## Entries

### BENCH-1, BENCH-2, OBS-1 — direct dual-milestone harness and proof edges

Verdict: **kept (structural)**. `tools/engine.pareto.bench.mjs`,
`tools/engine.pareto.latch.mjs`, `tools/engine.pareto.compare.mjs`,
`docs/pareto/cases.json`. Worker `post()` bypasses its 150 ms limiter when
the WASM result revision advanced (`getResultVersion()`); the pool merges an
edge immediately, calls `onMergedResult`, and emits to the UI at once only for
a new milestone, a stop or the terminal snapshot. `tools/engine.hard.mjs` now
gates B&B on child remaining cells (`initial.remaining - original.size`);
its earlier rows are therefore a different diagnostic workload. Its new
`boundary-70` fixture (corpus seed 1030 at 70 cells) has the 8-cell root DF
taking the B&B probe (62-cell child) while the 2-cell root LB (68-cell
child) goes straight to the value memo; both prove in milliseconds.
Measured cost: about 100 merges per corpus case, 1 300–3 400 per critical
case at 16 lanes; no main-thread stall observed.

### CORR-1, CORR-2, CORR-3, CORE-0 — correctness contracts

Verdict: **kept (structural)**. Empty root set → immediate terminal proof;
one exact setter with `exact ⇒ lower == score`; exact operations carry
scope/root/token, merges verify and consume them, witness seeks need a
matching completed value proof; B&B checks its budget before copying or
counting a child. Non-regression: canonical corpus counts identical on every
paired seed, critical cases within 0.3 % (`canon-*-b0-c2.jsonl`, measured
together with VTT-1 because the packages touch disjoint code paths and the
correctness checks cannot change a valid search).

### VTT-1 — threshold certificates as value-search lower bounds

Verdict: **kept (structural), no performance claim**. One bucket probe now
serves threshold, value and witness-seek paths (no duplicated stamp
arithmetic). Canonical work: corpus counts identical on all 99 paired seeds
(seed 1038 is censored at 600 s for every single-lane build); critical
`GMa 0.9989` (case 1 38.82 M → 38.75 M, case 2 614.5 M → 612.8 M, cases 3
and 4 unchanged).
Reason it cannot pay much: a root's own threshold miss raises that root's
bound to the same value as its certificates, so certificates help a later
value solve only through transpositions from other roots, prefix tasks or
earlier positions; those are rare within one lane's table.

### CORE-1 — incremental exact-child expansion

Verdict: **not implemented (deferred)**. A CPU profile of the value solver
on `played-18-24` (`tools/engine.hard.mjs`, named build) splits the exact
path as `vsPush` 57 % (inlined 144-cell statistics scan plus the value-table
probe), `enumerateGroups` 19 %, `vsStep` 17 % (inlined move application),
`vttStore` 8 %. The table probe and store were the memory-bound part: with
split arrays a probe touched two to four cache lines. The cache-line bucket
layout (entry below) removes that cost without touching search semantics.
What remains of CORE-1's target is the statistics scan (roughly a fifth of
`vsPush`) and the flood fill inside move application; the child's own group
enumeration is needed for every pushed frame regardless. The expected gain is
therefore at most about 10–15 % of exact-search time for a delicate change
across three solvers with a differential test obligation; it is left for a
later isolated comparison.

### SHARE-1, INIT-1 — merged lower bounds in peer seeds; child-key reuse

Verdict: see the production numbers below. `merge` seeds carry
`{cell, line, score, lower, exact}`; lanes apply the lower through
`seedRootLowerByCell` after replaying the line; the pool's shared-table
signature includes the lower so every raise is broadcast. `seedFromMemory`
reuses the child keys the analysis already materialized and both caches use
one 144-character binary key. Canonical corpus (`canon-corpus-c2-c3.jsonl`,
full boards, one lane): every paired count identical (99 paired, seed 1038
censored at 600 s for both builds), as required of a node-neutral package.

### Cache-line value/seen tables (extra, node-neutral)

Verdict: see the latency measurements below. Both tables use 16-byte
entries in 64-byte-aligned four-way buckets (`VTT_RAW`, `TT_RAW`) instead of
five and two split arrays, so a probe or store is one cache miss. Canonical
work is byte-identical (`canon-neutral-c3-c4.jsonl`: every paired count equal).
Measured WASM memory after instantiation: primary 157 MiB (was 178 MiB with
the split arrays, whose growth pattern over-allocated), satellite 74 MiB
(unchanged; the pool's 46 MiB estimate was already stale).

Single-lane wall time to `A` at identical counts, measured while four other
single-lane harness browsers shared the machine (so absolute values are
pessimistic; the ratio is the signal):

| case | split arrays (C2 / c2f) | cache-line buckets (d4) |
|---|---:|---:|
| case 1, 38.8 M positions | 14.6 s / 16.2 s | 9.5 s |
| case 2, 612.8 M | 277 s / 257 s | 150 s |
| case 3, 589.7 M | 235 s / 229 s | 136 s |
| case 4, 1.346 B | 319 s / — | 284 s |

The critical cases are 96–99 % exact-search positions single-lane, which is
where table probes dominate. Corpus latency (beam/playout dominated) is
unchanged within noise (`prod-corpus-all.jsonl`, GMa 0.9933 vs d3).
Production critical (`prod-critical-1.jsonl`, d4 vs d3): case 2 136 s → 116 s,
case 3 115 s → 106 s, case 1 and 4 within noise. Verdict: **kept**.

### BOUND-1 — lazy `potentialRemovalLower` at proof entry

Verdict: **rejected (no measurable effect), removed**. Implemented as
`ensureRootRelaxLower(k)`: the delete relaxation of the root child, computed
once per root and analysis on first entry into a threshold, B&B or value
solve (ladder, position-proof portfolio, coordinated task sync), merged with
`max`, refusing a bound above the replayable score, reporting `exact` when it
closed the row; a fixture (the relaxed-trap column plus a removable pair)
proved its root at entry. Canonical work (`canon-critical-d4-d5.jsonl`): all
four critical cases and the corpus count-identical with and without it — on
this suite the root child's relaxed bound never exceeds the permanent-cell
bound already computed at setup. Production latency (`prod-critical-1.jsonl`,
d5 vs d4): 24.8 s vs 24.8 s, 117 s vs 116 s, 106 s vs 106 s. The interior
cut (relaxation inside the exact DFS at ≤ 47 cells, recorded in an earlier
uncommitted lineage) is a different proposal and was not measured here.

### INIT-2 — partitioned deterministic greedy initialization

Verdict: **not implemented**. `setBoard` (root enumeration, static bounds,
greedy rollouts) costs 0.47 ms on a full 144-cell board and 0.05 ms on the
critical cases (measured in Node on the primary binary). Duplicating it on
every lane is cheaper than any baseline barrier round trip (several
milliseconds of messaging plus a startup state machine), so partitioning
cannot improve either profile. Do not revisit unless setup cost changes by
two orders of magnitude.

### PLAN-1 — board-wide proof-root cap

Verdict: **not implemented; documentation corrected**. Each lane probes
`ceil(16 / lanes)` of its own threatening roots, so the board-wide total is
16 for 1, 2, 4, 8 and 16 lanes and at most `lanes − 1` more for other
counts. A pool-side barrier and plan message would add a round trip to every
large-board analysis for a difference of a few 2 M-node probes on unusual
lane counts. `ENGINE.md` now states the per-lane rule.

### PROOF-1 — gap-one coordinated row closure (local form)

Verdict: **rejected**. Implemented in its worker-local form: once the
position value was exact, a row with `score == lower + 1` received one
threshold decision at target `lower` (least-invested-first rotation, same
escalating budgets as the value ladder) before any B&B/value work. Canonical
work on case 2 (move 12 KG, value 0, 15 roots that all clear):

| build | case 2 `A` | wall (1 lane) |
|---|---:|---:|
| C2 (value ladder) | 612.8 M | 277 s |
| C3 = C2 + PROOF-1 (original certificate policy) | censored at 900 s (≥ 2.5 B) | — |
| C3' = C2 + PROOF-1 + certificate eviction fix | 1.52 B | 656 s |

Diagnosis (`tools/diag-rows.tmp.mjs`): twelve rows closed through the value
ladder within 33 s; the remaining `[0,1]` row then held the lane in a
threshold search at target 0 whose only memory of failed subtrees is a
certificate store — first blocked entirely by value-filled buckets, and even
after the fix far weaker than the value memo's exact entries with policy
moves. A value solve stops at the first child reaching the bound just as the
threshold does, so the Boolean question saves nothing on zero-capable rows,
and rotation between the threshold and value solvers discards each other's
retained DFS frontier. Case 1 was unchanged (38.9 M vs 38.8 M). The
coordinated (pool-side) variant was not built: it would inherit the same
solver. Do not retry a threshold-only closure for gap-one rows unless the
threshold solver gains an exact memo of its own.

### Certificate stores into value-filled buckets (extra fix found under PROOF-1)

Verdict: see the measured entry below. Diagnosing PROOF-1 on case 2 showed
the threshold solver re-expanding failed subtrees without bound once the
value solves of the other rows had filled every bucket of the root child's
region with live exact values: `thresholdStoreCertificate` declined every
such store. A certificate that roots a larger sub-DAG than the shallowest
live exact value in its bucket now evicts that value (the depth preference
`vttStore` already applies among values). Builds `c2f` and later carry it.

### LOCAL-1 — coordinated threshold tasks owned by the root's lane (extra)

Verdict: see the production table in the multi-lane entry below. The pool
assigns every fixed-prefix task to `rootOwner(k, lanes)` of its
representative root (`task.lane`) instead of `taskIndex % lanes`, rejects
outcomes from other lanes, and workers take only their own tasks. One lane's
value table therefore holds one root's whole subtree and its transpositions.
Canonical work is unaffected (a single lane owns everything).

### Larger satellite value tables (extra, with LOCAL-1)

Verdict: see the production table below. Satellites (`ENGINE_LITE`) use
2^22 value-table entries (93 MiB per lane measured, was 74 MiB) so that a
root-local subtree proof no longer thrashes a 1 M-entry table. Primary binary
unchanged.

### Multi-lane proof scaling — measured, not fixed (extra finding)

The v2 baseline shows the 16-lane production pool is no faster than one
lane on every critical case: case 1 needs 880 M CPU positions in 25 s versus
38.8 M positions in about 15 s single-lane; case 3 reaches `A` in 183 s
with 16 lanes and in 178 s of single-lane wall time; case 4 in 500 s versus
488 s. Below the exact gate the work is proof work, and coordinated
fixed-prefix tasks of one root run on many lanes with separate compact value
tables, so deep transpositions are re-searched per lane. This is the largest
latency lever found; it is outside the recommended package list. The two
extra packages above address it. Production latency to `A`
(`prod-critical-1.jsonl`, one repetition each, 16 lanes + RTX 4080):

| build | case 1 | case 2 | case 3 | case 4 |
|---|---:|---:|---:|---:|
| baseline | 25.9 s (879 M CPU) | 134 s (2.04 G) | 116 s, `Z` 8.1 s | 413 s (18.0 G) |
| d4 = structural + cache-line tables | 24.8 s | 116 s | 106 s, `Z` 7.7 s | 437 s |
| d6 = d4 + LOCAL-1 | 14.3 s (156 M) | 117 s | 102 s, `Z` 3.1 s | not measured |
| d7 = d6 + 2^22 satellite tables | **9.6 s** (118 M) | **84 s** (1.12 G) | **74 s**, `Z` 2.9 s | not measured |

Verdicts: LOCAL-1 **kept**, larger satellite tables **kept** (both
production-only improvements; canonical work unchanged; corpus latency
within noise). The shipped tree (d7 without BOUND-1) reproduces case 1 in
9.5 s (`prod-shipped-smoke.jsonl`). Case 4's measured builds all do exactly 17 989 M CPU
positions — its coordinated plan does not survive (the frontier exceeds its
caps and every lane falls back to its own deterministic ladder), so the
layout brings nothing there and the root-local packages remain untested on
it. The lane-scaling curve (1/2/4/8 lanes) was planned but not run; the
machine was needed. Case 4 with d7 and the scaling curve are the first
follow-up measurements to make.

## Measurement setup (2026-11-13)

* Same machine as above; Chrome 156.0.8078.80, Windows 11 10.0.26300,
  NVIDIA driver 32.0.16.2101.
* Baseline = commit `b9cdca3` (the shipped d7 tree), served from a plain copy
  with a `HEAD-COMMIT` file. Its canonical counts reproduce the 2026-08-25
  records exactly (38.76 M / 612.8 M / 589.7 M / 1.346 B; corpus total
  4.533 B, seed 1038 censored at 600 s).
* Candidate = working tree on `b9cdca3`, asset version `20261113-engine1`.
* Canonical journals: baseline and the equal-share candidate in
  `canon-critical-seek-{123,4}.jsonl` and `canon-corpus-seek-q{1..4}.jsonl`
  (build `candidate`); the final build in `canon-critical-seek2-{123,4}.jsonl`
  and `canon-corpus-seek2-q{1..4}.jsonl` (build `final`). The corpus ran in
  four concurrent shards; canonical counts do not depend on machine load.
* Experiments marked "driver" used a Node single-lane driver that imports
  `worker.js` directly and latches the same milestones from the worker's
  result messages. Its counts equal the harness counts (seed 1038: `Z`
  3 766 347 in both). It is not part of the repository.

### SEEK-1 — clear seek: witness-first target search, line transplant, position search (extra)

Verdict: **critical cases pass the gate on both objectives; corpus `A`
passes; corpus `Z` passes the geometric-mean ceiling (0.49) and fails the
per-case ceiling on 29 of 99 boards (worst 1.24)**. The change is in the
tree; whether the corpus `Z` trade-off is acceptable as the default is the
owner's decision (see "Stage share" below for the knob).

What it is: a depth-first target search in WASM (`csBegin`/`csStep`, eight
frontiers that share failed-state certificates through the value table) and
its worker scheduler (`createClearSeek`): a position search for the first
zero, line transplants to the other rows once the position value is known,
and one search below all open rows. `ENGINE.md` Sections 4 and 6 describe
it. Every line is complete and replayable; a lower bound rises only after an
exhausted search.

Canonical work, final build against baseline (`Z / A`, CPU positions):

| case | baseline | final | ratio `Z` | ratio `A` |
|---|---:|---:|---:|---:|
| 1 (move 16 DA, value 1) | n/a / 38.76 M | n/a / 40.07 M | — | 1.034 |
| 2 (move 12 KG, value 0) | 16.48 M / 612.8 M | 5.71 M / 27.79 M | 0.346 | 0.045 |
| 3 (move 22 EA, value 0) | 30.81 M / 589.7 M | 3.20 M / 266.4 M | 0.104 | 0.452 |
| 4 (move 21 HB, value 1) | n/a / 1.346 B | n/a / 1.068 B | — | 0.793 |
| critical GM | | | 0.190 | 0.360 |

| corpus (100 boards) | baseline | final |
|---|---:|---:|
| completed `A` | 99 (seed 1038 censored at 600 s) | 100 |
| `A` median / p90 / max | 27.98 M / 90.12 M / 333.3 M | 1.74 M / 5.23 M / 356.8 M (seed 1038) |
| `A` total, 99 paired boards | 4.533 B | 339.0 M |
| `Z` median / p90 / max | 168 k / 1.32 M / 3.32 M | 84 k / 449 k / 3.92 M |
| `Z` total, 99 paired boards | 43.39 M | 19.61 M |
| paired GM `Z` / `A` | | 0.4933 / 0.0510 |
| boards above 1.10: `Z` / `A` | | 29 (worst 1.236) / 0 (worst 1.010) |

#### Stage share (the corpus `Z` trade-off)

The position search shares each heuristic stage with the beams. A board that
the beams solve first then pays for the search too; a board that the search
solves first saves the wider beams. Driver, corpus `Z` against baseline:

| share of the stage's expansions (minimum burst) | GM `Z` | worst board | boards above 1.10 | `Z` total |
|---|---:|---:|---:|---:|
| 0.25 (4 k) | 0.548 | 1.16 | 4 | 25.55 M |
| **0.5 (8 k), shipped** | 0.498 | 1.31 | 30 | 22.66 M |
| 1 (16 k) | 0.495 | 1.62 | 27 | 23.40 M |
| 2 (16 k) | 0.489 | 1.52 | 22 | 20.43 M |

(The driver pairs seed 1038, the worst board; the harness does not, because
the baseline's `A` is censored there.) The minimum burst alone does not
change the picture (share 1 with minimum 0 / 2 k / 4 k / 8 k: GM 0.516 /
0.523 / 0.505 / 0.490, 18 to 28 boards above 1.10). Over four search seeds
the half share and the equal share are equal within seed noise on the
average (`Z` GM 0.481–0.498 against 0.484–0.495; `A` total on 99 boards
280–339 M against 300–331 M), and the half share halves the worst case. No
share that keeps a material average gain meets the 1.10 per-case ceiling: a
race of two methods costs more than the better one on some boards. A share
of 0.25 is the closest (4 boards, worst 1.16) at a smaller average gain
(median ratio 1.00 against 0.78). `SEEK_STAGE_SHARE` and `SEEK_MIN_BURST`
in `worker.js` are the two constants.

#### Row search variants (driver, corpus `A`, canonical critical)

* One search below all open rows, patience 4 M expansions without a new line
  for rows above the exact gate: **kept**. Patience 0 / 1 M / 4 M on 39
  boards: 241.7 M / 205.0 M / 153.3 M; 4 M against 16 M on 99 boards:
  299.9 M against 296.1 M.
* Per-row portfolios in budget tiers, least-invested row first: **rejected**
  (404.5 M against 299.9 M on 99 boards; case 2 `A` 165 M against 27.8 M;
  case 3 `A` was lower, 227 M against 266 M).
* The same patience for rows inside the exact gate (return to the value
  ladder after 4 M stalled expansions): **rejected**. Case 2 `A` 27.5 M →
  36.6 M, case 3 304 M → 428 M, case 1 unchanged.

#### Multi-lane rule: no coordinated threshold task on lane zero

Lane zero runs the position search. With coordinated tasks on lane zero as
well, both ran at half rate and lane zero's tasks became the critical path
of the frontier. 16 lanes + GPU, case 1 (value 1, no zero), three paired
repetitions each on a machine that also ran another 16-core job: baseline
12.0 s; tasks on lane zero 17.0–17.5 s; no tasks on lane zero
(`thresholdTaskOwner`) 14.4–14.8 s. **Kept.** The rest of the difference is
the row cost below.

#### Proof-frontier bias and portfolio shape (driver, position proof, five seeds)

Total expansions before the proof frontier's share grows: 1 M / 2 M / 4 M /
never gave a case 2 first-zero median of 45.5 M / 17.9 M / 8.4 M / 6.5 M.
32 M **kept**: late enough for the zero hunt, and an exhaustive answer still
gets most of the effort (case 4: 1.068 B against 1.346 B). Seven persistent frontiers
(no restarts): case 2 mean 29 M against 7.6 M, **rejected**. No guided
frontiers: case 3 mean 9.5 M against 3.3 M, **rejected**.

#### Wall time (idle machine, one repetition, RTX 4080)

16 lanes + GPU at 100 % (`prod-critical-seek2.jsonl`,
`prod-critical-seek2-case4.jsonl`, `prod-corpus-seek2.jsonl`), `Z / A`:

| case | baseline | final | ratio `A` |
|---|---:|---:|---:|
| 1 | n/a / 9.06 s | n/a / 10.74 s | 1.19 |
| 2 | 0.19 s / 84.3 s | 0.20 s / 5.24 s | 0.062 |
| 3 | 3.08 s / 72.7 s | 0.26 s / 44.9 s | 0.618 |
| 4 | n/a / 400.9 s | n/a / 398.5 s | 0.99 |

Critical GM: `Z` 0.30 (two cases), `A` 0.46 (four cases). Corpus: `A`
median 278 → 212 ms, p90 710 → 409 ms, max 4.35 → 3.03 s, total 41.6 →
26.7 s (GM 0.70); `Z` median 14 → 12 ms, p90 66 → 22 ms, total 2.22 →
1.45 s (GM 0.78). Case 1 is outside the 1.10 per-case ceiling: no zero
exists there, lane zero's search and the 15-lane coordinated frontier finish
together, and the row cost under "Known costs" follows.

2 lanes + GPU at 100 %, the nearest harness setting to the low-power desktop
default (`prod-2lane-critical-seek.jsonl` for the baseline, measured while
one canonical shard used one more core; `prod-2lane-critical-seek2.jsonl`
for the final build):

| case | baseline | final |
|---|---:|---:|
| 1 | n/a / 9.68 s | n/a / 8.97 s |
| 2 | 6.81 s / 173.1 s | 0.38 s / 3.37 s |
| 3 | 8.94 s / 113.5 s | 0.79 s / 44.7 s |

#### Known costs

* Case 1 `A` is 3.4 % above baseline: the row worth 8 beside an optimum of 1
  gets one exhaustive search at its lower bound before the value ladder
  decides it.
* A position whose value is 2 or more pays for the zero hunt and the proof
  together. Driver, 64 mid-game positions (53–94 cells) made from corpus
  boards, cost of the position proof against baseline: value 0 (57
  positions) GM 0.61, total 32.8 M → 8.6 M; value 1 (4) 0.98–1.04; value 2
  to 4 (3) 1.37 / 1.91 / 2.46.
* `tools/engine.pareto.bench.mjs` rewrites the manifest at every start;
  concurrent runs started together can read it half written (one shard
  failed that way and was rerun alone). Not fixed here.

#### Test evidence

`tools/engine.test.mjs`, suite "clear seek decisions agree with exhaustive
small-board values": 51 boards, 349 searches that the root table could not
answer at once, all scopes and move orders, eight interleaved frontiers, on
the four binaries. Mutation check: six deliberate soundness faults
(certificate after a partial root set, a miss that raises unsearched rows,
an over-strict singleton cut, a shifted line copy, an off-by-one table cut,
shared slot arenas) each fail 46 to 261 checks.

### Extra — group masks, duplicate click orders and contact search (2026-12-12)

**Kept.** Compared the shipped files at `1337ee5` with `20261212-engine1`
on the i9-13900K in Chrome 158.0.8127.88. All four canonical comparisons
and both objectives in each parallel sample passed the v2 thresholds.
The benchmark replayed the lines and checked the frozen root values.

* Three 48-bit edge masks per direction find groups. A 12-bit occupancy
  mask selects the SIMD gravity shuffle. DFS updates color counts and
  hashes from the parent. A full-board comparison protects each cached
  greedy suffix. CPU playouts record the line during the original run.
* Ordered DFS skips replies separated from the previous click by a whole
  column when the reverse order is already covered. The value search
  propagates the ancestor cutoff and stores a lower bound when no move
  beats it. [Engine sections 5 and 6](ENGINE.md#5-evaluation-function)
  give the details and proof conditions.
* Short, independently seeded searches favor moves that create contacts
  after gravity. The score is a move-order hint only. Satellites run
  them after narrow beams. All lanes try them on stalled wide boards
  before the expensive second-move portfolio.

#### Work on one CPU lane, GPU off

Each entry counts millions of CPU positions. Z is the first replayed
clear. A is proof of every legal first move. The opening row is a sum.

| Board | Baseline Z | New Z | Baseline A | New A |
|---|---:|---:|---:|---:|
| 100 openings | 22.66 | 18.87 | 695.83 | 214.94 |
| 1, move 16 DA | — | — | 40.07 | 31.15 |
| 2, move 12 KG | 5.71 | 4.90 | 27.79 | 18.64 |
| 3, move 22 EA | 3.20 | 3.20 | 266.40 | 139.71 |
| 4, move 21 HB | — | — | 1,067.55 | 146.97 |

Both builds proved all 104 tables. A used less work on all 104. Z used
less on 100 of the 102 clearable boards and tied on two. The largest
opening gain was seed 1038, from 356,835,745 to 5,065,554 positions.
The paired median A ratio on openings was 0.994. A few expensive boards
account for much of the total reduction. Canonical timings are diagnostic
only because the runs were separate and other tests overlapped some runs.

#### Parallel latency

Cold boards 1001–1020, three interleaved repetitions per build, 100%
resources. Each cell gives the median across 20 per-board median times in
milliseconds. The GPU profile used the RTX 4080.

| Profile | Baseline Z | New Z | Baseline A | New A |
|---|---:|---:|---:|---:|
| 4 CPU workers | 15.3 | 9.8 | 297.9 | 112.8 |
| 16 CPU workers and WebGPU | 17.2 | 15.35 | 181.55 | 82.7 |

A improved on all 20 boards in both profiles. Z improved on 20 with
four workers and 19 with sixteen. Seed 1004 with WebGPU took 13.5 ms
instead of 12.6 ms. These measurements cover the combined solver.
The GPU kernels did not change.

#### Other measurements and rejected variants

* The Node width-512 beam benchmark processed 1.051 and 1.007 million
  positions/s on the baseline and 2.130 and 2.396 million/s on the new
  build, in baseline, new, new, baseline order. Node v24.2.0.
* The hard harness matched all 29 root scores and replayed every line.
  The two largest cases used 47.22 M and 61.23 M proof nodes, down
  from 112.13 M and 166.35 M.
* **Rejected** running contact trials before the quick playouts on
  every lane. The opening median improved, but 21 of 100 openings
  exceeded the first-clear work ceiling and 19 exceeded it for A.
* **Rejected** saving every group's members in every DFS frame to
  avoid a second flood fill. In adjacent hard-harness runs the two
  largest proofs took 7.72 and 10.47 seconds with the extra storage
  versus 7.55 and 10.44 without it.

Recheck the journal comparisons from the repository root. Keep the two
latency profiles separate.

```text
node tools/engine.pareto.compare.mjs docs/pareto/runs/canon-1337ee5.jsonl docs/pareto/runs/canon-contacts.jsonl
node tools/engine.pareto.compare.mjs docs/pareto/runs/prod-4cpu-contacts.jsonl
node tools/engine.pareto.compare.mjs docs/pareto/runs/prod-16gpu-contacts.jsonl
```
