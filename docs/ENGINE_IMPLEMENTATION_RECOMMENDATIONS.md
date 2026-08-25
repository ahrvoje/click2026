# Engine Improvement Implementation Specification

Status: proposed implementation plan  
Basis: static architecture and source review  
Target: Click2026 analysis engine, worker pool, and proof benchmark harness

This document converts the recommendations in [ENGINE.md](ENGINE.md) and
[BENCHMARKS.md](BENCHMARKS.md) into developer work packages. It specifies
behavior and invariants. It does not prescribe incidental naming or code
layout where the existing style already provides a clear pattern.

The words **MUST**, **SHOULD**, and **MAY** state required, recommended, and
optional behavior.

## 1. Goals

The implementation has four goals:

1. Measure the first proven zero (`Z`) and the first all-moves proof (`A`)
   without publication delay or UI polling error.
2. Preserve proof soundness and replayable upper bounds.
3. Reduce work or latency to `Z` and `A`, with no accepted regression on
   either objective.
4. Make exact-search scope and cross-lane bound sharing explicit enough that
   later changes cannot silently violate their contracts.

Performance cannot be guaranteed from static analysis. Every optimization in
this document is therefore subject to the two-objective release gate in
[BENCHMARKS.md](BENCHMARKS.md). A Pareto trade-off is useful experimental data,
but it is not a no-regression replacement for the default engine.

## 2. Non-goals

This work does not change:

* the game rules or board representation;
* score meaning;
* the rule that every upper bound has a replayable line;
* the role of WebGPU as a heuristic and witness source only;
* the meaning of CPU and GPU position counters;
* the persistent VTT collision model;
* the default move ordering, except where a work package explicitly replaces
  one exact proof with a logically sufficient smaller proof.

Do not combine unrelated heuristic tuning with these work packages. Each
search change needs an isolated benchmark comparison.

## 3. Required invariants

All work packages MUST preserve these invariants.

### 3.1 Proof invariants

For every legal root move `r`:

```text
0 <= lower[r] <= trueValue[r] <= score[r] <= childRemaining[r]
```

* `score[r]` MUST be backed by a complete line that replays from the original
  board through root `r` and terminates with exactly `score[r]` cells.
* `lower[r]` MUST come only from a sound proof or monotone merge of sound
  proofs.
* `exact[r]` MUST mean `lower[r] === score[r]`.
* A received line MUST be replayed before it can lower `score[r]`.
* A received lower bound MAY be merged with `max`, but MUST never reduce the
  current lower bound.
* GPU output MUST NOT directly set a lower bound or exact flag.

### 3.2 Pool invariants

Use three distinct protocol identities:

```text
workerGeneration  pool worker cohort; changes on spawn or lane restart
analysisId        one analyze request/board; current message.id
planEpoch         one threshold/probe plan within an analysis
baselineEpoch     one partitioned-startup barrier within an analysis
```

* Root identity is the canonical root cell, not array position in a partial
  result.
* Every new worker/pool message carries `workerGeneration` and `analysisId`.
  A threshold/probe plan also carries `planEpoch`; a baseline-barrier message
  carries `baselineEpoch`. Reject a stale identity or epoch before reading its
  payload.
* The merged score is the minimum accepted upper bound.
* The merged lower bound is the maximum accepted lower bound.
* Messages from another worker cohort or analysis MUST be rejected.
* A lane restart MUST not cause discarded work to appear in a canonical
  benchmark snapshot.
* A milestone snapshot MUST contain cumulative counters from one analysis
  start.

### 3.3 Search invariants

* Any optimization described as node-neutral MUST preserve child enumeration
  order, VTT key construction, pruning conditions, and counter increments.
* Any new bound may remove search work only after the bound is known to be
  sound for the current board and root.
* Counter meaning MUST not change silently. A changed counter definition
  requires a new `counterSchema` and baseline.

## 4. Delivery order

Implement in this order:

1. `BENCH-1` and `BENCH-2`: direct milestone benchmark harness.
2. `CORR-1`, `CORR-2`, and `CORR-3`: terminal handling and exact contracts.
3. `OBS-1`: urgent proof milestone publication.
4. `CORE-0`, `SHARE-1`, `VTT-1`, and `INIT-1`: bounded, monotone, or
   node-neutral changes.
5. `PROOF-1`: gap-one coordinated row closure.
6. `CORE-1`: incremental exact-child expansion.
7. `INIT-2` and `BOUND-1`: partitioned setup and lazy relaxation bound.
8. `PLAN-1`: central proof-root planning.

Do not implement more than one performance work package in the same benchmark
comparison. This is required for attribution and safe rollback.

## 5. Benchmark and observability work

### BENCH-1: Direct dual-milestone harness

Priority: prerequisite  
Primary areas:
[pool.js](../src/scripts/engine/pool.js),
[engine.initial.bench.mjs](../tools/engine.initial.bench.mjs), and a new
append-only case manifest

#### Required result interface

The pool MUST expose merged results to benchmark code before UI formatting
and before the pool publication limiter. Use a callback, subscription, or
async iterator with equivalent semantics.
The interface MUST deliver an immutable snapshot or a snapshot that the
consumer copies synchronously.

The worker side MUST also expose proof-changing snapshots before its ordinary
post limiter. Bypass that limiter whenever the worker produces or validates a
strict score decrease or lower-bound increase that the pool has not observed,
including coordinated aliases. Do not re-emit a pure peer-seeded echo. The
pool merges the
snapshot, recomputes merged exactness as `mergedLower === mergedScore`,
evaluates `Z` and `A`, and calls the benchmark observer before applying its UI
limiter. This captures cross-lane convergence where one lane supplies the
minimum upper and another supplies the maximum lower. The edge channel is part
of the v2 measurement contract, not an optimization credited to a later
candidate.

An explicit exact flag that conflicts with the merged numeric interval is a
protocol error. Equality may establish merged exactness because the score has
a replayed constructive line and the lower is a sound proof.

Each result supplied to the harness MUST contain:

```ts
type BenchmarkMergedResult = {
  workerGeneration: number;
  analysisId: number;
  sequence: number;          // strictly increasing within the analysis
  elapsedMs: number;         // harness/pool monotonic clock
  state: string;
  moves: Array<{
    cell: number;
    score: number;
    lower: number;
    exact: boolean;
    line: number[];
  }>;
  stats: {
    cpuPositions: number;
    gpuPositions: number;
    totalPositions: number;
    allMovesExact: boolean;
  };
};
```

Equivalent existing field names MAY be retained. The semantic fields MUST be
available without parsing DOM text.

The pool assigns `sequence` in merge order within `analysisId`. Urgent and
ordinary snapshots share one sequence. The observer and persisted milestone
records include worker generation, analysis identity, and sequence so
duplicates and stale results can be detected.

#### Analysis start

The clock and all milestone counters MUST start immediately before the
benchmark sends the analysis request, after all requested workers report
ready. Use one harness/pool monotonic clock, such as `performance.now()`.
Worker-local elapsed values are diagnostics and MUST NOT be the canonical
latency coordinate. One case is one uninterrupted analysis with
`stopOnZero: false`.

The harness MUST independently enumerate the legal root set from the
canonical board. It MUST reject any milestone snapshot whose root set is
missing, duplicated, or different.

#### `Z` predicate

Latch `Z` on the first merged snapshot for which at least one move satisfies:

```text
move.score === 0
move.exact === true
move.line[0] === move.cell
replay(board, move.line) is legal
replay result has zero remaining cells
```

The canonical engine line includes the root move. Apply it once. If an
internal interface supplies a post-root suffix, normalize it to the complete
line before exposing the benchmark snapshot.

Record the root cell, elapsed time, and all cumulative counters from that
snapshot. Do not use `state === "optimal"`; a positive value can be optimal.

#### `A` predicate

Latch `A` on the first merged snapshot for which:

```text
stats.allMovesExact === true
every independently enumerated root occurs exactly once
every move has lower === score and exact === true
every complete line replays legally to its reported score
```

Stop the case after latching `A`. Do not wait for `state === "proven"`, lane
drain, or a later UI update.

For a zero-capable case, the harness MUST reject a record if any available
counter at `Z` is greater than the corresponding counter at `A`.

#### Case identity

Create an append-only manifest. Every case entry MUST contain:

* stable case ID;
* canonical 144 board bytes;
* SHA-256 of those bytes;
* legal root cells and count;
* reference exact value for every root;
* reference position value;
* zero eligibility;
* human reproduction URL or move history as optional provenance.

Navigation to a target position MUST NOT warm the measured worker pool.

Create reference exact values from a named reference commit that reaches `A`.
Replay every line through the independent JavaScript board rules, and reproduce
the same root table with both scalar and SIMD exact binaries before freezing
the manifest. Record the producing commit and artifact hashes. Later changes
append a new manifest version; they never edit an accepted case in place.

#### Output

Use an append-only journal so abrupt termination does not erase the active
case:

1. append and flush `recordType: "case-start"` before analysis;
2. append and flush `recordType: "case-result"` after `A`, failure, or timeout;
3. on recovery, convert an unmatched start to an interrupted/censored result
   or rerun it under a new run ID without deleting the interrupted record.

Use the `proof-pareto-v2` result schema in
[BENCHMARKS.md](BENCHMARKS.md). Failures and censored milestones MUST remain in
the file and in summaries.

In addition to that minimum schema, store:

```text
runId, pairId, repetition, orderIndex, startedAt
manifestSchema, manifestSha256
workerGeneration, analysisId
Z.sequence, A.sequence
runOutcome, failureKind, stopReason
timeLimitMs and work limits
actual loaded WASM variant and SHA-256
JS asset version or bundle SHA-256; working-tree dirty flag
GPU driver, adapter/profile, and relevant browser flags
```

Store the complete `Z` line and final per-root
`{cell, lower, score, exact, line}` table directly, or store an immutable
artifact reference and hash. A Boolean `replayValid` field alone is not
auditable evidence.

`Z` is `not-applicable` only when the frozen reference exact values prove that
no zero-valued root exists. A timeout on a zero-eligible case is `censored`
and is a regression.

For a terminal board with no legal roots, `A` is immediate and vacuously
exact. `Z` is `not-applicable`: there is no legal root line that clears the
board. A suite MAY exclude terminal positions, but it MUST state that rule in
the manifest.

#### Profiles

Support two separate profiles:

* `canonical-work`: one CPU lane, GPU disabled, CPU resource 100%, cold pool;
* `production-latency`: pinned machine, browser, driver, lanes, CPU/GPU
  selection, and 100% resource settings.

Do not put the two profiles on one Pareto frontier.

For these profiles, `cold` means a new engine pool with empty result caches and
fresh WASM analysis/VTT state. Browser HTTP cache and WASM compilation are
outside the measured interval because timing starts after workers are ready.
If startup performance is measured later, define a separate suite and timing
origin.

#### Acceptance tests for BENCH-1

The developer MUST add tests or fixtures that demonstrate:

1. `Z` latches once and the analysis continues.
2. `A` latches before a later terminal `proven` notification.
3. A positive optimal result does not produce `Z`.
4. An invalid zero line fails the case.
5. A missing root fails the case.
6. A lane restart invalidates a canonical run.
7. Stale or duplicate result sequences cannot relatch a milestone.
8. An unmatched `case-start` survives process termination.
9. A complete line is not replayed with its root applied twice.

### BENCH-2: Counter and diagnostic alignment

Priority: prerequisite

* Use `cpuPositions` as the canonical-work coordinate. Do not label combined
  CPU/GPU work as nodes or unique states.
* Preserve CPU and GPU components in every latency record.
* Correct the deterministic hard-benchmark B&B eligibility calculation to
  use child remaining cells: `initial.remaining - original.size`, matching
  the live worker.
* Increment `counterSchema` if any work package changes what a position
  counter counts.

Add boundary fixtures where parent remaining is above the exact threshold but
child remaining is at or below it, and the reverse. The selected proof method
must follow child remaining. This policy correction requires a fresh
hard-harness baseline even when counter meaning and `counterSchema` are
unchanged.

### OBS-1: Urgent milestone publication

Priority: high  
Depends on: `BENCH-1`  
Primary areas:
[worker.js](../src/scripts/engine/worker.js) and
[pool.js](../src/scripts/engine/pool.js)

Normal progress can remain coalesced. The first proof milestones MUST bypass
the ordinary worker and pool publication timers.

`BENCH-1` already requires the pre-limiter proof-edge channel. `OBS-1` reuses
that channel to flush the normal merged result and apply production
`stopOnZero`; it does not create a second benchmark event or a new measurement
semantic. The v2 milestone timestamp remains the pre-limiter observer time,
not the later UI callback time.

#### Worker state

Reset this edge state for every analysis:

```text
lastPostedLocalScoreLower = empty
```

After constructing a result snapshot and before applying the ordinary post
limiter:

1. If any locally produced or newly validated score strictly decreases, post a
   proof-edge result.
2. If any locally produced or newly validated lower strictly increases, post a
   proof-edge result.
3. Do not create a new edge from a peer value already seen by the pool.
4. Replace `lastPostedLocalScoreLower` only after the post succeeds.

These are wake-up signals, not separate proof authority. Only the merged pool
state decides global `Z` or `A`.

#### Pool state

Reset these latches for every analysis:

```text
firstProvenZeroPublished = false
allMovesExactPublished = false
```

On every proof-edge worker result, the pool MUST:

1. merge it immediately;
2. cancel any pending result-publication timer;
3. evaluate the merged `Z` and `A` predicates;
4. publish and latch any newly true predicate in the same transaction;
5. resume ordinary coalescing for later non-milestone progress.

When normal `stopOnZero` behavior is enabled, stopping begins only after the
merged zero result has been published.

## 6. Correctness and structural hardening

### CORR-1: Terminal-board exact result

Priority: high  
Primary areas:
[worker.js](../src/scripts/engine/worker.js),
[schedule.js](../src/scripts/engine/schedule.js), and pool proof-state helpers

When the legal-root set is empty, publish one immediate terminal result:

```text
moves = []
positionLower = remaining
positionUpper = remaining
positionExact = true
allMovesExact = true
```

The result MUST not enter beam, B&B, threshold, value, or GPU scheduling.
Pool and schedule helpers MUST treat the empty root set as vacuously
all-moves-exact for the current board value.

Add fixtures for an empty board and a non-empty board containing only
singletons.

### CORR-2: Exact-operation scope tags

Priority: high  
Primary area: [engine.ts](../asm/engine.ts)

Add explicit exact-operation identity for the generic B&B/seek state:

```ts
enum ExactScope {
  None,
  WholeBnb,
  ChildBnb,
  ChildSeek,
  PrefixSeek
}

exScope: ExactScope
exRootCell: i32
exOperationToken: u32
exAnalysisToken: u32
```

If coordinated prefix work already has a stronger task token, retain it in
addition to these fields.

Every exact-search initializer MUST invalidate the prior operation, advance a
nonzero operation token, and set the scope, root, and current analysis token.
`setBoard` MUST invalidate all operations and advance the analysis token.

The token must cross the WASM/host boundary. A begin returns its token, and
every externally driven step, commit, or merge receives that expected token.
At minimum, the effective contract is:

```text
exactBegin(...) -> token
exactStep(token, budget)
exactMerge(token)

exactBeginChild(k, ...) -> token
exactCommitChild(token, k)
exactMergeChild(token, k)

exactChildSeek(k, ...) -> token
```

If an existing begin return value has another required meaning, expose the
new token through a separate synchronous getter and bind it immediately in the
worker. The host still passes that captured token to every later operation.

Every merge and commit path MUST verify token, scope, root, and analysis before
changing a root or global result. A mismatch MUST fail closed: return a
defined no-result status, perform no mutation, and assert or report it in
diagnostic code.

The generic solver, threshold solver, and value solver reuse the exact arena.
Add an arena owner:

```text
None | GenericExact | Threshold | Value
```

Every threshold or value begin invalidates the generic exact token before it
reuses the arena. Every generic exact begin cancels incompatible threshold or
value ownership. `setBoard` invalidates all owners.

Budget-exhausted child B&B MAY commit a replayable witness. Budget exhaustion
alone MUST NOT create exactness. After the commit, mark the child exact if and
only if the committed score equals the already accepted sound lower bound.
Every matched commit consumes the operation token, including a valid witness
that does not improve the current upper. A successful final merge also
consumes its token so it cannot be replayed.

Child seek needs an additional authorization contract. When the value solver
completes, including on an immediate exact VTT hit, record:

```text
valueSolvedRoot
valueSolvedValue
valueSolvedAnalysisToken
```

`exactChildSeek` may mark a child exact only when its root, target value, and
analysis token match this completed value proof. An arbitrary target seek MAY
publish a constructive witness, but it MUST NOT create exactness.

Valid current call paths MUST produce the same scores, lines, ordering, and
counters after this change.

The acceptance suite MUST cover child completion passed to whole merge, whole
completion passed to child merge, wrong root, an old token after a new
same-root begin, every old token after `setBoard`, and generic state invalidated
by threshold/value begin.

### CORR-3: Central exact-value setter

Priority: high  
Primary area: [engine.ts](../asm/engine.ts)

Current exact-result paths do not all normalize the local stored lower bound.
Replace direct exact-flag writes with one helper equivalent to:

```ts
function markRootExactValue(k: i32, value: i32): bool {
  // Require a replayable ROOT_BEST[k] == value.
  // Reject ROOT_LOWER[k] > value as a contradiction.
  // Set ROOT_LOWER[k] = value and ROOT_EXACT[k] = 1.
}
```

Use it for seeded exact proofs, B&B completion, threshold completion,
value-solver line construction, cached exact proofs, and every other path that
can mark a root exact. A caller without a replayable line may raise a lower
bound, but it MUST NOT mark the root exact.

After this work package, local WASM rows and merged pool rows obey the same
contract:

```text
exact === true  implies  lower === score and the score line replays
```

Reject and diagnose any attempted exact value below the current lower or
different from the replayable best. Do not clamp contradictory data.

## 7. Monotone cross-lane proof sharing

### SHARE-1: Generic lower-bound deltas

Priority: high  
Depends on: `CORR-2` and `CORR-3`  
Primary areas:
[pool.js](../src/scripts/engine/pool.js) and
[worker.js](../src/scripts/engine/worker.js)

The pool already calculates the maximum lower bound for each root. Send every
strict increase to peers, even when no better line or exact result accompanies
it.

#### Delta model

A lower-bound delta MUST identify:

```ts
type RootLowerDelta = {
  workerGeneration: number;
  analysisId: number;
  cell: number;
  lower: number;
  version: number;
};
```

Maintain the last broadcast lower and version by canonical root cell. Coalesce
multiple unsent increases to the maximum value. Do not send a delta when the
shared lower did not increase.

#### Worker merge order

For one peer update:

1. Reject a stale worker generation or analysis ID.
2. Replay and apply any constructive line first.
3. Apply the lower delta through `seedRootLowerByCell` or an equivalent
   root-cell API.
4. Merge as `localLower = max(localLower, receivedLower)`.
5. Recompute exactness from equality with the accepted local upper bound.
6. Let the scheduler cancel work made unnecessary by a new exact result at a
   safe quantum boundary.

The worker MUST reject a lower value outside
`0..acceptedLocalUpper`. It MUST not use array position as root identity.

Threshold-specific proof messages MAY remain specialized, but they MUST obey
the same worker-generation, analysis-ID, and monotonicity rules.

#### Acceptance tests for SHARE-1

Cover stale worker generations and analysis IDs, out-of-order versions,
duplicate deltas, a bound-only delta, line-plus-bound ordering, and a delta
that makes a root exact. Final lower bounds MUST be independent of message
order.

## 8. Exact-search improvements

### CORE-0: Exact B&B budget boundary

Priority: high, small isolated change  
Depends on: `BENCH-1` baseline  
Primary area: [engine.ts](../asm/engine.ts)

Align exact B&B with threshold and value budget semantics. Reject a negative
budget. Before copying or applying the next child, stop when:

```text
exNodes >= exBudget
```

Do not apply and count a child that cannot be scanned or pushed in the current
quantum. Keep the existing meaning of one counted exact position; this change
removes a stranded expansion rather than redefining the counter.

Add zero-budget, one-budget, and exact-boundary fixtures. Confirm that stopping
at the boundary does not copy, apply, or count the next child. Generic B&B
currently ends rather than retaining resumable state when its budget expires;
this package does not add a resume API. A later retry may restart and have a
different total count, but it must preserve proof correctness and replayable
lines.

### VTT-1: Reuse threshold certificates in value search

Priority: high  
Primary area: [engine.ts](../asm/engine.ts)

Threshold search stores failure certificates that prove a board value is
greater than a tested target. Value search MUST consume these certificates as
sound lower bounds.

Under the current stamp format:

```text
stamp == 1          exact value and policy move
2 <= stamp <= 146  proved lower = stamp - 1
stamp == 0          empty
stamp >= 147        transient/non-reusable for value proof
```

#### Unified probe result

Implement one VTT bucket scan that can report:

```text
miss
exact(value, move)
lowerCertificate(provenLower)
```

Use module-level hit fields or another allocation-free pattern consistent
with the current AssemblyScript core. Reset every hit field at probe entry.
Decode threshold stamps through one shared helper used by both threshold and
value search. Do not duplicate stamp arithmetic.

Scan the complete bucket before returning a certificate so an exact entry for
the same key takes precedence. Reset exact move, exact value, and certificate
lower hit fields before every probe.

Only entries with an equal `VTT_KEY` participate. If defensive scanning finds
several matching certificates, use the maximum decoded lower. Refresh
`VTT_GEN` on both exact and reusable certificate hits, preserving the current
live-analysis-first replacement policy.

#### Value-frame behavior

On value-frame entry:

1. Apply the existing cheap structural lower bounds.
2. Return on an existing cutoff.
3. Probe the VTT bucket once.
4. Return the stored exact value and move on an exact hit.
5. On a threshold certificate, raise `frame.lower` with `max`.
6. Repeat the cutoff after the raise.
7. Continue normal child enumeration only if still unresolved.

The certificate MUST never lower a bound, set an upper bound, or supply a
constructive move. Exact entries take precedence when both forms are present.

Add counters for exact VTT hits and certificate lower-bound hits only if they
do not alter existing position-counter semantics.

Required focused checks cover stamp boundaries 2 and 146, ignored transient
stamps, exact-over-certificate precedence, maximum matching certificate,
same-bucket different-key entries, immediate exact hits with policy moves, and
one-position slicing. A warmed certificate case must return the same value and
replayable line as a fresh value solve, with no more value-search expansions.

### PROOF-1: Gap-one coordinated row closure

Priority: high for deep all-moves proofs  
Depends on: `CORR-3`, `SHARE-1`, and existing coordinated threshold infrastructure  
Primary areas:
[worker.js](../src/scripts/engine/worker.js) and
[pool.js](../src/scripts/engine/pool.js)

After the position value is exact, replace value solving for eligible
unresolved roots with one Boolean threshold proof.

#### Eligibility

A root is eligible when all conditions hold:

```text
positionExact === true
root.exact === false
root.score === root.lower + 1
root.childRemaining <= exact threshold capacity
```

Use the current exact threshold capacity constant rather than duplicating the
literal limit in host code. Existing code currently treats 88 remaining cells
as the relevant boundary.

#### Proof

For interval `[L, L + 1]`, schedule threshold target `L`:

* witness found: replay it and require `witnessScore === L`; accept that actual
  score as the upper and mark exact;
* exhaustive miss: raise lower to `L + 1`, which equals the existing upper,
  and mark exact.

A replayed witness below `L` contradicts the accepted lower bound. Fail closed
and report the contradiction; do not rewrite its score to `L`.

No third result is possible after a complete threshold operation. A canceled,
budget-exhausted, or failed task leaves the interval unchanged and MAY resume
later.

#### Coordination

Extend the existing plan message rather than creating an unrelated scheduler:

```ts
type ThresholdPlan = {
  type: "threshold-plan";
  mode: "position" | "row-close";
  workerGeneration: number;
  analysisId: number;
  planEpoch: number;
  target: number;
  roots: number[];       // sorted canonical root cells
};
```

* Group tasks by threshold target.
* Reuse exact child-board identity to alias identical boards across roots.
* Reuse the existing prefix dependency graph and completion accounting.
* Count one physical board proof once even when it resolves several roots.
* Keep `coordinatedProofPending` true while any dependency is active, paused,
  retryable, or awaiting reassignment.
* Do not stop lanes merely because the position optimum is exact while
  unresolved gap-one rows remain.

Plan equality and blacklist keys MUST include mode, target, and the sorted
root-set signature. A failed position-proof plan at target zero must not
blacklist a later row-close plan at target zero. A narrowed retry set must also
have a distinct key.

Only one row-close target bucket is active at a time. Choose the next bucket
deterministically by:

1. smallest root-group size, which leaves the broadest child;
2. greatest number of participating roots;
3. lowest target;
4. lowest representative root cell.

Starting another bucket advances `planEpoch`.

The current position-proof witness behavior is not reusable unchanged because
it clears all remaining tasks on the reporting lane. Add a scoped outcome:

```ts
type ThresholdPrefixWitness = {
  type: "threshold-prefix-witness";
  workerGeneration: number;
  analysisId: number;
  planEpoch: number;
  mode: "row-close";
  target: number;
  taskId: string;
  suffix: number[];
  terminalScore: number;
};
```

The coordinator retains the task's exact-board aliases and their root/prefix
identities. For each alias, compose the complete root line from its saved
prefix and the witnessed suffix. Route that complete line to the owning worker
for trusted WASM `seedLine` replay. The worker returns an accepted/rejected
acknowledgment with the same identities. The pool itself is not assumed to
contain a board replay engine.

Retire only the witnessed physical task, its exact-board aliases, and their
satisfied dependencies. Continue unrelated tasks on the lane and other target
buckets. Do not clear a complete lane queue because one row-close witness was
found. A missing or rejected alias replay is a protocol error and cannot mark
that alias exact.

If a row-close frontier exceeds an exact-search capacity or cannot be planned,
cancel the plan without changing a bound and return those roots to the current
value/B&B ladder. Never truncate the frontier and interpret the partial search
as an exhaustive miss.

Before applying a witness or miss, revalidate worker generation, analysis ID,
plan epoch,
root legality, unresolved state, `score === L + 1`, `lower === L`, and
`target === L`. An obsolete result MAY leave reusable VTT data, but it MUST
NOT mutate a root through the stale plan.

Pending becomes false only after exact completion, sound cancellation with
fallback ownership transferred, or invalidation of the complete analysis or
plan. Paused work alone is not a terminal state.

This work MUST start only after `positionExact`. On a zero-capable board, `Z`
has therefore already occurred, so this work cannot delay the search path to
`Z`.

#### Acceptance tests for PROOF-1

Provide fixtures for witness success, exhaustive miss, aliased child boards,
different targets, pause/resume, cancellation, worker restart, and a root that
becomes exact from a peer delta before its task starts. A scoped witness must
retire only its task and aliases; unrelated lane work must continue.

### CORE-1: Incremental exact-child expansion

Priority: high potential, high implementation care  
Depends on: `CORR-2`, `CORR-3`, and stable v2 baselines  
Primary area: [engine.ts](../asm/engine.ts)

The exact path currently repeats group discovery and complete board-statistic
scans for each child. Replace those operations with maintained frame metadata.

#### Frame metadata

Store enough data in each exact frame to derive a child without rescanning the
whole board:

```text
board hash
remaining-cell count
per-color totals used by exact lower bounds
complete playable-group descriptors and member cells for the frame
any singleton/permanent-cell statistic required by the active bound
```

Do not store metadata that is not used by exact search.

Each retained group is one inseparable descriptor:

```text
representative, color, size, memberOffset, memberCount, originalOrdinal
```

Copy all descriptors and members from global enumeration scratch into
per-frame storage before descending; recursive enumeration overwrites the
global scratch. A forced VTT or threshold move must select or move the entire
descriptor, not replace only its representative.

The exact-only move function SHOULD accept the already enumerated descriptor. It
must not add hash-maintenance work to beam or playout moves. For each removed
cell, XOR its occupied Zobrist term. For each cell moved by vertical or
horizontal collapse, XOR the old occupied term and the new occupied term.

Only the played color total changes. If it becomes one after removal, the
singleton lower contribution increases by one. Before calling any existing
bound that reads shared color-total scratch, restore the child frame's totals
to that scratch explicitly.

Preserve the current lower transition. Do not derive the complete child lower
by adjusting the parent's complete lower:

```text
childLower = childSingletonLower

if childRemaining <= PERMANENT_EXACT_REMAINING
   and parentRemaining > PERMANENT_EXACT_REMAINING:
    restore child color totals
    childLower = max(childLower, permanentLower(child))

childLower = max(childLower, parentLower)
```

#### Child transition

1. Enumerate the board once and retain every playable descriptor and member
   list until the frame is popped.
2. Copy or materialize the child board using the current stack discipline.
3. Remove the retained cells without another flood fill.
4. Apply vertical collapse and stable empty-column closing.
5. Update remaining count by the removed group size.
6. Update per-color totals from the removed cells.
7. Update the Zobrist hash for every removed or relocated non-empty cell.
8. Derive the child lower-bound inputs from maintained metadata.
9. Probe the VTT and enumerate child groups in the same order as the reference
   path.

#### Structural equivalence requirement

For every expanded child, a diagnostic differential build MUST be able to
compare the incremental result with the current full-scan result:

```text
all 144 board bytes equal
remaining equal
per-color statistics equal
lower-bound inputs equal
64-bit hash equal
enumerated moves equal and in the same order
child/VTT probe sequence equal at every logical expansion
```

Remove the production full scan only after differential tests cover removal
with no column closing, one empty column, several empty columns, and moves that
shift cells in both dimensions.

Also cover a forced move that was not original ordinal zero, threshold-forced
selection, parent resumption after a recursive child, the transition from more
than eight to at most eight remaining cells, and prefix/child-seek paths.

The final production path MUST not retain a second scan solely for validation.

### BOUND-1: Lazy `potentialRemovalLower`

Priority: experimental deep-search improvement  
Depends on: `CORR-3` and stable v2 baselines  
Primary areas:
[engine.ts](../asm/engine.ts) and proof entry points in
[worker.js](../src/scripts/engine/worker.js)

Add a per-root, analysis-keyed `relaxationLowerDone` bit and cached value.
Materialize the exact board after canonical root `k`, then compute
`potentialRemovalLower` for that root-child board. Compute it only on first
entry to B&B, threshold, or value proof for that root. Do not compute it during
initial greedy search, beam search, or for a root already exact.

Merge the result with `max`. A result equal to the current lower is valid but
must not cause repeated computation. If the raised lower reaches the accepted
upper, publish the exact root and skip proof entry.

Set the done bit only after successful root-child materialization and bound
calculation. Reject and diagnose a relaxed lower above the replayable upper;
do not clamp it. Run the calculation only while no incompatible exact-arena
operation is live.

A lower computed for one deeper fixed prefix MAY prune that prefix only. It
MUST NOT raise the root lower because it says nothing about unsolved siblings.

Expose a defined immediate result, for example:

```text
ensureRootRelaxLower(k) -> unchanged | strengthened | exact | error
```

When it returns `exact`, the worker recollects and publishes the root before
scheduling another solver. It MUST NOT drive an inactive solver and interpret
its ordinary budget/error sentinel as completion.

This bound has nonzero evaluation cost. Release it only if both Pareto
objectives pass. If a cheap static eligibility condition is later added, it
needs its own isolated comparison.

Required focused checks include one evaluation per root across retries and
solver changes, no evaluation during setup/beam/playout, the existing relaxed
trap, removable-separator counterexamples, brute-force soundness on the
normalized small-board domain, no parent-bound increase from one prefix, and
immediate equality publication.

## 9. Cold-start improvements

### INIT-1: Reuse materialized root-child keys

Priority: high, node-neutral  
Primary area: [worker.js](../src/scripts/engine/worker.js)

`analysisChildKeys` already contains every materialized root child. Pass this
collection into `seedFromMemory`; do not invoke `childToIO` again for the same
analysis and root.

Replace comma-separated decimal byte keys with either:

* a fixed-length exact binary string containing all 144 bytes; or
* an interned identifier whose equality is confirmed by all 144 bytes.

Do not use an unverified hash as board identity. The new representation MUST
distinguish every pair of different board byte arrays.

This work package MUST not change root order, seed selection, accepted lines,
or position counters.

### INIT-2: Partition deterministic greedy initialization

Priority: medium-high for multi-lane cold analysis  
Depends on: `CORR-3` and `INIT-1`  
Primary areas:
[engine.ts](../asm/engine.ts),
[worker.js](../src/scripts/engine/worker.js), and
[pool.js](../src/scripts/engine/pool.js)

Split WASM initialization into:

1. board and legal-root initialization, performed identically by every lane;
2. deterministic greedy evaluation for an explicit root subset.

Common initialization MUST enumerate every root in canonical ordinal order and
compute its root metadata and static admissible lower bound. The owned greedy
partition computes constructive upper lines only; it does not redefine child
lower-bound policy.

Each lane evaluates only roots assigned by the existing ownership rule. It
sends a baseline part containing:

```text
workerGeneration, analysisId, baselineEpoch
lane, actualLaneCount
legalRootManifestHash, rootCount
owned entries {ordinal, cell, groupSize, score, lower, exact, fullLine}
```

The pool verifies that every ordinal `0..rootCount-1` occurs exactly once, its
owner is `ordinal % actualLaneCount`, all parts have the same manifest hash,
and numeric intervals are valid. The pool has no trusted board replay engine
and MUST NOT claim to replay these lines itself.

Use an explicit startup state machine:

```text
initializing
-> baseline-part-ready
-> waiting-for-baseline
-> baseline-seeded
-> normal-analysis
```

Both `baseline-part` and `baseline-complete` messages MUST carry the analysis
identity, actual lane count, and baseline epoch. The part also identifies its
lane and total legal-root count. Empty parts are valid when there are more
lanes than roots.

The pool then broadcasts the structurally validated complete baseline to all
lanes. Each lane applies every full line through WASM `seedLine`, then applies
the lower and any equality exactness through the validated bound/exact APIs.
It checks the accepted score/lower/exact row and returns a `baseline-validated`
acknowledgment containing the manifest hash and a deterministic hash of the
complete accepted table. The pool requires matching acknowledgments from all
live lanes.

Add a baseline-ready barrier: no beam or proof scheduling may begin until
every live lane has the same complete replay-validated seed table that the
current all-root initialization would produce.

If a lane fails before the barrier, invalidate the complete barrier, discard
all parts and acknowledgments from the old worker generation, advance the
baseline epoch, and recompute every partition with the new actual lane count.
Do not begin with an incomplete table or reuse ownership from the old lane
count. A one-lane run MUST follow the same effective path as today.

## 10. Central proof planning

### PLAN-1: Enforce the board-wide proof-root cap

Priority: medium  
Primary areas:
[pool.js](../src/scripts/engine/pool.js) and
[worker.js](../src/scripts/engine/worker.js)

If the intended maximum is 16 roots per board, the pool MUST select one global
ordered list of at most 16 canonical root cells. It then assigns those cells by
the normal lane ownership rule. Workers MUST not independently apply
`ceil(16 / laneCount)` to their local candidates.

Selection needs a phase barrier after the virtual-child audit. Each lane sends
`position-probe-ready` only after forcing a current nonterminal result
snapshot. Refactor worker publication to distinguish `force` from `settled`,
for example `post({force: true, settled: false})`; never use the current
settled argument merely to bypass rate limiting. When all lanes are ready, the
pool ranks candidates from those merged post-audit snapshots and broadcasts
one `position-probe-plan`. Both messages carry worker generation, analysis ID,
and plan epoch.

Use the existing deterministic ranking contract:

```text
gap ascending
score ascending
root group size descending
canonical root cell ascending
```

The pool MUST send the explicit selected root cells with worker generation,
analysis ID, and plan epoch. A worker MUST reject a selected cell that is not a
legal root in its local board.

This changes which roots receive proof work for some lane counts. Treat it as
a search-policy change and apply the full Pareto gate. If 16 was not intended
as a board-wide contract, do not implement this work package; instead correct
[ENGINE.md](ENGINE.md) to describe the per-lane behavior.

## 11. Developer verification matrix

The developer implementing these work packages MUST supply the checks below.
They are future implementation requirements, not results claimed by this
specification.

### 11.1 Mechanical acceptance gate

Only compare records with identical manifest hash, counter schema, measurement
instrumentation version, profile, loaded WASM variant, and environment class.
Use unrounded values for every decision.

For repeated critical cases, define the per-case result as the median of all
valid paired repetitions. For the fixed initial-position corpus, retain the
paired result for every seed. For metric `C`, calculate:

```text
R = (candidate C + epsilon) / (baseline C + epsilon)
epsilon = 1 position for work, or 1 ms for latency
```

Calculate `GMz` and `GMa` separately as geometric means of applicable paired
ratios. A category with no reference zero-capable cases has `GMz = n/a` and is
gated on `A` only.

Until a stored baseline-noise envelope exists, use these provisional hard
ceilings:

```text
per-position median ratio <= 1.10
category geometric-mean ratio <= 1.05
```

Equality passes. Rounding for display occurs only after the decision. Apply
the ceilings independently to `Z` and `A`, to every benchmark category, and
to every applicable profile. One corpus or objective cannot compensate for a
failure in another.

A baseline may replace a provisional ceiling with a measured noise ceiling
after at least 20 baseline-versus-baseline paired observations for that exact
profile/category/objective. Define it as:

```text
measuredNoise = exp(q95(abs(log(baselineB / baselineA))))
activeCeiling = min(provisionalCeiling, measuredNoise)
```

Use the same epsilon in calibration ratios. Store the observations, quantile
method, and resulting ceiling with the baseline. Do not widen an active
ceiling because a later machine became noisier; establish a new environment
class instead.

There are two package gates:

* Correctness and instrumentation packages (`BENCH-*`, `CORR-*`, `CORE-0`,
  and `OBS-1`) require correctness and non-regression. They do not need a
  performance improvement. `BENCH-1` establishes the first v2 baseline and is
  accepted through its functional/fixture contract before numeric comparison
  is possible.
* Performance packages require correctness, all non-regression ceilings, and
  a material improvement in at least one applicable aggregate coordinate. A
  ratio is materially improved when `R < 1 / activeCeiling`.

A package targeted at multi-lane production latency may leave canonical
single-lane work unchanged. It is acceptable when canonical work passes its
non-regression gate and at least one production coordinate improves
materially. It need not improve every profile.

Any invalid replay, root mismatch, changed exact value, required censored
milestone, crash, or invalid canonical lane restart rejects the candidate
before numeric comparison.

### 11.2 Required functional checks

| Area | Required check | Required result |
|---|---|---|
| Replay | Replay every accepted improved line | Legal terminal line with the reported score |
| Bounds | Compare merged bounds under message permutations | Same monotone final bounds |
| Terminal | Empty and singleton-only boards | Immediate exact terminal result |
| Milestones | Artificial delayed lane shutdown | `A` captured before `proven` |
| VTT | Exact hit, certificate hit, same-bucket different-key miss | Correct type; no false cutoff |
| Gap one | Witness and exhaustive miss fixtures | Root exact in both complete outcomes |
| Exact delta | Differential child expansion | Byte, hash, statistic, and order equality |
| Exact setter | Every exact-producing path | `lower === score`, exact flag, replayable line |
| Exact budget | Zero and exact-boundary slices | No stranded expansion; correct later retry |
| Setup | One lane and several lane counts | Same complete greedy seed table |
| Restart | Failure before and after baseline barrier | No incomplete or cross-cohort/analysis merge |
| Counters | Reference path against optimized node-neutral path | Identical counter semantics |

After functional checks pass, run the benchmark protocol as follows:

1. Establish a fresh `proof-pareto-v2` baseline.
2. Compare one work package at a time.
3. Run canonical work and production latency separately.
4. Compare per-case `Z` and `A` before aggregates.
5. Retain failures and censored results.
6. Reject correctness changes and material regression on either objective.
7. Record nondominated but regressing trade-offs as experiments, not default
   replacements.

The provisional ceilings are acceptance limits, not estimates that all
smaller changes are real or harmless. A result close to a ceiling SHOULD get
more paired repetitions before release.

## 12. Definition of done

A work package is complete only when:

* its required behavior and invariants are implemented;
* focused functional and differential tests pass;
* all accepted lines replay;
* exact values and root sets match the frozen reference manifest;
* both `Z` and `A` are present or correctly classified;
* canonical-work and production-latency comparisons pass independently;
* no counter definition changed without a schema increment;
* documentation describes any new message, state, counter, or scheduler
  contract;
* the raw JSONL evidence is retained with the result summary.

## 13. Expected impact and confidence

| Work package | Primary workload | Expected effect | Static confidence |
|---|---|---|---|
| `OBS-1` | Interactive stop/display | Earlier user-visible proof and `stopOnZero`; v2 observation is already direct | High |
| `SHARE-1` | Deep multi-lane proofs | Less duplicated proof work | High |
| `VTT-1` | Deep exact search | More sound cutoffs from existing work | High |
| `PROOF-1` | Deep all-moves proof | Replace full value solving for gap-one rows | High correctness; moderate performance |
| `INIT-1` | Cold positions | Remove duplicate board materialization and serialization | High |
| `CORE-1` | Deep exact search | Remove repeated flood fills and full scans | Moderate-high potential; moderate implementation risk |
| `INIT-2` | Cold multi-lane positions | Remove duplicated greedy setup | Moderate-high |
| `BOUND-1` | Structurally difficult positions | Stronger proof-entry lower bounds | Moderate |
| `CORE-0` | Exact B&B slices | Remove an applied but unprocessed boundary child | High |
| `CORR-1`, `CORR-2`, `CORR-3` | All | Correctness and contract hardening | High |

The highest-value first optimization is `PROOF-1` for all-moves completion.
The highest-potential core throughput change is `CORE-1`. For fast positions,
`INIT-1` and `INIT-2` are the main search improvements; `OBS-1` improves
user-visible publication rather than the direct v2 milestone.

## 14. Current source map

Use these existing symbols as the starting points. Reuse their validation and
state-transition patterns instead of creating parallel logic.

| Concern | Current source or symbol |
|---|---|
| Worker result collection and rate limiting | `post` in [worker.js](../src/scripts/engine/worker.js) |
| WASM initialization | `eng.setBoard` call in [worker.js](../src/scripts/engine/worker.js) |
| Root-child cache materialization | `analysisChildKeys` and `seedFromMemory` in [worker.js](../src/scripts/engine/worker.js) |
| Coordinated threshold scheduling | threshold-plan handling and `coordinatedProofPending` in [worker.js](../src/scripts/engine/worker.js) |
| Merged proof state | `allMovesExact` aggregation in [pool.js](../src/scripts/engine/pool.js) |
| Merged root lower bounds | move-version merge in [pool.js](../src/scripts/engine/pool.js) |
| Pool publication rate limiting | result flush scheduling in [pool.js](../src/scripts/engine/pool.js) |
| Generic peer sharing | shared merge payload construction in [pool.js](../src/scripts/engine/pool.js) |
| Terminal proof summary | proof-state helpers in [schedule.js](../src/scripts/engine/schedule.js) and [pool.js](../src/scripts/engine/pool.js) |
| Exact VTT lookup | `vttLookup` in [engine.ts](../asm/engine.ts) |
| Threshold certificate lookup | `thresholdMemoDead` in [engine.ts](../asm/engine.ts) |
| Value-frame entry | `vsPush` in [engine.ts](../asm/engine.ts) |
| Exact board statistics | `scanExactStats` in [engine.ts](../asm/engine.ts) |
| Exact B&B expansion | `exactStep` in [engine.ts](../asm/engine.ts) |
| Threshold expansion | `thresholdStep` in [engine.ts](../asm/engine.ts) |
| Value expansion | `vsStep` in [engine.ts](../asm/engine.ts) |
| Relaxed removal bound | `potentialRemovalLower` in [engine.ts](../asm/engine.ts) |
| Legacy initial-position harness | [engine.initial.bench.mjs](../tools/engine.initial.bench.mjs) |
| Deterministic proof diagnostics | [engine.hard.mjs](../tools/engine.hard.mjs) |
