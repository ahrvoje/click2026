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
