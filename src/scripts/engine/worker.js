/**
 * Click2026 — engine worker: anytime analysis scheduler around the WASM core.
 *
 * Runs off the main thread. Receives positions, streams back ranked move
 * lists like a chess engine, and restarts instantly when the player moves.
 *
 * Protocol (see docs/ENGINE.md "Worker protocol"):
 *   main -> worker  {type:"analyze", id, board}   board = Uint8Array(144), column-major
 *   worker -> main  {type:"ready", gpu}
 *                   {type:"result", id, remaining, moves, stats}
 *
 * Analysis schedule per position (each stage refines the previous one, a
 * result is posted after every stage):
 *   1. greedy baselines            — instant score for every root move
 *   2. one-ply child tables        — every second move gets the child's cheap baseline
 *   3. CPU playout portfolio       — strong tabu policy plus full-support samples
 *   4. GPU second-ply assist       — heuristic ranking, CPU/WASM replay boundary
 *   5. widening beam passes        — deterministic, widths 8..2048
 *      with one bounded permanent-only late-game portfolio member
 *   6. virtual-child portfolio     — second moves receive the same lane-
 *      partitioned beam heaps they would get after the first move is played
 *   7. position-proof portfolio    — bounded, fair B&B probes above the
 *      persistent exact gate
 *   8. continuous investigation    — alternating global beam passes (widths
 *      512..16384) and root-locked passes that widen independently per move,
 *      plus playout rounds biased to the current top moves
 *      (GPU-accelerated when WebGPU is available); once the board is small
 *      enough, a hybrid B&B/value-memo ladder takes priority until every
 *      move is proved
 *
 * Analysis ends in exactly four ways: a new position arrives, EVERY move is
 * proven optimal ("proven"), SETTLE_PASSES unchanged *global* max-width
 * passes plus a private max-width audit find nothing on a board too large to
 * enumerate ("settled"), or the pool sends "stop" because a user-configured
 * limit was reached (first zero-score line, analysis time, position count) —
 * never by an arbitrary internal timer. Stagnation first
 * escalates width and removes root starvation, then stops honestly.
 * Bigger-group hopefuls — moves with larger groups than the current best
 * that might match its score — get first claim on locked passes, playouts
 * and proofs, because equal outcomes with bigger groups are faster to play.
 *
 * Knowledge survives moves: every posted result is cached by board key, and
 * a new analysis is seeded with the cached lines of its own position plus
 * the line suffixes of the previous position and cached one-ply child lines
 * (all replay-validated in WASM), so forward play and rewind retain knowledge.
 *
 * Copyright 2014-2026, Hrvoje Abraham ahrvoje@gmail.com
 * Released under the MIT license.
 * https://opensource.org/licenses/MIT
 *
 * Date: Sun Jul 12, 2026
 */

// These query revisions must match ENGINE_ASSET_VERSION in engine-ui.js.
// Versioning the complete module graph prevents a cached pre-change helper
// from making the worker fail during static module linking.
import { createGpu, dominantColor } from "./gpu.js?build=20261212-engine1";
import {
    analysisState, canTransferExactSuffix, caretakerProofCandidates, createSearchProgress,
    exactCandidateOrder, mirrorClickedPrefixTasks, positionProofCandidates, recordSearchPass,
    remainingAfterMove, roundRobinPrefixTasks, settlementReady, shouldGpuCaretake,
    summarizePositionProof,
} from "./schedule.js?build=20261212-engine1";
import { laneOwnsRoot, laneSeed } from "./pool.js?build=20261212-engine1";

const workerParams = new URL(self.location.href).searchParams;
const LANES = Math.max(1, Number.parseInt(workerParams.get("lanes") ?? "1", 10) || 1);
const LANE = Math.min(LANES - 1,
    Math.max(0, Number.parseInt(workerParams.get("lane") ?? "0", 10) || 0));
const GPU_ALLOWED = workerParams.get("gpu") !== "0";
// cpu=0 (settings "Use CPU" off): the WASM core still provides the instant
// baselines and replay validation, but sustained search is GPU-only
const CPU_ALLOWED = workerParams.get("cpu") !== "0";
// Diagnostic knob: another seed stream for the randomized clear seek, so a
// benchmark can measure the spread of its heavy-tailed run time.
const SEEK_SEED = Number.parseInt(workerParams.get("seekSeed") ?? "0", 10) || 0;

const SIZE = 12;
const CHUNK = 16000;            // beam expansions per slice, ~10 ms
const EXACT_CHUNK = 60000;      // exact solver expansions per slice
const EXACT_REMAINING = 56;     // eight exact chunks per scheduler quantum at/below this size
const EXACT_TRY_REMAINING = 88; // up to here: four-chunk quanta, still back-to-back prioritized
const CLEAR_PORTFOLIO_REMAINING = 72; // late positions merit an orthogonal clear-focused beam
const CLEAR_PORTFOLIO_WIDTH = 8192;
const CLEAR_PORTFOLIO_SCORE = 5;
const CLEAR_PORTFOLIO_ROOTS = 2;
const BOUND_TRY_REMAINING = 64; // above this, the fixed B&B probe only delayed hard value proofs
const BOUND_BUDGET = 2000000;   // one fast branch-and-bound attempt before full value solving
const POSITION_PROBE_BUDGET = 2000000; // one fair threshold/proof turn per threatening large-board root
const POSITION_PROBE_ROOTS = 16; // 32M-node board cap; remaining roots keep the normal fairness audit
const EXACT_BUDGET = 8000000;   // first value-memo attempt; retries resume and escalate ×4
const EXACT_BUDGET_MAX = 2000000000; // i32-safe budget per resumable attempt
const COORDINATED_PREFIX_BUDGET = 250000; // one resumable proof quantum
const COORDINATED_PREFIX_BUDGET_MAX = 8000000;
const COORDINATED_MAX_SPLIT_PREFIX = 3; // deeper tasks rotate over a board-deduplicated frontier
const LINE_BUDGET = 64000000;   // initial memo-guided line seek; rare retries escalate ×4
const WIDEN_WIDTHS = [8, 32, 128, 512, 2048];
// A clicked child receives deterministic lane-partitioned beams, then private
// diversified retries. Mirror that bounded early allocation inside each
// unresolved parent row so its second moves do not compete in one giant heap.
const VIRTUAL_CHILD_PASSES = [
    [128, 0], [512, 0], [2048, 0], [2048, 1], [2048, 2],
];
const VIRTUAL_CHILD_PROOF_BUDGETS = [100000, 1000000];
const PREFIX_CONTEXT_PLAYOUTS = 32;
const PREFIX_CONTEXT_SOFT_PLAYOUTS = 4;
// The cheap nested tier audits every root. Expensive retries remain focused
// on rows already close to their sound bound, which is where a click can turn
// an apparently difficult tail into an immediate proof.
const NESTED_PREFIX_STRONG_GAP = 5;
// Receding-horizon repair is a bounded fair frontier, not the Cartesian
// product of a whole move tree. These first contexts include the reported
// third-ply cliffs while keeping the pre-continuous allocation finite.
const NESTED_PREFIX_CONTEXTS_PER_PARENT = 256;
const NESTED_PREFIX_PASSES = [[128, 0], [2048, 1]];
const WIDTH_TIERS = [512, 1024, 2048, 4096, 8192, 16384]; // stagnation climbs this ladder
const LOCKED_WIDTHS = [2048, 4096, 8192, 16384]; // each root gets private iterative widening
const SOFT_PLAYOUT_DIVISOR = 8; // supplement hard tabu without replacing its samples
const TOP_RANKS = 5;            // core top-five plus the first positive row get focused compute
const SETTLE_PASSES = 24;       // unchanged max-width global passes before settlement
const CACHE_MAX = 64;           // remembered positions for warm starts
const POST_INTERVAL_MS = 150;
// Clear seek (asm/engine.ts "clear seek"): a target DFS with several move
// orders that share every failed-state certificate. The last engine slot
// runs the short line-transplant repairs; the others hold the portfolio of
// one search (the whole position, or a set of root rows). The first
// SEEK_PERSISTENT_SLOTS keep their frontier, the others restart with a new
// seed on a Luby schedule. Slot count, scope codes and mode bits are read
// from the binary (createClearSeek).
const CONTACT_TRIAL_BUDGET = 160;   // expansions, enough to repair a short ending
const CONTACT_EARLY_TRIALS = 512;   // per satellite
const CONTACT_STALL_TRIALS = 16384; // shared before the virtual-child portfolio
const SEEK_SLICE = 2048;            // expansions per frontier turn, under 1 ms
const SEEK_PERSISTENT_SLOTS = 3;
const SEEK_LUBY_UNIT = 256;
// Position-seek budget after a heuristic stage: this share of the stage's
// expansions, inside the burst limits. Measured on the 100-board corpus over
// four seeds: a half share finds the first zero as cheaply on average as an
// equal share (geometric mean 0.49 of the beam-only engine for both) and
// costs a board that the beams solve first at most 31 % more, not 62 %.
const SEEK_STAGE_SHARE = 0.5;
const SEEK_MIN_BURST = 8000;
const SEEK_MAX_BURST = 2000000;
const SEEK_QUANTUM = 240000;        // continuous phase: expansions per cycle
const SEEK_PROOF_BIAS = 32000000;   // expansions before the proof frontier is favoured
// Transplant repair budgets per (row, guide) attempt and the number of guides
// one row may try per pass at that tier. Tier 0 alone clears three of four
// rows of a full board once one clearing line is known.
const TRANSPLANT_BUDGETS = [600, 6000, 60000];
const TRANSPLANT_GUIDES = [Infinity, 4, 2];
// Open rows above the exact gate cannot be exhausted. Their search stops
// after this many expansions without a new line and returns the lane to the
// beams; it then gets one SEEK_QUANTUM per continuous cycle.
const ROW_SEEK_STALL = 4000000;
const GPU_BEAM_ASSIST_PER_ROOT = 2;
const GPU_BEAM_ASSIST_MAX_BOARDS = 4096;
// Resource pacing keeps each engaged core (and the GPU pump) at a target duty
// cycle, so a long continuous analysis stays cool and responsive on laptops and
// phones instead of pegging every worker at 100%. Below PACE_MIN_SLEEP_MS a
// bare macrotask hop is cheaper than a timer. The idle caps are generous so a
// 1% whisper mode holds its true duty (a 60 ms exact slice owes ~6 s at 1%);
// preemption does not suffer because every pace sleep races the job-change
// wake, analyze/stop/throttle messages are handled while sleeping, and a new
// analyze resets the GPU gate — staleness is re-checked at every resume and
// submit.
const PACE_MIN_SLEEP_MS = 6;
const PACE_MAX_IDLE_MS = 6000;
const GPU_PACE_MAX_IDLE_MS = 10000;

let eng = null;
let IO = 0;
let gpu = null;
let gpuState = "off";           // "off" | "on" | "failed"
// Device-active wall milliseconds (union of dispatch intervals) — the honest
// "GPU busy" measure the throttle gate paces against.
const gpuActiveWallOf = (stats) => (((stats?.dispatchWallMs ?? stats?.gpuTimeMs) ?? 0) +
    ((stats?.evaluationWallMs ?? stats?.evaluationGpuTimeMs) ?? 0));
const pendingGpuBatches = new Set(); // logical batches in flight (pipelined)
// Two logical batches stay queued so the JS turnaround of a completed batch
// (verify, collect, repack) overlaps device execution of the next one instead
// of draining the GPU at every macrotask boundary.
const GPU_PIPELINE_BATCHES = 2;

let job = null;
let jobVersion = 0;
let kickWaiter = null;
const jobChangeWaiters = new Set();
// WASM result revision of the last posted snapshot. A newer revision is a
// proof edge (a score fell, a lower bound rose or a row became exact) that
// bypasses the post limiter; see post() below.
let postedVersion = -1;

// warm-start memory: boardKey -> last posted move list (lines, scores, proofs);
// insertion order doubles as LRU order
const resultCache = new Map();
let prevAnalysis = null; // { key, moves } of the most recently analyzed position
let caretakerStopJob = null;
let thresholdPlan = null; // pool-coordinated complete second-move coverage

// Resource pacing. throttleFactor is the idle-to-busy ratio the pacer owes:
// 0 runs flat out, 4 holds a 20% duty cycle. It is set from the analyze
// message's resourcePercent and updated live by a {type:"throttle"} message
// when the setting changes mid-analysis (see setResourcePercent / pace).
// The pool absorbs most of a CPU reduction by dropping lanes, so this lane's
// resourcePercent is the small residual — often 100. The GPU is a separate
// device that no lane scaling can slow down, so it paces against the user's
// raw percent (gpuResourcePercent -> gpuThrottleFactor) independently.
// workMark is the start of the not-yet-accounted sync span — shared by every
// pacing context in the lane (beam/exact loops and GPU settle handlers), and
// advanced both when a span is accounted and when any sleeper resumes, so
// interleaved contexts never double-count a span or erase each other's clock.
// allowedUntil is the wall time the accumulated pacing debt allows work to
// resume; gpuAllowedAt gates the next GPU batch submission (the device works
// in parallel with this thread, so it needs its own device-time-based gate).
let throttleFactor = 0;
let gpuThrottleFactor = 0;
let workMark = 0;
let allowedUntil = 0;
let gpuAllowedAt = 0;

// fast macrotask yield — setTimeout(0) clamps, a MessageChannel does not
const tickChannel = new MessageChannel();
const tickQueue = [];
tickChannel.port1.onmessage = () => tickQueue.shift()?.();
const nextTick = () => new Promise((resolve) => {
    tickQueue.push(resolve);
    tickChannel.port2.postMessage(0);
});

// Resource utilization percent -> idle/busy ratio. 100 (or absent) runs at
// full speed; 20 owes four units of idle per unit of work; the floor is a 1%
// whisper mode that still trickles toward exact proofs. The CPU factor is
// this lane's residual after pool lane scaling; the GPU factor is the user's
// raw percent, because dropping CPU lanes does not slow the device at all.
function setResourcePercent(percent, gpuPercent = percent) {
    const factorOf = (value) => {
        const util = Math.round(Number(value));
        return Number.isFinite(util) && util < 100
            ? (100 / Math.min(100, Math.max(1, util))) - 1 : 0;
    };
    throttleFactor = factorOf(percent);
    gpuThrottleFactor = factorOf(gpuPercent);
    workMark = performance.now();
    allowedUntil = 0;
    gpuAllowedAt = 0;
}

// Throttle-aware yield for CPU work. Every search stage — greedy tables,
// playouts, beam, exact/threshold ladders — hands control back through here.
// Debt accounting: each call accounts only the sync span since the lane's
// last yield or resume (workMark is shared, so the beam loop and GPU settle
// handlers cannot double-count a span or reset each other's clock — the bug
// that let concurrent contexts each observe "busy ≈ 0" and never sleep), owes
// throttleFactor× that span, and sleeps the accumulated debt once it is big
// enough for a timer. Unslept debt carries over, so many tiny spans still add
// up to the target duty. Debt beyond one capped idle is forgiven. Every sleep
// races the job-change wake, so even multi-second 1% idles never delay a new
// position, a stop, or a live throttle change — the woken stage immediately
// re-checks staleness. The measured spans are real device speed, so the duty
// self-calibrates across slow phones and fast desktops without a benchmark
// step.
async function pace() {
    if (throttleFactor <= 0) return nextTick();
    const now = performance.now();
    const busy = Math.max(0, now - workMark);
    workMark = now;
    allowedUntil = Math.min(now + PACE_MAX_IDLE_MS,
        Math.max(allowedUntil, now) + busy * throttleFactor);
    const idle = allowedUntil - now;
    if (idle >= PACE_MIN_SLEEP_MS) {
        let wake;
        const changed = new Promise((resolve) => {
            wake = resolve;
            jobChangeWaiters.add(wake);
        });
        try {
            await Promise.race([
                new Promise((resolve) => setTimeout(resolve, idle)),
                changed,
            ]);
        } finally {
            jobChangeWaiters.delete(wake);
        }
    } else {
        await nextTick();
    }
    workMark = Math.max(workMark, performance.now());
    return undefined;
}

const mem = () => new Uint8Array(eng.memory.buffer);
// Exact board identity for the warm-start caches: one fixed-length string of
// all 144 cell bytes, so two different boards can never share a key.
const boardKey = (board) => String.fromCharCode(...board);
// `k` is WASM's deterministic ascending-representative enumeration index. It
// remains attached to a row when collectResults() sorts rows for display, and
// unlike representative-cell modulo it balances root counts across the pool.
const owns = (move) => laneOwnsRoot(move.k, LANE, LANES);
const ownedMoves = (moves) => moves.filter(owns);
const ownedComplete = (moves) => ownedMoves(moves).every((move) => move.exact);
const childRemaining = (move) => remainingAfterMove(eng.getRemaining(), move);

self.onmessage = (event) => {
    const msg = event.data;
    if (msg.type === "analyze") {
        job = msg;
        // Absent resourcePercent (older UI, tools, tests) means full speed.
        setResourcePercent(msg.resourcePercent ?? 100,
            msg.gpuResourcePercent ?? msg.resourcePercent ?? 100);
        caretakerStopJob = null;
        thresholdPlan = null;
        jobVersion++;
        for (const wake of jobChangeWaiters) wake();
        jobChangeWaiters.clear();
        if (kickWaiter) {
            kickWaiter();
            kickWaiter = null;
        }
    } else if (msg.type === "throttle") {
        // Live resource-utilization change from the settings dialog; applies to
        // the running analysis without dropping its progress. Wake any pacing
        // sleep so a whisper-mode multi-second idle re-paces immediately —
        // the woken stage re-checks staleness and simply continues.
        setResourcePercent(msg.percent ?? 100, msg.gpuPercent ?? msg.percent ?? 100);
        for (const wake of jobChangeWaiters) wake();
        jobChangeWaiters.clear();
    } else if (msg.type === "merge" && eng && job && msg.id === job.id) {
        // Share only replayable constructive lines and independently proven
        // flags. seedLine validates every move inside WASM before accepting
        // it, so a stale or malformed peer result cannot corrupt this lane.
        const before = eng.getResultVersion();
        for (const seed of msg.seeds ?? []) {
            if (!Array.isArray(seed.line) || seed.line.length === 0 || seed.line.length > 80) continue;
            mem().set(Uint8Array.from(seed.line), IO);
            const final = eng.seedLine(seed.line.length);
            if (seed.exact && final === seed.score) {
                eng.seedExactByCell(seed.line[0], seed.score);
            }
            // The merged lower bound is the maximum of sound peer proofs. It
            // is applied after the line so it can never cross the local
            // replayable upper bound; WASM keeps it monotone and interval-safe.
            if (Number.isInteger(seed.lower) && seed.lower > 0) {
                eng.seedRootLowerByCell(seed.cell ?? seed.line[0], seed.lower);
            }
        }
        // The pool already holds these peer values: they are no proof edge of
        // this lane. A local change that was still unposted keeps its edge.
        if (before === postedVersion) postedVersion = eng.getResultVersion();
    } else if (msg.type === "stop" && job && msg.id === job.id) {
        // A user-configured limit (first zero, time, position count) ended
        // this analysis. The pool has already emitted the terminal snapshot,
        // so drop the job like a position change: every stage aborts at its
        // next staleness check and the lane sleeps until the next analyze.
        job = null;
        caretakerStopJob = null;
        thresholdPlan = null;
        eng?.thresholdCancel();
        jobVersion++;
        for (const wake of jobChangeWaiters) wake();
        jobChangeWaiters.clear();
    } else if (msg.type === "stop-caretaker" && job && msg.id === job.id) {
        // Every CPU-only peer has reached a terminal snapshot. A lane-zero
        // GPU playout loop cannot turn their unresolved positive bounds into
        // proofs, so let the pool settle instead of reporting fictitious
        // perpetual work.
        caretakerStopJob = msg.id;
    } else if (msg.type === "threshold-plan" && job && msg.id === job.id) {
        thresholdPlan = {
            id: msg.id,
            epoch: msg.epoch,
            target: msg.target,
            roots: Array.isArray(msg.roots) ? msg.roots.slice() : [],
            round: -1,
            tasks: null,
        };
    } else if (msg.type === "threshold-frontier" && thresholdPlan &&
        msg.id === thresholdPlan.id && msg.epoch === thresholdPlan.epoch &&
        msg.target === thresholdPlan.target) {
        eng?.thresholdCancel();
        thresholdPlan = {
            ...thresholdPlan,
            round: msg.round,
            tasks: Array.isArray(msg.tasks) ? msg.tasks.map((task) => ({
                rootCell: task.rootCell,
                prefix: Array.isArray(task.prefix) ? task.prefix.slice() : [],
                lane: task.lane,
            })) : [],
        };
    } else if (msg.type === "threshold-cancel" && thresholdPlan &&
        msg.id === thresholdPlan.id && msg.epoch === thresholdPlan.epoch) {
        thresholdPlan = null;
        eng?.thresholdCancel();
    } else if (msg.type === "threshold-root-bound" && eng && job && msg.id === job.id) {
        // A pool certificate for root A is independent of a live threshold
        // search for root B. Cancelling here destroyed unrelated distributed
        // work whenever one row completed ahead of its peers.
        eng.seedRootLowerByCell(msg.rootCell, msg.lower);
    }
};

// --- result collection -------------------------------------------------------

// parses the collect() snapshot — layout documented in asm/engine.ts
function collectResults() {
    const len = eng.collect();
    const bytes = mem().slice(IO, IO + len);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    const rootCount = view.getUint32(0, true);
    const nodes = view.getUint32(4, true) + view.getUint32(8, true) * 2 ** 32;
    const depth = view.getUint32(12, true);
    const width = view.getUint32(16, true);
    const remaining = view.getUint32(20, true);

    const moves = [];
    let at = 24;
    for (let k = 0; k < rootCount; k++) {
        const cell = bytes[at];
        moves.push({
            k, // enumeration index — the id WASM calls (playoutRoot, exact…) expect
            cell,
            x: Math.floor(cell / SIZE),
            y: cell % SIZE,
            color: bytes[at + 1],
            size: bytes[at + 2],
            exact: bytes[at + 3] !== 0,
            score: view.getInt32(at + 4, true),
            lower: eng.getRootLower(k),
        });
        at += 8;
    }
    for (let k = 0; k < rootCount; k++) {
        const n = bytes[at++];
        moves[k].cells = Array.from(bytes.slice(at, at + n), (c) => [Math.floor(c / SIZE), c % SIZE]);
        at += n;
    }
    for (let k = 0; k < rootCount; k++) {
        const n = bytes[at++];
        moves[k].line = Array.from(bytes.slice(at, at + n));
        at += n;
    }

    // Optional accounting footer. Keeping it after the variable-length move
    // data preserves compatibility with scalar/older engine binaries.
    const cpu = {
        positions: nodes,
        beamPositions: nodes,
        exactPositions: 0,
        playoutPositions: 0,
        playouts: 0,
        simd: false,
        compact: LANE > 0,
    };
    if (bytes.length >= at + 40 && view.getUint32(at, true) === 0x32544154) {
        const flags = view.getUint32(at + 4, true);
        const u64 = (offset) => view.getUint32(offset, true) +
            view.getUint32(offset + 4, true) * 2 ** 32;
        cpu.beamPositions = u64(at + 8);
        cpu.exactPositions = u64(at + 16);
        cpu.playoutPositions = u64(at + 24);
        cpu.playouts = u64(at + 32);
        cpu.positions = cpu.beamPositions + cpu.exactPositions + cpu.playoutPositions;
        cpu.simd = (flags & 1) !== 0;
        cpu.compact = (flags & 2) !== 0;
    }

    // chess-engine ordering: best score first, then bigger groups
    moves.sort((a, b) => a.score - b.score || b.size - a.size || a.cell - b.cell);

    return { moves, nodes: cpu.positions, depth, width, remaining, cpu };
}

// --- analysis ----------------------------------------------------------------

async function analyze(myJob, isStale) {
    const t0 = performance.now();
    workMark = t0; // pace from real analysis start, not the queued message time
    let lastPost = 0;
    let latestGpuMoves = [];
    // Even a satellite whose first-move roots finish early is useful to a
    // clicked child: it would own some of that child's second moves. Keep all
    // lanes alive through the bounded virtual-child audit below.
    let virtualChildAuditComplete = false;
    const key = boardKey(myJob.board);
    // Batches submitted by the replaced position still update lifetime
    // counters when they complete. Let this position start its CPU baseline
    // immediately, but hold its GPU counter baseline until those old bounded
    // dispatches drain. Until then posts report zero new GPU work.
    const inheritedGpu = pendingGpuBatches.size > 0 ?
        Promise.allSettled([...pendingGpuBatches]) : null;
    let gpuStart = inheritedGpu === null ? (gpu?.getStats?.() ?? {}) : null;
    const gpuBaselineReady = inheritedGpu === null ? Promise.resolve() :
        inheritedGpu.then(() => { // allSettled — disableGpu handles failures
            gpuStart = gpu?.getStats?.() ?? {};
        });

    mem().set(myJob.board, IO);
    eng.setBoard();
    postedVersion = -1;
    // Capture the exact one-ply relation before any search mutates IO. It is
    // the proof boundary for carrying an exact parent result into the next
    // displayed position; replaying a legal suffix alone proves only an upper
    // bound on an unrelated board.
    const analysisChildKeys = new Map();
    for (const root of collectResults().moves) {
        if (eng.childToIO(root.k) === 1) {
            analysisChildKeys.set(root.cell, boardKey(mem().subarray(IO, IO + SIZE * SIZE)));
        }
    }
    seedFromMemory(key, analysisChildKeys);

    const post = (settled) => {
        const version = eng.getResultVersion();
        const edge = version !== postedVersion;
        const { moves, nodes, depth, width, remaining, cpu } = collectResults();
        latestGpuMoves = moves;
        // Coalesce to the shared cadence at the source. Several stages post
        // per completed pass/task; on a warm cache those complete in
        // microseconds and sixteen lanes posting per iteration can flood the
        // main thread with tens of thousands of messages per second — enough
        // to starve clicks and the next analyze indefinitely. A suppressed
        // snapshot is never lost: every stage posts again within the interval
        // and the terminal (settled) snapshot always goes through. So does a
        // proof edge: a snapshot carrying a new local score, bound or exact
        // flag is posted at once and merged immediately by the pool, so the
        // first zero and the last proof are observed without limiter delay.
        if (settled !== true && !edge && performance.now() - lastPost < POST_INTERVAL_MS) {
            return moves;
        }
        const proof = summarizePositionProof(moves, (move) => move.lower, remaining);
        const elapsed = performance.now() - t0;
        const rawGpu = gpu?.getStats?.() ?? {};
        const gpuBaseline = gpuStart ?? rawGpu;
        const gpuPositions = Math.max(0,
            (rawGpu.positionsProcessed ?? 0) - (gpuBaseline.positionsProcessed ?? 0) +
            (rawGpu.evaluationBoardsGpu ?? 0) - (gpuBaseline.evaluationBoardsGpu ?? 0));
        const gpuPlayouts = Math.max(0,
            (rawGpu.playoutsCompleted ?? 0) - (gpuBaseline.playoutsCompleted ?? 0));
        const gpuBatches = Math.max(0,
            (rawGpu.dispatchesCompleted ?? 0) - (gpuBaseline.dispatchesCompleted ?? 0) +
            (rawGpu.evaluationDispatches ?? 0) - (gpuBaseline.evaluationDispatches ?? 0));
        // Wall-activity counters are interval unions, so overlapping striped
        // dispatches count once. Summed timestamp-query durations are useful
        // diagnostics but can be 2-3x wall time on a pooled discrete GPU and
        // must not be displayed as duty time or used as its throughput base.
        const gpuActiveMs = Math.max(0,
            ((rawGpu.dispatchWallMs ?? rawGpu.gpuTimeMs) ?? 0) -
            ((gpuBaseline.dispatchWallMs ?? gpuBaseline.gpuTimeMs) ?? 0) +
            ((rawGpu.evaluationWallMs ?? rawGpu.evaluationGpuTimeMs) ?? 0) -
            ((gpuBaseline.evaluationWallMs ?? gpuBaseline.evaluationGpuTimeMs) ?? 0));
        const gpuStats = {
            positions: gpuPositions,
            pps: gpuPositions / Math.max(1, gpuActiveMs) * 1000,
            playouts: gpuPlayouts,
            batches: gpuBatches,
            activeMs: gpuActiveMs,
            profile: rawGpu.profile ?? null,
            adapter: gpu?.getCapabilities?.().adapter ?? null,
        };

        // remember this position for warm starts (LRU refresh on re-insert)
        resultCache.delete(key);
        resultCache.set(key, moves);
        if (resultCache.size > CACHE_MAX) {
            resultCache.delete(resultCache.keys().next().value);
        }
        prevAnalysis = { key, moves, childKeys: analysisChildKeys };

        self.postMessage({
            type: "result",
            id: myJob.id,
            remaining,
            moves,
            edge,
            stats: {
                nodes,
                depth,
                width,
                elapsed,
                nps: nodes / Math.max(1, elapsed) * 1000,
                gpu: gpuState,
                settled: settled === true,
                lane: LANE,
                lanes: LANES,
                totalPositions: nodes + gpuStats.positions,
                cpu: {
                    workers: 1,
                    positions: cpu.positions,
                    pps: cpu.positions / Math.max(1, elapsed) * 1000,
                    beamPositions: cpu.beamPositions,
                    exactPositions: cpu.exactPositions,
                    playoutPositions: cpu.playoutPositions,
                    playouts: cpu.playouts,
                    simd: cpu.simd,
                    compact: cpu.compact,
                },
                gpuStats,
                positionLower: proof.positionLower,
                positionUpper: proof.positionUpper,
                positionExact: proof.positionExact,
                allMovesExact: proof.allMovesExact,
                // `optimal` certifies the position value while the worker
                // keeps auditing alternatives; `proven` retains its stronger
                // historical meaning that every move row is exact.
                state: analysisState(proof, settled === true),
            },
        });
        lastPost = performance.now();
        postedVersion = version;
        return moves;
    };

    const postIfDue = () => {
        if (performance.now() - lastPost > POST_INTERVAL_MS ||
            eng.getResultVersion() !== postedVersion) post(false);
    };

    // 1. greedy baselines are already in (setBoard), show them immediately
    if (collectResults().moves.length === 0) {
        post(true); // terminal position: exact by itself, nothing to analyze
        return;
    }
    let moves = post(false);

    let seedBase = laneSeed(1, LANE, 0);
    let gpuSeedBase = laneSeed(0x47505531 ^ (Number(myJob.id) || 0), LANE, 2);
    let gpuPumpEnabled = false;
    let gpuPumpFallback = 512;
    const gpuSamplesFor = (snapshot, fallback) => gpu?.recommendPlayouts?.(
        snapshot.filter((move) => !move.exact).length) ?? fallback;

    // Keep up to GPU_PIPELINE_BATCHES logical batches (each internally striped
    // over the GPU resource slots) continuously queued.  Batch preparation and
    // replay verification execute only at ordinary JavaScript task boundaries,
    // never concurrently with a WASM call.  The GPU owns copies of its boards
    // after submission, so the CPU remains free to advance beam/exact chunks
    // in the meantime.
    const launchGpuBatch = () => {
        // The device executes batches in parallel with this thread, so pacing
        // the JS loop cannot bound it — with two batches pipelined the GPU
        // stays saturated straight through any CPU-side idle. While throttled
        // the pipeline narrows to one batch and every submission waits for the
        // device-time gate set when the previous batch settled.
        const depth = gpuThrottleFactor > 0 ? 1 : GPU_PIPELINE_BATCHES;
        if (pendingGpuBatches.size >= depth || gpuState !== "on") return false;
        if (gpuThrottleFactor > 0 && performance.now() < gpuAllowedAt) return false;
        const snapshot = latestGpuMoves;
        if (!gpuPumpEnabled || isStale() || !snapshot.some((move) => !move.exact)) return false;
        const samples = gpuSamplesFor(snapshot, gpuPumpFallback);
        const seed = gpuSeedBase;
        gpuSeedBase = (gpuSeedBase + samples) >>> 0;
        const submittedAt = performance.now();
        const activeBefore = gpuActiveWallOf(gpu?.getStats?.());
        let pending;
        pending = gpuRound(snapshot, samples, seed, isStale)
            .catch(() => disableGpu())
            .then(() => {
                // A verified playout may have completed a root. Refresh the
                // next batch before requeueing so proved rows consume no more
                // device time. collectResults() is a synchronous WASM call at
                // this task boundary, so it cannot race a beam/exact step.
                if (!isStale() && eng) latestGpuMoves = collectResults().moves;
            })
            .finally(() => {
                // Gate the next submission by this batch's device-active time:
                // idle = active × factor holds the device at the same target
                // utilization as the CPU slices, measured per batch, so it
                // self-calibrates across integrated and discrete GPUs. The JS
                // round trip must NOT be the base — it adds queue wait and
                // replay-verification turnaround that dominates small mid-game
                // batches and starved the device at a few percent duty behind
                // a paced CPU. Wall time remains the fallback for devices with
                // no activity counters. A stale settle must not gate the next
                // position's fresh pump.
                if (gpuThrottleFactor > 0 && !isStale()) {
                    const wallMs = performance.now() - submittedAt;
                    const activeMs = Math.max(0,
                        gpuActiveWallOf(gpu?.getStats?.()) - activeBefore);
                    const paceBase = activeMs > 0 ? Math.min(activeMs, wallMs) : wallMs;
                    gpuAllowedAt = performance.now() + Math.min(GPU_PACE_MAX_IDLE_MS,
                        paceBase * gpuThrottleFactor);
                }
                pendingGpuBatches.delete(pending);
                if (gpuPumpEnabled && !isStale() && gpuState === "on" &&
                    latestGpuMoves.some((move) => !move.exact)) {
                    // Use a macrotask rather than an unbounded microtask
                    // chain: position-change messages stay promptly
                    // preemptive even with a mock/driver that resolves a
                    // batch immediately. fillGpuPipeline re-arms itself when
                    // the submission is still gated.
                    void nextTick().then(() => fillGpuPipeline());
                }
            });
        pendingGpuBatches.add(pending);
        return true;
    };
    // The pump's liveness must never hang on a single settle-chain callback:
    // one refill that lands a hair before the gate (timer truncation), meets
    // a transiently all-exact snapshot, or races a gate reset by a live
    // throttle change used to kill the GPU for the rest of the analysis.
    // While the pump is enabled with work left but nothing in flight, one
    // dedicated timer re-checks at a bounded cadence until a batch launches.
    let gpuRefillTimer = null;
    const scheduleGpuRefill = () => {
        if (gpuRefillTimer !== null) return;
        const wait = Math.min(300, Math.max(1, gpuAllowedAt - performance.now() + 2));
        gpuRefillTimer = setTimeout(() => {
            gpuRefillTimer = null;
            if (gpuPumpEnabled && !isStale() && gpuState === "on") fillGpuPipeline();
        }, wait);
    };
    const fillGpuPipeline = () => {
        let launched = false;
        while (launchGpuBatch()) launched = true;
        if (!launched && gpuPumpEnabled && gpuState === "on" &&
            pendingGpuBatches.size === 0 && !isStale() &&
            latestGpuMoves.some((move) => !move.exact)) {
            scheduleGpuRefill();
        }
        return launched;
    };
    const startGpuPump = (fallback = gpuPumpFallback) => {
        gpuPumpFallback = fallback;
        gpuPumpEnabled = true;
        return fillGpuPipeline();
    };
    const stopGpuPump = () => {
        gpuPumpEnabled = false;
        if (gpuRefillTimer !== null) {
            clearTimeout(gpuRefillTimer);
            gpuRefillTimer = null;
        }
    };
    const drainGpu = async () => {
        if (pendingGpuBatches.size === 0) {
            // Nothing in flight because the throttled pump is gated. Idle up
            // to one post interval (racing a position change) instead of
            // letting the caller's loop hot-spin against the gate.
            const wait = Math.min(gpuAllowedAt - performance.now(), POST_INTERVAL_MS);
            if (wait < PACE_MIN_SLEEP_MS) return;
            let wakeJobChange;
            const changed = new Promise((resolve) => {
                wakeJobChange = resolve;
                jobChangeWaiters.add(resolve);
            });
            if (isStale()) wakeJobChange();
            try {
                await Promise.race([
                    new Promise((resolve) => setTimeout(resolve, wait)),
                    changed,
                ]);
            } finally {
                jobChangeWaiters.delete(wakeJobChange);
            }
            return;
        }
        // resolve when ANY in-flight batch settles; failures are handled by
        // the batch's own catch, so the race result itself is irrelevant
        const pending = Promise.race([...pendingGpuBatches]).then(() => {}, () => {});
        let wakeJobChange;
        const changed = new Promise((resolve) => {
            wakeJobChange = resolve;
            jobChangeWaiters.add(resolve);
        });
        if (isStale()) wakeJobChange();
        try {
            await Promise.race([pending, changed]);
        } finally {
            jobChangeWaiters.delete(wakeJobChange);
        }
    };

    // CPU root ownership is disjoint, but WebGPU can cheaply sample every
    // root.  Lane zero therefore remains as a GPU caretaker after its own CPU
    // roots finish, consuming replay-validated proof/line seeds broadcast by
    // the pool until the global table is exact.  This is the case that used to
    // leave the GPU idle after roughly one second in a multi-lane analysis.
    const coordinatedProofPending = (snapshot) => {
        const proof = summarizePositionProof(snapshot, (move) => move.lower);
        return proof.positionUpper > 0 && !proof.positionExact &&
            snapshot.some((move) => !move.exact &&
                move.lower < proof.positionUpper &&
                childRemaining(move) <= EXACT_TRY_REMAINING);
    };

    const finishLaneIfComplete = async (snapshot) => {
        if (!ownedComplete(snapshot)) return false;
        if (!virtualChildAuditComplete) return false;
        if (coordinatedProofPending(snapshot)) {
            // The pool may assign this otherwise-idle lane a fixed-prefix
            // certificate from another lane's root. Returning here would make
            // complete cross-lane coverage impossible.
            return false;
        }
        if (caretakerStopJob === myJob.id) {
            stopGpuPump();
            post(true);
            return true;
        }
        if (caretakerProofCandidates(snapshot, { lane: LANE, owns,
            childRemainingOf: childRemaining, gate: EXACT_TRY_REMAINING }).length > 0) {
            // Unproven in-band satellite roots: stay alive so the exact
            // ladder adopts them on this lane's full value memo — a lite
            // satellite can thrash for minutes on a child it proves in
            // seconds. The pool merges any lane's proof and re-seeds the
            // stuck owner.
            return false;
        }
        if (!shouldGpuCaretake(snapshot, LANE, gpuState)) {
            stopGpuPump();
            post(true);
            return true;
        }

        await gpuBaselineReady;
        if (isStale()) { stopGpuPump(); return true; }
        latestGpuMoves = snapshot;
        startGpuPump(1024);
        for (;;) {
            if (isStale()) { stopGpuPump(); return true; }
            if (caretakerStopJob === myJob.id) {
                stopGpuPump();
                post(true);
                return true;
            }
            fillGpuPipeline();
            await drainGpu();
            await pace();
            if (isStale()) { stopGpuPump(); return true; }

            let current = collectResults().moves;
            latestGpuMoves = current;
            if (current.every((move) => move.exact) || gpuState !== "on") {
                stopGpuPump();
                post(true);
                return true;
            }
            if (performance.now() - lastPost > POST_INTERVAL_MS) current = post(false);
            latestGpuMoves = current;
        }
    };

    // The child position gives every possible second move an independent
    // greedy baseline. Lift that cheap table into each owned parent root now,
    // instead of forcing a difficult alternative to wait for a max-width beam
    // before discovering the same two-ply tactic after the user clicks it.
    for (const move of moves) {
        if (isStale()) return;
        if (move.exact || !owns(move)) continue;
        eng.probeRootChildTable(move.k);
        if ((move.k & 7) === 7) await pace();
    }
    moves = post(false);

    // Clear-seek share after a heuristic stage: give the position search
    // `budget` expansions and, once the position value is decided, transplant
    // the best lines to the other rows. Budgets follow the cost of the stage
    // just run (SEEK_STAGE_SHARE), so neither search family can starve the
    // other: the beam schedule costs at most 1.5 times its own work, the
    // search at most three times.
    const seek = createClearSeek(isStale, postIfDue);
    const seekStage = async (budget, tier) => {
        for (let pass = 0; pass < 2; pass++) {
            const transplanted = await seek.transplant(moves, tier);
            if (isStale()) return;
            if (transplanted) moves = transplanted;
            if (pass === 1 || budget <= 0) break;
            const searched = await seek.position(moves, budget);
            if (isStale()) return;
            if (!searched) break;
            moves = searched;
        }
        moves = post(false);
    };
    // GPU-only settings keep the CPU to baselines and replay validation.
    if (CPU_ALLOWED || gpuState !== "on") await seekStage(0, 0);
    if (isStale()) return;

    if (await finishLaneIfComplete(moves)) return;

    // GPU-only mode (settings "Use CPU" off or CPU share 0): the greedy
    // baselines and child tables above are the whole CPU contribution — all
    // sustained search is the replay-validated GPU playout pump. When WebGPU
    // is unavailable or fails, fall through to the normal CPU schedule so
    // analysis always runs.
    if (!CPU_ALLOWED && gpuState === "on") {
        await gpuBaselineReady;
        if (isStale()) return;
        latestGpuMoves = moves;
        startGpuPump(1024);
        for (;;) {
            if (isStale()) { stopGpuPump(); return; }
            fillGpuPipeline();
            await drainGpu();
            await pace();
            if (isStale()) { stopGpuPump(); return; }

            let current = collectResults().moves;
            latestGpuMoves = current;
            if (current.every((move) => move.exact) || gpuState !== "on") {
                stopGpuPump();
                post(true);
                return;
            }
            if (performance.now() - lastPost > POST_INTERVAL_MS) current = post(false);
            latestGpuMoves = current;
        }
    }

    // GPU-only settings meeting a missing or failed device land on the CPU
    // schedule below as the safety net. Carry the user's GPU share onto it
    // instead of running the single fallback lane flat out.
    if (!CPU_ALLOWED && gpuState !== "on" && throttleFactor <= 0) {
        throttleFactor = gpuThrottleFactor;
    }

    // Race short, contact-guided searches. Lanes take disjoint seeds,
    // then share replayed clears through the usual pool merge. Once the
    // position is solved, concentrate on individual unresolved rows.
    let contactTurn = 0;
    const contactSearch = async (attempts) => {
        const slot = eng.CS_SLOTS.value - 1; // also used by transplant, never live across a yield
        const mode = eng.CS_MODE_RANDOM.value | eng.CS_MODE_NO_TABU.value |
            eng.CS_MODE_CONTACT.value;
        const end = contactTurn + attempts;
        while (contactTurn < end && !isStale()) {
            const cleared = moves.some((move) => move.score === 0);
            const open = moves.filter((move) => !move.exact && move.lower === 0);
            if (!open.length) break;
            for (let i = 0; i < 32 && contactTurn < end; i++) {
                const turn = contactTurn++;
                const attempt = turn * LANES + LANE;
                const scope = cleared ? open[(turn + LANE) % open.length].k : eng.CS_SCOPE_WHOLE.value;
                const seed = attempt + 1 + SEEK_SEED * 7919;
                let result = eng.csBegin(slot, scope, -1, 0, (seed << 8) | mode);
                if (result === -1) result = eng.csStep(slot, CONTACT_TRIAL_BUDGET);
                if (result >= 0) break;
            }
            eng.csCancel(slot);
            moves = post(false);
            if (moves.some((move) => move.score === 0)) await seekStage(0, 0);
            if (!isStale()) await pace();
        }
    };

    // 3. quick CPU playout round: 32 playouts per root move
    for (let k = 0; k < moves.length; k++) {
        if (isStale()) return;
        const move = moves.find((candidate) => candidate.k === k);
        if (!move || move.exact || !owns(move)) continue;
        eng.playoutRoot(k, 32, seedBase);
        eng.playoutRootSoft(k, 32 / SOFT_PLAYOUT_DIVISOR, seedBase);
        seedBase += 32;
        if (k % 8 === 7) {
            postIfDue();
            await pace();
        }
    }
    moves = post(false);
    if (await finishLaneIfComplete(moves)) return;
    await seekStage(SEEK_MIN_BURST, 0);
    if (isStale()) return;
    if (await finishLaneIfComplete(moves)) return;

    await gpuBaselineReady;
    if (isStale()) return;

    // GPU-ranked second-ply portfolio. Feature scores are heuristic only;
    // selected candidates are completed and replay-validated by WASM before
    // they can update a root result.
    seedBase = await gpuBeamAssist(moves, seedBase, isStale);
    if (isStale()) return;
    moves = post(false);
    if (await finishLaneIfComplete(moves)) return;

    // From here until a stale job, a failed GPU, settlement or a complete
    // proof, completed batches immediately enqueue their successor.  This
    // spans beam passes, proof portfolios and exact-only quanta instead of
    // tying GPU duty cycle to the much slower outer CPU stages.
    startGpuPump(512);

    // 5. deterministic widening beam passes — always the full ladder, even
    // when a clear shows up early: the other top moves still need refining
    for (const width of WIDEN_WIDTHS) {
        const beamStart = collectResults().nodes;
        eng.beamBeginPartition(width, 0, LANE, LANES);
        for (;;) {
            if (isStale()) return;
            if (eng.beamStep(CHUNK) === 1) break;
            postIfDue();
            await pace();
        }
        if (isStale()) return;
        moves = post(false);
        if (await finishLaneIfComplete(moves)) return;

        await seekStage(Math.min(SEEK_MAX_BURST, Math.max(SEEK_MIN_BURST,
            Math.floor((collectResults().nodes - beamStart) * SEEK_STAGE_SHARE))),
            width >= 512 ? 1 : 0);
        if (isStale()) return;
        if (await finishLaneIfComplete(moves)) return;

        // Keep the quick playout and narrow beam paths available on
        // every lane. Once a zero lands or the first two beams miss,
        // satellites try independent orders while the primary widens.
        if (LANE > 0 && contactTurn === 0 && eng.getRemaining() > EXACT_TRY_REMAINING &&
            (width >= 32 || moves.some((move) => move.score === 0))) {
            await contactSearch(CONTACT_EARLY_TRIALS);
            if (isStale()) return;
        }

        // Every normal beam shares the tuned fragmentation heuristic. Near
        // the end, add a bounded orthogonal member before the widest default
        // pass: it keeps only progress + proved-permanent penalties, rescuing
        // solutions that must look temporarily fragmented for a move or two.
        if (width === 512) {
            const candidates = moves.filter((m) => owns(m) && !m.exact &&
                childRemaining(m) <= CLEAR_PORTFOLIO_REMAINING &&
                m.score <= CLEAR_PORTFOLIO_SCORE &&
                eng.getRootLower(m.k) === 0).slice(0, CLEAR_PORTFOLIO_ROOTS);
            for (const candidate of candidates) {
                if (isStale()) return;
                eng.beamBeginRootPermanent(candidate.k, CLEAR_PORTFOLIO_WIDTH);
                for (;;) {
                    if (isStale()) return;
                    if (eng.beamStep(CHUNK) === 1) break;
                    postIfDue();
                    await pace();
                }
                moves = post(false);
                if (ownedComplete(moves)) break;
            }
            if (await finishLaneIfComplete(moves)) return;
        }
    }

    // Rows still open once the position value is decided: transplant every
    // known line at growing repair budgets, then search below all open rows
    // together; a new line of any row is a new guide, so transplants follow
    // every change. Rows inside the exact gate are decided here (the search
    // is exhaustive in the limit). Rows above it get `patience` expansions
    // without a new line before the lane returns to the beams.
    let rowStalled = 0;
    let rowPatience = 0;
    const seekRows = async (patience) => {
        rowPatience += patience;
        for (;;) {
            for (let tier = 0; tier < TRANSPLANT_BUDGETS.length; tier++) {
                const transplanted = await seek.transplant(moves, tier);
                if (isStale()) return;
                if (transplanted) moves = post(false);
            }
            const open = seek.rowCandidates(moves);
            if (open.length === 0) return;
            if (rowStalled >= rowPatience && open.some((move) =>
                childRemaining(move) > EXACT_TRY_REMAINING)) return;
            const worked = await seek.rows(moves, SEEK_QUANTUM);
            if (isStale() || worked === false) return;
            if (worked === true) {
                rowStalled += SEEK_QUANTUM;
                moves = collectResults().moves; // peer proofs arrive by message
                postIfDue();
            } else {
                rowStalled = 0;
                rowPatience = ROW_SEEK_STALL;
                moves = worked;
            }
        }
    };
    await seekRows(ROW_SEEK_STALL);
    if (isStale()) return;
    moves = post(false);
    if (await finishLaneIfComplete(moves)) return;

    // Compact children already qualify for the persistent exact ladder below.
    // Do not make them wait behind a potentially billion-node heuristic
    // emulation of the position reached after a click. Larger children still
    // receive the bounded virtual allocation before continuous search.
    if (moves.some((move) => !move.exact &&
        childRemaining(move) > EXACT_TRY_REMAINING)) {
        // Try fresh move orders before committing to the far more
        // expensive virtual-child portfolio on a stalled opening.
        await contactSearch(Math.ceil(CONTACT_STALL_TRIALS / LANES));
        if (isStale()) return;
        if (moves.some((move) => !move.exact && childRemaining(move) > EXACT_TRY_REMAINING)) {
            moves = await runVirtualChildPortfolio(moves, isStale, post, postIfDue);
            if (isStale()) return;
        }
    }
    virtualChildAuditComplete = true;
    moves = post(false);
    if (await finishLaneIfComplete(moves)) return;

    // Full value enumeration is intentionally gated on compact children. On
    // larger boards, give the 16 most promising roots that can still beat the
    // incumbent one fair, bounded B&B turn instead. Easy constructive winners
    // can certify the position without being starved behind a hard positive
    // root; a budget miss is discarded as a proof but any terminal witness survives.
    if (eng.getRemaining() > EXACT_TRY_REMAINING) {
        moves = await runPositionProofPortfolio(moves, isStale, post, postIfDue);
        if (isStale()) return;
        if (await finishLaneIfComplete(moves)) return;
    }

    // 8. continuous investigation — runs until the position changes, every
    // move is PROVEN optimal, or nothing new has been found despite climbing
    // the whole width ladder (settled stop); scores only improve over time
    const coordinatedLadder = createCoordinatedThresholdLadder(isStale, postIfDue);
    const ladder = createExactLadder(isStale);
    let progress = createSearchProgress(
        moves.map((m) => `${m.cell}:${m.score}:${m.exact ? 1 : 0}`).join("|"),
        moves[0].score);
    let globalSeed = laneSeed(1, LANE, 1);
    const lockedAttempts = new Map(); // cell -> private passes already run
    const lockedMaxWidths = new Map(); // cell -> widest private pass already run
    for (let s = 1; ; s++) {
        if (isStale()) return;

        // Peer lanes stream replay-validated proofs in through "merge" while
        // this lane may be deep inside an exact grind whose cycles never
        // reach a post. Re-read the WASM tables every cycle so an externally
        // proven root cancels its redundant local solve within one quantum
        // and a fully proven table stops this lane instead of letting it run
        // hot behind an all-checkmarked display.
        moves = collectResults().moves;

        // Keep the GPU contributing for as long as the analysis runs: the
        // pump normally refills itself from each batch's settle, but this
        // per-cycle nudge (a cheap no-op while a batch is pending or the
        // gate holds) guarantees a long continuous run can never lose the
        // device to a single dropped refill.
        if (gpuPumpEnabled && gpuState === "on") fillGpuPipeline();

        // Clear seek first. Lane zero owns the position search: it decides
        // the position value from below (a zero, else a proof that none
        // exists) with one transposition-shared search over all roots.
        // The pool gives it no coordinated task (pool.js thresholdTaskOwner),
        // so while a plan runs on the other lanes this loop stays on the
        // position search. Every lane then transplants new lines and works
        // on its own rows.
        const positionOpen = !summarizePositionProof(moves, (move) => move.lower).positionExact;
        if (LANE === 0 && positionOpen) {
            const searched = await seek.position(moves, SEEK_QUANTUM);
            if (isStale()) return;
            if (searched) {
                moves = searched;
                await seekRows(ROW_SEEK_STALL);
                if (isStale()) return;
                moves = post(false);
                continue;
            }
            // In one lane the position search replaces the per-root
            // threshold decisions below: same question, same certificates,
            // no prefix splitting. On a board inside the exact gate nothing
            // else can decide the position, so stay on it.
            if (LANES === 1 && moves.every((move) => move.exact ||
                childRemaining(move) <= EXACT_TRY_REMAINING)) {
                postIfDue();
                continue;
            }
        } else if (!positionOpen) {
            // A line found by any later stage or peer lane is a new guide,
            // and rows above the gate get their per-cycle share.
            const before = eng.getResultVersion();
            await seekRows(SEEK_QUANTUM);
            if (isStale()) return;
            if (eng.getResultVersion() !== before) {
                moves = post(false);
                continue;
            }
        }

        const coordinated = LANES === 1 && LANE === 0 && positionOpen
            ? { active: false, changed: false }
            : await coordinatedLadder.advance(moves);
        if (coordinated.active) {
            if (coordinated.changed || performance.now() - lastPost > POST_INTERVAL_MS) {
                moves = post(false);
            }
            continue;
        }

        if (moves.length > 0 && await finishLaneIfComplete(moves)) return;

        // exact-proof ladder: a bounded quantum per cycle, objective first
        if (await ladder.advance(moves)) {
            moves = post(false);
            progress.lastSignature = moves
                .map((m) => `${m.cell}:${m.score}:${m.exact ? 1 : 0}`).join("|");
            progress.maxGlobalFruitless = 0;
            if (moves[0].score < progress.bestScore) {
                progress.bestScore = moves[0].score;
                progress.bestFruitless = 0;
            }
            continue; // re-rank before spending beam time
        }
        if (isStale()) return;

        // Once exact enumeration is active, complete it without interleaving
        // ever-wider heuristic passes. Value solving is context-free: another
        // beam cannot shrink its state space unless it happens to meet the
        // root lower bound, while a width-16384 pass can delay the retained
        // DFS frontier by seconds. The initial playout/beam schedule above has
        // already supplied constructive incumbents; exact chunks still yield
        // between slices, so position changes remain promptly preemptible.
        if (ladder.shouldPrioritize(moves)) {
            postIfDue();
            continue;
        }

        // An owned-complete lane held open only because a coordinated proof
        // may still be assigned has no beam or playout of its own left: its
        // partition heap exhausts instantly and the pass loop degenerates
        // into a hot spin that burns a full core for minutes. Idle at the
        // post cadence instead — frontier tasks, peer proofs and position
        // changes all arrive by message, and every exit condition above is
        // re-checked each beat.
        if (ownedMoves(moves).every((move) => move.exact)) {
            await new Promise((resolve) => setTimeout(resolve, POST_INTERVAL_MS));
            postIfDue();
            continue;
        }

        // Width answers one question: has the best attainable position score
        // improved? Tail-row changes must not hold the top search at width 512.
        const tier = Math.min(WIDTH_TIERS.length - 1, Math.floor(progress.bestFruitless / 4));

        // odd passes lock the whole beam onto one candidate: bigger-group
        // hopefuls first (can a larger group match the best score?), then the
        // unproven displayed moves; even passes search globally, and the noise
        // seed makes every pass explore a different corridor
        let lockedMove = null;
        if (s % 2 === 1) {
            const preferred = lockCandidates(ownedMoves(moves));
            if (tier === WIDTH_TIERS.length - 1) {
                // Before settlement, audit every root that can still beat the
                // incumbent with its own max-width heap. Preserve the normal
                // heuristic order where possible, then cover the tail.
                const uncovered = uncoveredPrivateCandidates(moves, lockedMaxWidths);
                const uncoveredCells = new Set(uncovered.map((m) => m.cell));
                lockedMove = preferred.find((m) => uncoveredCells.has(m.cell)) ??
                    uncovered[0] ??
                    (preferred.length > 0 ? preferred[(s >> 1) % preferred.length] : null);
            } else if (preferred.length > 0) {
                lockedMove = preferred[(s >> 1) % preferred.length];
            }
        }
        let globalWidth = 0;
        const playoutSeed = seedBase;
        if (lockedMove !== null) {
            const move = lockedMove;
            const attempt = lockedAttempts.get(move.cell) ?? 0;
            const privateTier = Math.min(LOCKED_WIDTHS.length - 1, attempt);
            const width = Math.max(LOCKED_WIDTHS[privateTier], WIDTH_TIERS[tier]);
            eng.beamBeginRoot(move.k, width, attempt); // per-root seeds cover every corridor
            lockedAttempts.set(move.cell, attempt + 1);
            lockedMaxWidths.set(move.cell, Math.max(lockedMaxWidths.get(move.cell) ?? 0, width));
        } else {
            globalWidth = WIDTH_TIERS[tier];
            eng.beamBeginPartition(globalWidth, globalSeed++, LANE, LANES);
        }
        for (;;) {
            if (isStale()) return;
            if (eng.beamStep(CHUNK) === 1) break;
            postIfDue();
            await pace();
        }
        moves = post(false);

        // playout refinement, biased to the moves the player actually sees
        if (s % 2 === 0) {
            if (gpuPumpEnabled && gpuState === "on") {
                await cpuSoftPlayoutRound(moves, playoutSeed, isStale);
                if (isStale()) return;
                seedBase = (seedBase + 64) >>> 0;
            } else {
                seedBase = await cpuPlayoutRound(moves, seedBase, isStale);
            }
            if (isStale()) return;
            moves = post(false);
            if (await finishLaneIfComplete(moves)) return;
        }

        // A lane with no ordinal-owned roots can otherwise complete an empty
        // beam/playout cycle without a single task boundary. Yield once so a
        // newly issued cross-root frontier arrives before settlement logic.
        await pace();
        if (isStale()) return;

        // Separate objective progress from whole-list activity. The former
        // widens search; the latter decides whether there is truly nothing
        // left to investigate.
        const sig = moves.map((m) => `${m.cell}:${m.score}:${m.exact ? 1 : 0}`).join("|");
        progress = recordSearchPass(progress, sig, moves[0].score, globalWidth,
            WIDTH_TIERS[WIDTH_TIERS.length - 1]);

        // settled stop: nothing new despite max-width diversified passes, and
        // the board is too large to enumerate — below the proving gate the
        // engine never stops early, proofs always land eventually
        const uncoveredPrivate = uncoveredPrivateCandidates(moves, lockedMaxWidths).length;
        const uncoveredExact = moves.filter((move) => owns(move) && !move.exact &&
            childRemaining(move) <= EXACT_TRY_REMAINING).length;
        if (!coordinatedProofPending(moves) &&
            settlementReady(progress, SETTLE_PASSES, eng.getRemaining(),
            EXACT_REMAINING, uncoveredPrivate + uncoveredExact)) {
            stopGpuPump();
            post(true);
            return;
        }
    }
}

// Reproduce the clicked child's bounded beam allocation without abandoning the
// parent position. All lanes intentionally build the same stable pair list;
// its ordinal assignment is exhaustive, disjoint and balanced even when the
// legal cell representatives cluster badly modulo the lane count.
async function runVirtualChildPortfolio(moves, isStale, post, postIfDue) {
    const parents = moves.filter((move) => childRemaining(move) > EXACT_TRY_REMAINING)
        .sort((a, b) => a.k - b.k);
    const byParent = [];
    const allPairs = [];
    for (const parent of parents) {
        const count = eng.childGroupsToIO(parent.k);
        const reps = mem().slice(IO + 256, IO + 256 + count);
        const sizes = mem().slice(IO + 512, IO + 512 + count);
        const entries = Array.from(reps, (second, index) => ({
            second,
            size: sizes[index],
        }))
            .sort((a, b) => b.size - a.size || a.second - b.second);
        const seconds = entries.map((entry) => {
            const task = {
                cell: parent.cell,
                second: entry.second,
                ordinal: allPairs.length,
            };
            allPairs.push(task);
            return task;
        });
        byParent.push({ cell: parent.cell, seconds });
    }

    // Keep two finite orders: round-robin for the cheap discovery tier, so a
    // wide child cannot delay every other parent's first turn; parent-major
    // for stronger retries, so each virtual child receives the same bounded
    // serial allocation it would receive after its parent is clicked.
    const tasks = roundRobinPrefixTasks(byParent)
        .map((entry) => entry.second)
        .filter((task) => task.ordinal % LANES === LANE);
    const parentTasks = allPairs.filter((task) => task.ordinal % LANES === LANE);

    // A freshly clicked child first gives each of its roots a one-ply greedy
    // table and independent hard/soft playouts, with tabu recomputed after the
    // selected second move. Lift exactly those constructive phases before the
    // more expensive proof/beam portfolio. The arbitrary-prefix WASM entry
    // points keep the original first move in every recorded line.
    let contextTurns = 0;
    for (const task of tasks) {
        if (isStale()) return moves;
        const current = moves.find((move) => move.cell === task.cell);
        if (!current || current.exact || current.lower >= current.score) continue;

        mem().set(Uint8Array.of(task.second), IO);
        eng.probeRootPrefixTable(current.k, 1);
        const prefixSeed = laneSeed(1 + task.ordinal * PREFIX_CONTEXT_PLAYOUTS,
            LANE, 5);
        mem().set(Uint8Array.of(task.second), IO);
        eng.playoutRootPrefix(current.k, 1, PREFIX_CONTEXT_PLAYOUTS, prefixSeed);
        mem().set(Uint8Array.of(task.second), IO);
        eng.playoutRootPrefixSoft(
            current.k, 1, PREFIX_CONTEXT_SOFT_PLAYOUTS, prefixSeed);
        contextTurns++;
        if ((contextTurns & 7) === 0) {
            moves = collectResults().moves;
            postIfDue();
            await pace();
        }
    }
    moves = post(false);

    // The clicked child gives every second move an independent bounded proof
    // turn. Reproduce that allocation first, in fair geometric budget tiers,
    // targeting the parent's sound lower bound. A target witness is enough to
    // prove the parent; a miss proves nothing and cannot poison later work.
    for (let tier = 0; tier < VIRTUAL_CHILD_PROOF_BUDGETS.length; tier++) {
        const budget = VIRTUAL_CHILD_PROOF_BUDGETS[tier];
        // Rotate parents at every tier. A strong retry is precisely where a
        // later parent used to wait behind every second move of earlier
        // parents, even though the same row solved almost immediately after
        // it was clicked. Diagonal order gives every visible parent one
        // comparable post-click turn before any parent receives a second.
        const tierTasks = tasks;
        for (const task of tierTasks) {
            if (isStale()) return moves;
            const current = moves.find((move) => move.cell === task.cell);
            if (!current || current.exact || current.lower >= current.score) continue;
            const target = current.lower;
            if (eng.exactBeginRootChildSeek(
                current.k, task.second, budget, target) !== 1) continue;

            let result = -1;
            while (result === -1) {
                if (isStale()) return moves;
                result = eng.exactStep(EXACT_CHUNK);
                postIfDue();
                await pace();
            }
            // Matching no-witness commits only cancel the live prefix; a real
            // target hit prepends both moves and may meet ROOT_LOWER exactly.
            eng.exactCommitRootChild(current.k, task.second);
            const currentMoves = collectResults().moves;
            const updated = currentMoves.find((move) => move.cell === task.cell);
            if (updated && (updated.exact || updated.score < current.score)) {
                moves = post(false);
            } else {
                moves = currentMoves;
                postIfDue();
            }
        }
        moves = post(false);

        // After the cheap 100k pass, descend one more ply before spending the
        // 1M retry and all wide second-move beams. This mirrors what happens
        // when the player enters a child: its newly exposed roots receive a
        // fair turn promptly. Keeping the receding-horizon audit behind every
        // expensive second-ply retry was the remaining source of the supplied
        // FA/DC parent-versus-click latency inversion.
        if (tier === 0) {
            moves = await runNestedPrefixPortfolio(
                moves, parents, isStale, post, postIfDue);
            if (isStale()) return moves;
        }
    }

    for (const [width, seed] of VIRTUAL_CHILD_PASSES) {
        for (const task of parentTasks) {
            if (isStale()) return moves;
            const current = moves.find((move) => move.cell === task.cell);
            if (!current || current.exact || current.lower >= current.score) continue;

            eng.beamBeginRootChild(current.k, task.second, width, seed);
            for (;;) {
                if (isStale()) return moves;
                if (eng.beamStep(CHUNK) === 1) break;
                postIfDue();
                await pace();
            }
            const currentMoves = collectResults().moves;
            const updated = currentMoves.find((move) => move.cell === task.cell);
            if (updated && (updated.exact || updated.score < current.score)) {
                moves = post(false);
            } else {
                moves = currentMoves;
                postIfDue();
            }
        }
        moves = post(false);
    }

    return moves;
}

async function runNestedPrefixPortfolio(moves, parents, isStale, post, postIfDue) {
    const liveCells = new Set(moves
        .filter((move) => !move.exact && move.lower < move.score)
        .map((move) => move.cell));
    const byParent = [];
    let buildTurns = 0;

    // Only rows still unresolved at this frontier need a deeper allocation.
    // Each parent's local ordinals are rebuilt exactly as they are after that
    // parent is clicked, so omitting an already-proved sibling cannot renumber
    // or orphan any of this parent's work.
    for (const parent of parents) {
        if (!liveCells.has(parent.cell)) continue;
        const secondCount = eng.childGroupsToIO(parent.k);
        const secondReps = mem().slice(IO + 256, IO + 256 + secondCount);
        const secondSizes = mem().slice(IO + 512, IO + 512 + secondCount);
        // childGroupsToIO is already in the clicked board's stable root-index
        // order. Do not re-sort these roots by size: runVirtualChildPortfolio
        // sorts only the moves below each root, and that distinction controls
        // both its fair order and its lane ownership.
        const seconds = Array.from(secondReps, (second, index) => ({
            second,
            size: secondSizes[index],
        }));

        const branches = [];
        for (const entry of seconds) {
            if (isStale()) return moves;
            mem().set(Uint8Array.of(entry.second), IO);
            const thirdCount = eng.prefixGroupsToIO(parent.k, 1);
            if (thirdCount < 0) continue;
            const thirdReps = mem().slice(IO + 256, IO + 256 + thirdCount);
            const thirdSizes = mem().slice(IO + 512, IO + 512 + thirdCount);
            const thirds = Array.from(thirdReps, (third, index) => ({
                third,
                size: thirdSizes[index],
            })).sort((a, b) => b.size - a.size || a.third - b.third);
            const tasks = thirds.map(({ third }) => ({
                cell: parent.cell,
                prefix: [entry.second, third],
            }));
            branches.push({
                second: entry.second,
                tasks,
            });
            buildTurns++;
            if ((buildTurns & 7) === 0) await pace();
        }

        // Diagonal order is the parent-side analogue of giving every visible
        // child root one turn. Bound the initial frontier: an exhaustive
        // first×second×third Cartesian portfolio was itself the source of
        // multi-billion-node stalls and merely moved the cliff one ply.
        const parentTasks = mirrorClickedPrefixTasks(
            branches, NESTED_PREFIX_CONTEXTS_PER_PARENT);
        byParent.push({ cell: parent.cell, seconds: parentTasks });
    }

    const fairTasks = roundRobinPrefixTasks(byParent)
        .map((entry) => entry.second)
        .filter((task) => task.postClickOrdinal % LANES === LANE);

    // Discovery phase: one small exact target probe plus two complementary
    // heaps per context. Running the complete mini-portfolio context-by-
    // context lets a decisive third move land immediately instead of waiting
    // behind the same pass for every unrelated triple.
    for (const task of fairTasks) {
        if (isStale()) return moves;
        let current = moves.find((move) => move.cell === task.cell);
        if (!current || current.exact || current.lower >= current.score) continue;

        mem().set(Uint8Array.from(task.prefix), IO);
        const token = eng.exactBeginRootPrefixSeek(
            current.k, task.prefix.length, VIRTUAL_CHILD_PROOF_BUDGETS[0], current.lower);
        if (token !== 0) {
            let result = -1;
            while (result === -1) {
                if (isStale()) return moves;
                result = eng.exactStep(EXACT_CHUNK);
                postIfDue();
                await pace();
            }
            eng.exactCommitRootPrefix(token);
            moves = collectResults().moves;
            current = moves.find((move) => move.cell === task.cell);
        }

        for (const [width, seed] of NESTED_PREFIX_PASSES) {
            if (!current || current.exact || current.lower >= current.score ||
                current.score - current.lower > NESTED_PREFIX_STRONG_GAP) break;
            mem().set(Uint8Array.from(task.prefix), IO);
            if (eng.beamBeginRootPrefix(
                current.k, task.prefix.length, width, seed) !== 1) continue;
            for (;;) {
                if (isStale()) return moves;
                if (eng.beamStep(CHUNK) === 1) break;
                postIfDue();
                await pace();
            }
            moves = collectResults().moves;
            current = moves.find((move) => move.cell === task.cell);
        }
        postIfDue();
    }
    moves = post(false);

    // Strong target probes are a second fair round. By now a beam-resolvable
    // context such as DC→GD→DB has already returned; the 1M-node allocation
    // is retained for exact-only corridors such as FA→AC→DA.
    for (const task of fairTasks) {
        if (isStale()) return moves;
        const current = moves.find((move) => move.cell === task.cell);
        if (!current || current.exact || current.lower >= current.score ||
            current.score - current.lower > NESTED_PREFIX_STRONG_GAP) continue;
        mem().set(Uint8Array.from(task.prefix), IO);
        const token = eng.exactBeginRootPrefixSeek(
            current.k, task.prefix.length, VIRTUAL_CHILD_PROOF_BUDGETS[1], current.lower);
        if (token === 0) continue;
        let result = -1;
        while (result === -1) {
            if (isStale()) return moves;
            result = eng.exactStep(EXACT_CHUNK);
            postIfDue();
            await pace();
        }
        eng.exactCommitRootPrefix(token);
        moves = collectResults().moves;
        postIfDue();
    }
    moves = post(false);
    return moves;
}

// Above the full-enumeration gate, sequential unbounded proof work is a
// starvation trap: a single hard no-clear root can hide easy winning siblings
// indefinitely. Probe the most promising threatening roots once, in tight-
// bound order, yielding between exact chunks. The board-wide cap prevents a
// no-proof opening from delaying ordinary search; its max-width fairness audit
// still covers the remaining roots. Stop as soon as the position bounds meet.
async function runPositionProofPortfolio(moves, isStale, post, postIfDue) {
    const candidates = positionProofCandidates(moves, (move) => move.lower)
        .filter((move) => owns(move) && childRemaining(move) > EXACT_TRY_REMAINING)
        .slice(0, Math.max(1, Math.ceil(POSITION_PROBE_ROOTS / LANES)));
    for (const candidate of candidates) {
        if (isStale()) return moves;
        const current = moves.find((move) => move.cell === candidate.cell);
        if (!current || current.exact) continue;
        const before = summarizePositionProof(moves, (move) => move.lower);
        if (before.positionExact) break;
        if (current.lower >= before.positionUpper) continue;

        eng.exactBeginChild(current.k, POSITION_PROBE_BUDGET);
        let result = -1;
        while (result === -1) {
            if (isStale()) return moves;
            result = eng.exactStep(EXACT_CHUNK);
            postIfDue();
            await pace();
        }

        if (result >= 0) eng.exactMergeChild(current.k);
        else eng.exactCommitChild(current.k); // constructive only; never asserts exactness
        moves = post(false);

        const proof = summarizePositionProof(moves, (move) => move.lower);
        if (proof.positionExact || proof.allMovesExact) break;
    }
    return moves;
}

// moves worth extra attention because the player would rather click a bigger
// group: larger than the best-scoring move's group, score not yet matching
function biggerHopefuls(moves) {
    if (moves.length === 0) return [];
    const best = moves[0].score;
    const bestSize = Math.max(...moves.filter((m) => m.score === best).map((m) => m.size));
    return moves
        .filter((m) => !m.exact && m.score > best && m.size > bestSize)
        .sort((a, b) => b.size - a.size || a.score - b.score)
        .slice(0, 8);
}

// Fast-path root-locked targets: bigger-group hopefuls first, then unproven
// top-five moves and the first positive-score alternative. The latter matches
// the optional UI mode and prevents its sixth displayed row from waiting for
// the late max-tier audit. A separate max-tier audit guarantees tail fairness.
function lockCandidates(moves) {
    const hopefuls = biggerHopefuls(moves);
    const seen = new Set(hopefuls.map((m) => m.cell));
    const top = moves.slice(0, TOP_RANKS).filter((m) => !m.exact && !seen.has(m.cell));
    for (const move of top) seen.add(move.cell);
    const firstPositive = moves.find((m) => m.score > 0 && !m.exact && !seen.has(m.cell));
    return [...hopefuls, ...top, ...(firstPositive ? [firstPositive] : [])];
}

function uncoveredPrivateCandidates(moves, maxWidths) {
    if (moves.length === 0) return [];
    const incumbent = moves[0].score;
    const maxWidth = LOCKED_WIDTHS[LOCKED_WIDTHS.length - 1];
    return moves.filter((m) => {
        if (!owns(m)) return false;
        const lower = eng.getRootLower(m.k);
        const canImprove = lower < incumbent;
        const canAlsoClear = incumbent === 0 && m.score > 0 && lower === 0;
        return !m.exact && (canImprove || canAlsoClear) &&
            (maxWidths.get(m.cell) ?? 0) < maxWidth;
    });
}

// warm start: replay every remembered line that could apply to this position —
// lines cached for this exact board (with their proof flags), plus the
// suffixes of the previous position's lines (after the played move, the rest
// of such a line is a line of THIS position). seedLine() replay-validates
// every candidate inside WASM, so wrong guesses are rejected, never trusted.
// This is what lets a played "0 ★" suggestion keep its clearing line instantly.
function seedFromMemory(key, childKeys) {
    const seeds = [];

    const cached = resultCache.get(key);
    if (cached) {
        for (const m of cached) {
            if (m.line.length > 0) seeds.push({ line: m.line, exact: m.exact, score: m.score });
        }
    }

    if (prevAnalysis && prevAnalysis.key !== key) {
        for (const m of prevAnalysis.moves) {
            if (m.line.length > 1) {
                seeds.push({
                    line: m.line.slice(1),
                    exact: canTransferExactSuffix(prevAnalysis, m, key),
                    score: m.score,
                });
            }
        }
    }

    // Rewind/general transposition reuse: this position may be the parent of
    // a cached board. The analysis already materialized every one-ply child;
    // when a child's board key is known, prepend the creating root move to
    // each cached continuation. seedLine replay-validates the composition.
    // This makes moving backward retain a clearing line instead of only
    // supporting forward suffixes.
    for (const [rootCell, childKey] of childKeys) {
        const childMoves = resultCache.get(childKey);
        if (!childMoves || childMoves.length === 0) continue;
        const childPositionExact = summarizePositionProof(
            childMoves, (move) => move.lower).positionExact;
        for (let rank = 0; rank < childMoves.length; rank++) {
            const child = childMoves[rank];
            if (child.line.length === 0) continue;
            seeds.push({
                line: [rootCell, ...child.line],
                exact: childPositionExact && rank === 0,
                score: child.score,
            });
        }
    }

    for (const seed of seeds) {
        if (seed.line.length > 80) continue;
        mem().set(Uint8Array.from(seed.line), IO);
        const final = eng.seedLine(seed.line.length);
        if (seed.exact && final === seed.score) {
            eng.seedExactByCell(seed.line[0], seed.score);
        }
    }
}

// CPU playout round with rank bias: the displayed top moves and bigger-group
// hopefuls get most samples
async function cpuPlayoutRound(moves, seedBase, isStale) {
    const priority = new Set(biggerHopefuls(moves).map((m) => m.cell));
    for (let rank = 0; rank < moves.length; rank++) {
        if (isStale()) return seedBase;
        if (moves[rank].exact || !owns(moves[rank])) continue;
        const n = rank < 8 || priority.has(moves[rank].cell) ? 48 : 8;
        eng.playoutRoot(moves[rank].k, n, seedBase);
        eng.playoutRootSoft(moves[rank].k, Math.max(1, Math.floor(n / SOFT_PLAYOUT_DIVISOR)), seedBase);
        seedBase += n;
        if (rank % 6 === 5) await pace();
    }
    return seedBase;
}

// GPU batches retain the strong hard-tabu policy. A small CPU supplement
// gives the combined portfolio full action support without displacing any of
// the exploitation samples or changing their seed sequence.
async function cpuSoftPlayoutRound(moves, seedBase, isStale) {
    const priority = new Set(biggerHopefuls(moves).map((m) => m.cell));
    for (let rank = 0; rank < moves.length; rank++) {
        if (isStale()) return;
        if (moves[rank].exact || !owns(moves[rank])) continue;
        const n = rank < 8 || priority.has(moves[rank].cell) ? 8 : 2;
        eng.playoutRootSoft(moves[rank].k, n, seedBase);
        if (rank % 6 === 5) await pace();
    }
}

async function gpuBeamAssist(moves, seedBase, isStale) {
    if (!gpu || gpuState !== "on" || typeof gpu.evaluateBoards !== "function") return seedBase;

    const candidates = [];
    for (const root of moves) {
        if (root.exact || candidates.length >= GPU_BEAM_ASSIST_MAX_BOARDS) continue;
        const count = eng.childGroupsToIO(root.k);
        const seconds = Array.from(mem().slice(IO + 256, IO + 256 + count));
        for (const second of seconds) {
            if (candidates.length >= GPU_BEAM_ASSIST_MAX_BOARDS) break;
            if (eng.grandchildToIO(root.k, second) !== 1) continue;
            candidates.push({
                root,
                second,
                board: mem().slice(IO, IO + SIZE * SIZE),
            });
        }
    }
    if (candidates.length === 0) return seedBase;

    const features = await gpu.evaluateBoards(candidates.map((candidate) => candidate.board));
    if (isStale()) return seedBase;

    // A compact, deliberately non-proof score: progress first, then boards
    // with more immediate connectivity and fewer surviving colors. Keep a
    // small portfolio per root so one superficially attractive root cannot
    // consume the whole assist.
    const byRoot = new Map();
    for (let i = 0; i < candidates.length; i++) {
        const feature = features[i];
        const candidate = candidates[i];
        candidate.rank = feature.remaining + feature.colorCount * 0.75 -
            feature.adjacentPairs * 0.2 - feature.dominantCount * 0.05;
        const list = byRoot.get(candidate.root.cell) ?? [];
        list.push(candidate);
        byRoot.set(candidate.root.cell, list);
    }

    for (const list of byRoot.values()) {
        list.sort((a, b) => a.rank - b.rank || a.second - b.second);
        for (const candidate of list.slice(0, GPU_BEAM_ASSIST_PER_ROOT)) {
            if (isStale()) return seedBase;
            mem().set(candidate.board, IO);
            const final = eng.testPlayout(seedBase++);
            const tailLength = mem()[IO + 256];
            const line = [candidate.root.cell, candidate.second,
                ...mem().slice(IO + 257, IO + 257 + tailLength)];
            if (line.length > 80) continue;
            mem().set(Uint8Array.from(line), IO);
            // Full replay from the original position is the trust boundary.
            // The feature kernel can only choose what to try, never what to
            // believe or prove.
            if (eng.seedLine(line.length) !== final) continue;
        }
    }
    return seedBase;
}

// The pool composes a positive proof from a complete partition of one root
// child's legal second moves. Each lane keeps one assigned prefix's threshold
// DFS resident until it either finds a better line or certifies that entire
// prefix above the target. A single miss never changes the parent bound.
function createCoordinatedThresholdLadder(isStale, postIfDue) {
    let state = null;

    const samePlan = (plan) => state && plan && state.id === plan.id &&
        state.epoch === plan.epoch && state.target === plan.target &&
        state.round === plan.round;

    const cancel = () => {
        if (state?.running) eng.thresholdCancel();
        state = null;
    };

    const sync = (moves) => {
        const plan = thresholdPlan;
        if (!plan) {
            cancel();
            return false;
        }
        if (plan.tasks === null) {
            if (!samePlan(plan)) {
                cancel();
                state = { ...plan, tasks: [], at: 0, running: false };
            }
            return true;
        }
        if (samePlan(plan)) return true;
        cancel();
        const tasks = [];
        for (const source of plan.tasks) {
            if (source.lane !== LANE) continue; // one owner lane per representative root
            const row = moves.find((move) => move.cell === source.rootCell);
            if (!row || !Array.isArray(source.prefix) || source.prefix.length >= 80) {
                throw new Error(`invalid coordinated threshold task ${source.rootCell}/${source.prefix}`);
            }
            tasks.push({
                rootCell: source.rootCell,
                prefix: source.prefix.slice(),
                k: row.k,
                attempts: 0,
            });
        }
        state = {
            ...plan,
            tasks,
            at: 0,
            running: false,
        };
        return true;
    };

    const postOutcome = (type, task, children = undefined) => {
        self.postMessage({
            type,
            id: state.id,
            epoch: state.epoch,
            target: state.target,
            round: state.round,
            rootCell: task.rootCell,
            prefix: task.prefix,
            ...(children === undefined ? {} : { children }),
        });
        state.tasks.splice(state.at, 1);
        if (state.at >= state.tasks.length) state.at = 0;
        state.running = false;
    };

    const finish = (result, task) => {
        const plan = state;
        const merged = eng.thresholdMerge();
        state.running = false;
        if (result <= plan.target) {
            // The prefixed constructive line is already in the root table.
            // Retire this lane's plan locally before posting: an immediate
            // memo-backed witness could otherwise restart in a tight loop
            // before the pool's cancel message gets a task turn.
            state.tasks.length = 0;
            state.at = 0;
            return { active: true, changed: merged >= 0 };
        }
        if (result !== plan.target + 1 || merged !== result) {
            throw new Error(`invalid coordinated threshold result ${result}/${merged}`);
        }
        postOutcome("threshold-prefix-miss", task);
        return { active: true, changed: false };
    };

    return {
        async advance(moves) {
            if (!sync(moves)) return { active: false, changed: false };
            if (!state || state.at >= state.tasks.length) {
                await pace();
                return { active: true, changed: false };
            }

            const task = state.tasks[state.at];
            if (!state.running) {
                mem().set(Uint8Array.from(task.prefix), IO);
                const budget = Math.min(COORDINATED_PREFIX_BUDGET_MAX,
                    COORDINATED_PREFIX_BUDGET * 2 ** Math.min(task.attempts, 5));
                const begun = eng.thresholdBeginRootPrefix(
                    task.k, task.prefix.length, state.target, budget);
                if (begun === -2) {
                    throw new Error(`invalid coordinated threshold prefix ${task.rootCell}/${task.prefix}`);
                }
                if (begun >= 0) {
                    const completed = finish(begun, task);
                    await pace();
                    return completed;
                }
                state.running = true;
            }

            for (let slice = 0; slice < 4; slice++) {
                if (isStale()) return { active: true, changed: false };
                const result = eng.thresholdStep(EXACT_CHUNK);
                if (result === -1) {
                    postIfDue();
                    await pace();
                    if (!samePlan(thresholdPlan)) return { active: true, changed: false };
                    continue;
                }
                if (result === -2) {
                    state.running = false;
                    if (task.prefix.length >= COORDINATED_MAX_SPLIT_PREFIX) {
                        // Keep every completed VTT certificate, but rotate the
                        // unfinished state so one hard prefix cannot hold all
                        // later roots behind it. The budget escalates on every
                        // return to this stable task/lane, limiting deterministic
                        // retracing while preserving cross-task transpositions.
                        task.attempts++;
                        if (state.tasks.length > 1) {
                            eng.thresholdCancel();
                            state.tasks.splice(state.at, 1);
                            state.tasks.push(task);
                            if (state.at >= state.tasks.length) state.at = 0;
                        }
                        postIfDue();
                        await pace();
                        return { active: true, changed: false };
                    }

                    // Split a root exactly once into its complete legal
                    // second-move manifest. Every fixed child then remains a
                    // resumable DFS until it returns a witness or certificate.
                    eng.thresholdCancel();
                    mem().set(Uint8Array.from(task.prefix), IO);
                    const count = eng.prefixGroupsToIO(task.k, task.prefix.length);
                    if (count <= 0) {
                        throw new Error(`coordinated threshold cannot split ${task.rootCell}/${task.prefix}`);
                    }
                    const children = Array.from(mem().slice(IO + 256, IO + 256 + count))
                        .sort((a, b) => a - b);
                    const childStates = [];
                    for (const child of children) {
                        const extended = [...task.prefix, child];
                        mem().set(Uint8Array.from(extended), IO);
                        if (eng.prefixGroupsToIO(task.k, extended.length) < 0) {
                            throw new Error(`coordinated threshold child is invalid ${task.rootCell}/${extended}`);
                        }
                        childStates.push({
                            cell: child,
                            board: mem().slice(IO, IO + SIZE * SIZE),
                        });
                    }
                    postOutcome("threshold-prefix-split", task, childStates);
                    await pace();
                    return { active: true, changed: false };
                }
                const completed = finish(result, task);
                await pace();
                return completed;
            }
            return { active: true, changed: false };
        },
    };
}

// Luby restart sequence 1,1,2,1,1,2,4,…: within a logarithmic factor of the
// best restart schedule for a search whose run time is heavy tailed.
function luby(index) {
    let k = 1;
    while ((1 << k) - 1 < index) k++;
    return (1 << k) - 1 === index ? 1 << (k - 1) : luby(index - (1 << (k - 1)) + 1);
}

// Clear-seek scheduler. Three jobs, in priority order:
//   position  — does any line reach the position's lower bound? A witness
//               makes the position optimal (a zero is the first objective);
//               an exhausted search raises every row's lower bound.
//   transplant — replay a better line of another root below each unresolved
//               row, with a short repair search (asm: guide ranks).
//   rows      — an unguided portfolio per unresolved row at its lower bound.
// Every result is written to the WASM root table by the search itself:
// lines are complete and replayable, lower bounds come only from exhausted
// searches. Budgets here decide effort, never soundness.
function createClearSeek(isStale, postIfDue) {
    const SEEK_GUIDED_SLOT = eng.CS_SLOTS.value - 1;
    const SEEK_PORTFOLIO_SLOTS = SEEK_GUIDED_SLOT;
    const SEEK_SCOPE_WHOLE = eng.CS_SCOPE_WHOLE.value;
    const SEEK_SCOPE_SET = eng.CS_SCOPE_SET.value;
    const SEEK_MODE_NO_TABU = eng.CS_MODE_NO_TABU.value;
    const SEEK_MODE_RANDOM = eng.CS_MODE_RANDOM.value;
    const SEEK_MODE_SCAN = eng.CS_MODE_SCAN.value;
    let seedCounter = laneSeed(0x5EE4 + SEEK_SEED * 7919, LANE, 7) & 0x3FFFFF;
    const nextMode = () => {
        seedCounter = (seedCounter + 1) & 0x3FFFFF;
        return (seedCounter << 8) | SEEK_MODE_RANDOM |
            ((seedCounter & 1) ? SEEK_MODE_NO_TABU : 0);
    };
    // Which search the portfolio slots hold:
    // { root (a csBegin scope), target, proofTarget, guides, flags, signature,
    //   guideTurn, slots, spent }
    let portfolio = null;
    const transplantTried = new Set();
    const transplantUsed = new Map(); // row:target:tier -> guides tried

    const dropPortfolio = () => {
        if (portfolio) for (let slot = 0; slot < SEEK_PORTFOLIO_SLOTS; slot++) eng.csCancel(slot);
        portfolio = null;
    };

    // Frontier 0 is the proof frontier: board scan order, never restarted,
    // at the proof target. Every other frontier hunts a witness at the lower
    // target with a seeded order. A guided one follows the best line of
    // another root (for the position search: a near miss) and repairs it;
    // every (re)start takes the next guide in turn, so all known lines get
    // tried at every scale.
    const startSlot = (slot, guided) => {
        // csBegin reads a root set from IO, which every other call reuses.
        if (portfolio.root === SEEK_SCOPE_SET) mem().set(portfolio.flags, IO);
        if (slot === 0) {
            // On wide boards the scan is a witness hunter too. Preserve
            // its original schedule relative to the other random starts.
            const mode = eng.getRemaining() <= EXACT_TRY_REMAINING
                ? SEEK_MODE_SCAN | eng.CS_MODE_COMMUTE.value : SEEK_MODE_SCAN;
            return eng.csBegin(0, portfolio.root, -1, portfolio.proofTarget, mode);
        }
        const guides = portfolio.guides;
        const guide = guided && guides.length > 0
            ? guides[portfolio.guideTurn++ % guides.length] : -1;
        return eng.csBegin(slot, portfolio.root, guide, portfolio.target, nextMode());
    };

    // (Re)starts the portfolio for one search. A witness is sought at
    // `target`; the proof frontier works at `proofTarget` >= target (one
    // below the incumbent: a miss there settles the question at once, and
    // misses at lower targets would be redundant). `guides` are root indices
    // in preference order. Returns -1 while open, otherwise the immediate
    // result of csBegin.
    const beginPortfolio = (root, target, proofTarget, guides, flags = null, signature = "") => {
        dropPortfolio();
        portfolio = {
            root, target, proofTarget, guides, flags, signature,
            guideTurn: 0, slots: [], spent: 0,
        };
        for (let slot = 0; slot < SEEK_PORTFOLIO_SLOTS; slot++) {
            const guided = (slot & 1) === 1; // every second frontier follows a guide
            const result = startSlot(slot, guided);
            if (result !== -1) {
                dropPortfolio();
                return result;
            }
            portfolio.slots.push({
                restarts: slot >= SEEK_PERSISTENT_SLOTS, guided, run: 1, left: SEEK_LUBY_UNIT,
            });
        }
        return -1;
    };

    // Advances every frontier once. Returns { result, spent }: result -1
    // while open, else what csStep returned for the frontier that finished.
    const sweepPortfolio = (limit) => {
        let spent = 0;
        // The longer a search runs without a witness, the more likely it is
        // a proof: the proof frontier's share grows from one turn in seven
        // to a half, three quarters and nine tenths of the time, so an
        // exhaustive answer costs little more than a single frontier.
        const others = portfolio.slots.length - 1;
        const turns = portfolio.spent < SEEK_PROOF_BIAS ? 1 :
            portfolio.spent < 4 * SEEK_PROOF_BIAS ? others :
                portfolio.spent < 16 * SEEK_PROOF_BIAS ? 3 * others : 9 * others;
        portfolio.spent += SEEK_SLICE * (turns + others);
        const proofStep = Math.max(1, Math.min(limit, SEEK_SLICE * turns));
        const proofResult = eng.csStep(0, proofStep);
        spent += proofStep;
        if (proofResult !== -1) return { result: proofResult, spent };
        for (let slot = 1; slot < portfolio.slots.length && spent < limit; slot++) {
            const state = portfolio.slots[slot];
            const step = state.restarts ? Math.min(SEEK_SLICE, state.left) : SEEK_SLICE;
            let result = eng.csStep(slot, step);
            spent += step;
            if (result === -1 && state.restarts && (state.left -= step) <= 0) {
                state.run++;
                state.left = SEEK_LUBY_UNIT * luby(state.run);
                result = startSlot(slot, state.guided);
            }
            if (result !== -1) return { result, spent };
        }
        return { result: -1, spent };
    };

    // Root indices of the lines worth following, best first.
    const guidesBelow = (moves, score, exceptCell, limit) => moves
        .filter((move) => move.line.length > 0 && move.score < score && move.cell !== exceptCell)
        .sort((a, b) => a.score - b.score || a.line.length - b.line.length || a.cell - b.cell)
        .slice(0, limit).map((move) => move.k);

    return {
        // Position search for up to `budget` expansions. Returns the fresh
        // move list when the root table changed, otherwise null.
        async position(moves, budget) {
            let spent = 0;
            let changed = false;
            for (let sweeps = 1; spent < budget && moves.length > 0; sweeps++) {
                if (isStale()) break;
                // a peer lane or a GPU playout may have decided the position
                if ((sweeps & 7) === 0) moves = collectResults().moves;
                const proof = summarizePositionProof(moves, (move) => move.lower);
                if (proof.positionExact) {
                    if (portfolio?.root === SEEK_SCOPE_WHOLE) dropPortfolio();
                    break;
                }
                const target = proof.positionLower;
                const proofTarget = proof.positionUpper - 1;
                let result = -1;
                if (!portfolio || portfolio.root !== SEEK_SCOPE_WHOLE || portfolio.target !== target ||
                    portfolio.proofTarget !== proofTarget) {
                    // near misses of any row guide the repair frontiers
                    result = beginPortfolio(SEEK_SCOPE_WHOLE, target, proofTarget,
                        guidesBelow(moves, Infinity, -1, 4));
                }
                if (result === -1) {
                    const sweep = sweepPortfolio(budget - spent);
                    result = sweep.result;
                    spent += sweep.spent;
                }
                if (result !== -1) {
                    // A witness or an exhausted target changed the root
                    // table; the next turn restarts at the new bounds.
                    dropPortfolio();
                    if (result < 0) break; // defensive: an idle slot
                    changed = true;
                    moves = collectResults().moves;
                }
                postIfDue();
                await pace();
            }
            return changed && !isStale() ? collectResults().moves : null;
        },

        // One transplant pass at `tier`, repeated while it produces new
        // guides. Returns the fresh move list when any row improved.
        async transplant(moves, tier) {
            // A transplant copies a score another row already has, so it
            // cannot improve the position value. That value is the first
            // objective: no row work before it is decided.
            if (!summarizePositionProof(moves, (move) => move.lower).positionExact) return null;
            const budget = TRANSPLANT_BUDGETS[tier];
            let improvedAny = false;
            for (;;) {
                let improved = false;
                const guides = moves.filter((move) => move.line.length > 0)
                    .sort((a, b) => a.score - b.score || a.line.length - b.line.length ||
                        a.cell - b.cell);
                let turns = 0;
                for (const row of moves) {
                    if (row.exact || !owns(row) || row.lower >= row.score) continue;
                    for (const guide of guides) {
                        if (guide.score >= row.score) break;
                        if (guide.cell === row.cell) continue;
                        const target = Math.max(row.lower, guide.score);
                        if (target >= row.score) continue;
                        const key = `${row.cell}:${guide.cell}:${guide.score}:${target}:${tier}`;
                        if (transplantTried.has(key)) continue;
                        const usedKey = `${row.cell}:${target}:${tier}`;
                        const used = transplantUsed.get(usedKey) ?? 0;
                        if (used >= TRANSPLANT_GUIDES[tier]) break;
                        transplantTried.add(key);
                        transplantUsed.set(usedKey, used + 1);
                        if (isStale()) return null;
                        let result = eng.csBegin(SEEK_GUIDED_SLOT, row.k, guide.k, target, 0);
                        for (let spent = 0; result === -1 && spent < budget;) {
                            const step = Math.min(SEEK_SLICE * 4, budget - spent);
                            result = eng.csStep(SEEK_GUIDED_SLOT, step);
                            spent += step;
                            if (result === -1 && spent < budget) {
                                await pace();
                                if (isStale()) return null;
                            }
                        }
                        eng.csCancel(SEEK_GUIDED_SLOT);
                        if (result >= 0) { // a witness, or the row's bound rose
                            improved = true;
                            break;
                        }
                    }
                    if ((++turns & 3) === 0) {
                        postIfDue();
                        await pace();
                        if (isStale()) return null;
                    }
                }
                if (!improved) break;
                improvedAny = true;
                moves = collectResults().moves;
            }
            return improvedAny ? moves : null;
        },

        // Open rows the row search works on: those that can still match the
        // position optimum, and those one decision away from their value.
        // Any other row is worse than the optimum by more than one; its
        // exact value is the value ladder's job.
        rowCandidates(moves) {
            if (moves.length === 0) return [];
            const proof = summarizePositionProof(moves, (move) => move.lower);
            if (!proof.positionExact) return []; // the position search owns the slots
            return moves.filter((move) => owns(move) && !move.exact &&
                move.lower < move.score &&
                (move.lower <= proof.positionUpper || move.score - move.lower === 1));
        },

        // One search below every open row at the smallest open lower bound,
        // for up to `budget` expansions. Open rows are related: the first new
        // line usually transplants to the others, and they share failed
        // states. Returns the fresh move list when the root table changed
        // (a witness, or every member row's bound rose), false when no row
        // is open, otherwise true.
        async rows(moves, budget) {
            let spent = 0;
            for (let sweeps = 1; spent < budget; sweeps++) {
                if (isStale()) return true;
                // a peer lane or a GPU playout may have settled a row
                if ((sweeps & 15) === 0) moves = collectResults().moves;
                const open = this.rowCandidates(moves);
                if (open.length === 0) {
                    if (portfolio?.root === SEEK_SCOPE_SET) dropPortfolio();
                    return false;
                }
                const target = Math.min(...open.map((move) => move.lower));
                const members = open.filter((move) => move.lower === target);
                const signature = `${target}:${members.map((move) => move.cell).join(",")}`;
                let result = -1;
                if (!portfolio || portfolio.root !== SEEK_SCOPE_SET ||
                    portfolio.signature !== signature) {
                    const flags = new Uint8Array(moves.length);
                    for (const move of members) flags[move.k] = 1;
                    result = beginPortfolio(SEEK_SCOPE_SET, target, target,
                        guidesBelow(moves, target + 1, -1, 8), flags, signature);
                }
                if (result === -1) {
                    const sweep = sweepPortfolio(budget - spent);
                    result = sweep.result;
                    spent += sweep.spent;
                }
                if (result !== -1) {
                    dropPortfolio();
                    return result >= 0 ? collectResults().moves : true;
                }
                postIfDue();
                await pace();
            }
            return true;
        },
    };
}

// Exact-proof ladder: compact endgames try incumbent-driven branch and bound
// first; larger proving-gate positions start the persistent value memo
// directly. The memo is shared across roots, retries and later analysis
// positions. Improving terminals are retained as durable lines inside WASM;
// a memo-guided witness DFS repairs any remaining policy-cache gap.
function createExactLadder(isStale) {
    const exhausted = new Map(); // cell -> last value-solve budget tried
    const thresholdExhausted = new Map(); // cell:target -> last retained threshold budget
    const lineExhausted = new Map(); // cell -> last guided witness budget tried
    const boundTried = new Set();
    let active = null; // { k, cell, mode: "threshold" | "bound" | "value" | "line", ... }

    return {
        // Unproven in-band roots owned by satellite lanes. Their compact
        // value memos can thrash indefinitely on children this lane's full
        // table proves in seconds, so once lane zero's own roots are exact
        // it adopts them; the pool merges any lane's proof soundly.
        caretakerCandidates(moves) {
            return caretakerProofCandidates(moves, {
                lane: LANE,
                owns,
                childRemainingOf: childRemaining,
                gate: EXACT_TRY_REMAINING,
            });
        },

        shouldPrioritize(moves) {
            if (active?.mode === "threshold") return true;
            // Adopted satellite roots are in-band by construction, so they
            // extend the back-to-back case without changing the mixed-board
            // rule for this lane's own above-gate children.
            const unresolved = moves.filter((move) => owns(move) && !move.exact)
                .concat(this.caretakerCandidates(moves));
            // When every owned child is under the exact gate, finish the
            // retained value frontier back-to-back. On mixed boards, give the
            // eligible children one bounded quantum per cycle without letting
            // one threshold-crossing root starve heuristic work for the rest.
            return unresolved.length > 0 &&
                unresolved.every((move) => childRemaining(move) <= EXACT_TRY_REMAINING);
        },

        // runs a bounded slice; true if a proof finished (rankings may change)
        async advance(moves) {
            if (moves.length === 0) return false;

            // A beam/playout may have reached the root lower bound while a
            // proof was sliced across cycles. Do not keep solving a row that
            // has become exact in the meantime.
            if (active && moves.find((m) => m.cell === active.cell)?.exact) {
                if (active.mode === "threshold") eng.thresholdCancel();
                active = null;
            }
            if (active?.mode === "threshold") {
                const proof = summarizePositionProof(moves, (move) => move.lower);
                const row = moves.find((move) => move.cell === active.cell);
                if (proof.positionExact || proof.positionUpper <= 0 ||
                    active.target !== proof.positionUpper - 1 || !row ||
                    row.lower >= proof.positionUpper) {
                    eng.thresholdCancel();
                    active = null;
                }
            }

            if (!active) {
                const proof = summarizePositionProof(moves, (move) => move.lower);
                // For a positive incumbent U, proving the position only asks
                // whether any root reaches U-1. Give every threatening compact
                // root to its normal owner and run the persistent Boolean
                // threshold solver. A completed miss raises that row's lower
                // bound to U; all lanes' independent misses then compose into
                // the board-wide proof, while a hit supplies a better line.
                const thresholdNext = proof.positionUpper > 0 && !proof.positionExact
                    ? moves.filter((move) => owns(move) && !move.exact &&
                        move.lower < proof.positionUpper &&
                        childRemaining(move) <= EXACT_TRY_REMAINING)
                        .sort((a, b) => a.size - b.size || a.score - b.score ||
                            a.cell - b.cell)[0]
                    : null;
                if (thresholdNext) {
                    const started = this.startThreshold(
                        thresholdNext, proof.positionUpper - 1);
                    if (started !== null) return started;
                }

                // Least-invested budget first, then the broadest child
                // (smallest removed root group): fresh roots all get their
                // first bounded attempt — in the memo-warming broad order —
                // before any hard sibling escalates a tier. One un-enumerable
                // child can otherwise monopolize the lane for minutes while
                // a root behind it is provable within its very first budget.
                const investedOf = (move) => exhausted.get(move.cell) ?? 0;
                const next = active ? null : exactCandidateOrder(
                    moves.filter((m) => owns(m) && !m.exact &&
                        childRemaining(m) <= EXACT_TRY_REMAINING), investedOf)[0] ??
                    // Adopt stuck satellite-owned in-band roots: proofs the
                    // position certainly owes, on this lane's full value memo.
                    exactCandidateOrder(this.caretakerCandidates(moves), investedOf)[0];
                if (!active && !next) return false; // no child is inside the exact gate

                const remaining = next ? childRemaining(next) : active.remaining;

                if (!active && remaining <= BOUND_TRY_REMAINING && !boundTried.has(next.cell)) {
                    boundTried.add(next.cell);
                    active = { k: next.k, cell: next.cell, mode: "bound",
                        budget: BOUND_BUDGET, target: -1, remaining };
                    eng.exactBeginChild(next.k, BOUND_BUDGET);
                } else if (!active) {
                    const started = this.startValue(next);
                    if (started !== null) return started;
                }
            }

            // Match the clicked child size, not the untouched parent size.
            const slices = active.remaining <= EXACT_REMAINING ? 8 : 4;

            // a bounded number of chunks per cycle, then back to the beams
            for (let c = 0; c < slices; c++) {
                if (isStale()) return false;
                const mode = active.mode;
                const r = mode === "value" ? eng.vsStep(EXACT_CHUNK) :
                    mode === "threshold" ? eng.thresholdStep(EXACT_CHUNK) :
                        eng.exactStep(EXACT_CHUNK);
                if (r === -1) {
                    await pace();
                    continue;
                }

                if (mode === "bound") {
                    if (r >= 0) {
                        eng.exactMergeChild(active.k);
                        active = null;
                        return true;
                    }
                    const next = moves.find((m) => m.cell === active.cell);
                    const improved = next ? eng.exactCommitChild(active.k) < next.score : false;
                    active = null;
                    if (improved) return true; // re-collect: it may have met the lower bound
                    if (!next || next.exact) return false;
                    const started = this.startValue(next);
                    if (started !== null) return started;
                    continue;
                }

                if (mode === "threshold") {
                    if (r === -2) {
                        thresholdExhausted.set(
                            `${active.cell}:${active.target}`, active.budget);
                        active = null;
                        return false;
                    }
                    const merged = eng.thresholdMerge();
                    active = null;
                    return merged >= 0;
                }

                if (mode === "value") {
                    if (r === -2) { // budget out — memo kept, retry escalates
                        exhausted.set(active.cell, active.budget);
                        active = null;
                        return false;
                    }
                    return this.finishValue(r);
                }

                // line seek finished: exactly `target` means the line is in
                if (r === active.target) {
                    eng.exactMergeChild(active.k);
                    active = null;
                    return true;
                }
                lineExhausted.set(active.cell, active.budget); // retry with a wider guided seek
                active = null;
                return false;
            }
            return false; // still running — resume next cycle
        },

        startThreshold(move, target) {
            const key = `${move.cell}:${target}`;
            const previous = thresholdExhausted.get(key) ?? EXACT_BUDGET / 4;
            const budget = Math.min(EXACT_BUDGET_MAX, previous * 4);
            active = { k: move.k, cell: move.cell, mode: "threshold", budget, target,
                remaining: childRemaining(move) };
            const immediate = eng.thresholdBeginChild(move.k, target, budget);
            if (immediate === -2) { active = null; return false; }
            if (immediate >= 0) {
                const merged = eng.thresholdMerge();
                active = null;
                return merged >= 0;
            }
            return null;
        },

        // Starts or resumes a value enumeration. The per-attempt budget stays
        // within the WASM i32 API; retained DFS/VTT state makes total work
        // across retries unbounded without integer wraparound.
        startValue(move) {
            const previous = exhausted.get(move.cell) ?? EXACT_BUDGET / 4;
            const budget = Math.min(EXACT_BUDGET_MAX, previous * 4);
            active = { k: move.k, cell: move.cell, mode: "value", budget, target: -1,
                remaining: childRemaining(move) };
            const immediate = eng.vsBegin(move.k, budget);
            if (immediate === -3) { active = null; return false; }
            if (immediate >= 0) return this.finishValue(immediate);
            return null;
        },

        // a proven value arrived: flag it directly when the known line already
        // achieves it, otherwise seek the improving line
        finishValue(value) {
            if (eng.seedExactByCell(active.cell, value) === 1) {
                active = null;
                return true;
            }
            if (eng.vsBuildLine(active.k, value) === 1) {
                active = null;
                return true;
            }
            const previous = lineExhausted.get(active.cell) ?? LINE_BUDGET / 4;
            const budget = Math.min(EXACT_BUDGET_MAX, previous * 4);
            eng.exactChildSeek(active.k, budget, value);
            active.mode = "line";
            active.target = value;
            active.budget = budget;
            return false;
        },
    };
}

function disableGpu() {
    try { gpu?.destroy(); } catch { /* device may already be lost */ }
    gpuState = "failed";
    gpu = null;
}

// one GPU playout round over all root children; falls back permanently on the
// first verification mismatch (results are only merged after a CPU replay)
async function gpuRound(moves, playouts, seedBase, isStale) {
    if (!gpu || moves.length === 0) return;

    const boards = [];
    const tabu = [];
    const roots = moves.filter((m) => !m.exact).map((m) => m.k);
    if (roots.length === 0) return;
    for (const k of roots) {
        eng.childToIO(k);
        const child = mem().slice(IO, IO + 144);
        boards.push(child);
        tabu.push(dominantColor(child));
    }

    let results;
    try {
        results = await gpu.runBatch(boards, tabu, playouts, seedBase);
    } catch (error) {
        disableGpu();
        return;
    }
    if (isStale()) return;

    for (let i = 0; i < roots.length; i++) {
        const k = roots[i];
        const { final, seedIdx } = results[i];
        if (final >= 145) continue; // no playout wrote a result
        if (eng.playoutVerify(k, seedBase + seedIdx, final) === 0) {
            // GPU and CPU disagree on a deterministic playout — GPU results
            // cannot be trusted on this device, disable them for good
            disableGpu();
            return;
        }
    }
}

// --- GPU bring-up: run once, cross-check against the CPU twin -----------------

async function initGpu() {
    try {
        gpu = await createGpu();
    } catch (error) {
        disableGpu();
        return;
    }
    if (!gpu) return;

    // self-test: fixed board, fixed seeds — the GPU minimum must replay exactly
    // on the CPU twin; any mismatch disables the GPU path
    const board = new Uint8Array(144);
    let s = 123456789;
    for (let c = 0; c < 144; c++) {
        s = (s * 1103515245 + 12345) & 0x7FFFFFFF;
        board[c] = 1 + (s % 5);
    }

    try {
        const [result] = await gpu.runBatch([board], [dominantColor(board)], 64, 5000);
        mem().set(board, IO);
        const cpuFinal = eng.testPlayout(5000 + result.seedIdx);
        if (cpuFinal !== result.final) throw new Error(`self-test mismatch cpu ${cpuFinal} gpu ${result.final}`);
        gpuState = "on";
    } catch (error) {
        disableGpu();
    }
}

// --- main loop -----------------------------------------------------------------

async function main() {
    const stem = LANE === 0 ? "engine" : "engine-lane";
    let loadError = null;
    for (const name of [`${stem}.wasm`, `${stem}-scalar.wasm`]) {
        try {
            const wasmURL = new URL(`./${name}`, import.meta.url);
            wasmURL.searchParams.set("build", "20261212-engine1");
            const response = await fetch(wasmURL);
            if (!response.ok) throw new Error(`${name} HTTP ${response.status} ${response.statusText}`);
            const bytes = await response.arrayBuffer();
            const { instance } = await WebAssembly.instantiate(bytes, {
                env: { abort: () => { throw new Error("wasm abort"); } },
            });
            eng = instance.exports;
            break;
        } catch (error) {
            loadError = error;
        }
    }
    if (!eng) throw loadError ?? new Error("no compatible analysis engine binary");
    IO = eng.ioPtr();

    if (GPU_ALLOWED) await initGpu();
    self.postMessage({ type: "ready", gpu: gpuState });

    let doneVersion = 0;
    for (;;) {
        if (!job || doneVersion === jobVersion) {
            await new Promise((resolve) => { kickWaiter = resolve; });
            continue;
        }
        const analysisVersion = jobVersion;
        const analysisJob = job;
        doneVersion = analysisVersion;
        await analyze(analysisJob, () => jobVersion !== analysisVersion);
    }
}

main().catch((error) => {
    self.postMessage({ type: "error", message: String(error?.stack ?? error) });
});
