/** Regression tests for adaptive worker policy, partitioning and merge logic. */

import {
    EngineWorkerPool,
    laneOwnsRoot,
    laneSeed,
    mergeLaneResults,
    rootOwner,
    selectLaneCount,
    thresholdTaskOwner,
} from "../src/scripts/engine/pool.js";

import assert from "node:assert/strict";

// Resource policy: one phone lane, two on a constrained notebook, and up to
// sixteen lanes using one 157 MiB primary plus compact 93 MiB satellites
// (a 4 GiB device budgets 10 % ≈ 410 MiB: the primary plus two satellites).
assert.equal(selectLaneCount({ hardwareConcurrency: 6, deviceMemory: 8, mobile: true }), 1);
assert.equal(selectLaneCount({ hardwareConcurrency: 8, deviceMemory: 8, mobile: false }), 2);
assert.equal(selectLaneCount({ hardwareConcurrency: 10, deviceMemory: 8, mobile: false }), 3);
assert.equal(selectLaneCount({ hardwareConcurrency: 16, deviceMemory: 8, mobile: false }), 4);
assert.equal(selectLaneCount({ hardwareConcurrency: 20, deviceMemory: 8, mobile: false }), 8);
assert.equal(selectLaneCount({ hardwareConcurrency: 24, deviceMemory: 8, mobile: false }), 8);
assert.equal(selectLaneCount({ hardwareConcurrency: 32, deviceMemory: 8, mobile: false }), 16);
assert.equal(selectLaneCount({ hardwareConcurrency: 32, deviceMemory: 4, mobile: false }), 3);
assert.equal(selectLaneCount({ hardwareConcurrency: 32, deviceMemory: 2, mobile: false }), 1);
assert.equal(selectLaneCount({ hardwareConcurrency: 32, deviceMemory: 8, mobile: false },
    { maxLanes: 3 }), 3);

// Every root ordinal has exactly one stable owner for every supported pool
// size. Consecutive enumeration indices also keep lane counts within one.
for (let lanes = 1; lanes <= 16; lanes++) {
    for (let rootIndex = 0; rootIndex < 144; rootIndex++) {
        const owners = Array.from({ length: lanes }, (_, lane) =>
            laneOwnsRoot(rootIndex, lane, lanes)).filter(Boolean).length;
        assert.equal(owners, 1);
        assert.equal(rootOwner(rootIndex, lanes), rootIndex % lanes);
    }
    for (let rootCount = 0; rootCount <= 72; rootCount++) {
        const counts = Array(lanes).fill(0);
        for (let rootIndex = 0; rootIndex < rootCount; rootIndex++) {
            counts[rootOwner(rootIndex, lanes)]++;
        }
        assert.ok(Math.max(...counts) - Math.min(...counts) <= 1);
    }
}
assert.equal(new Set(Array.from({ length: 15 }, (_, k) => rootOwner(k, 16))).size, 15);

// Coordinated threshold tasks: one stable owner per root, never lane zero in
// a pool of several lanes (it runs the position search), balanced within one
// over the other lanes.
assert.equal(thresholdTaskOwner(5, 1), 0);
for (let lanes = 2; lanes <= 16; lanes++) {
    const counts = Array(lanes).fill(0);
    for (let rootIndex = 0; rootIndex < 72; rootIndex++) {
        counts[thresholdTaskOwner(rootIndex, lanes)]++;
        assert.equal(thresholdTaskOwner(rootIndex, lanes), 1 + rootIndex % (lanes - 1));
    }
    assert.equal(counts[0], 0);
    assert.ok(Math.max(...counts.slice(1)) - Math.min(...counts.slice(1)) <= 1);
}
const seeds = new Set();
for (let lane = 0; lane < 16; lane++) {
    for (let pass = 0; pass < 16; pass++) seeds.add(laneSeed(1, lane, pass));
}
assert.equal(seeds.size, 256);
assert.ok(!seeds.has(0));

const move = (cell, score, lower, exact = false, lineLength = 3) => ({
    k: cell, cell, x: 0, y: cell, color: 1, size: 2, score, lower, exact,
    cells: [[0, cell]], line: Array.from({ length: lineLength }, () => cell),
});
const laneResult = (lane, moves, extra = {}) => ({
    type: "result", id: 7, remaining: 100, moves,
    stats: {
        nodes: 1000 * (lane + 1), elapsed: 1000, depth: lane + 2,
        width: 512 * (lane + 1), gpu: lane === 0 ? "on" : "off",
        settled: false,
        cpu: {
            positions: 1000 * (lane + 1), pps: 1000 * (lane + 1),
            beamPositions: 800, exactPositions: 100, playoutPositions: 100,
            playouts: 4,
        },
        gpuStats: lane === 0 ? {
            positions: 16000, pps: 32000, playouts: 512,
            batches: 1, activeMs: 500, profile: "discrete",
            adapter: { vendor: "NVIDIA", description: "GeForce RTX 4080" },
        } : {},
        ...extra,
    },
});

// Constructive bounds merge by min(score)/max(lower), exact proof wins, and
// the final ranking is recomputed rather than inherited from a lane.
const merged = mergeLaneResults([
    laneResult(0, [move(0, 5, 0), move(1, 4, 1)]),
    laneResult(1, [move(0, 3, 2), move(1, 4, 4, true, 2)]),
], 2);
assert.deepEqual(merged.moves.map(({ cell, score, lower, exact }) =>
    ({ cell, score, lower, exact })), [
    { cell: 0, score: 3, lower: 2, exact: false },
    { cell: 1, score: 4, lower: 4, exact: true },
]);
assert.equal(merged.stats.cpu.workers, 2);
assert.equal(merged.stats.cpu.positions, 3000);
assert.equal(merged.stats.cpu.pps, 3000);
assert.equal(merged.stats.cpu.beamPositions, 1600);
assert.equal(merged.stats.gpuStats.positions, 16000);
assert.equal(merged.stats.gpuStats.pps, 16000);
assert.equal(merged.stats.gpuStats.activePps, 32000);
assert.equal(merged.stats.gpuStats.duty, 50);
assert.equal(merged.stats.gpuStats.profile, "discrete");
assert.equal(merged.stats.gpuStats.adapter.description, "GeForce RTX 4080");
assert.equal(merged.stats.totalPositions, 19000);
assert.equal(merged.stats.totalPps, 19000);
assert.equal(merged.stats.nodes, 3000);
assert.equal(merged.stats.gpu, "on");
assert.equal(merged.stats.state, "analyzing");

// Pool throughput is total work / analysis wall time, never the sum of stale
// lifetime averages reported by lanes that may already have stopped.
const honestRate = mergeLaneResults([
    laneResult(0, [move(0, 5, 0)], {
        elapsed: 1000,
        settled: true,
        cpu: { positions: 1000, pps: 1000 },
        gpuStats: {},
    }),
    laneResult(1, [move(0, 5, 0)], {
        elapsed: 4000,
        cpu: { positions: 4000, pps: 1000 },
        gpuStats: {},
    }),
], 2);
assert.equal(honestRate.stats.cpu.positions, 5000);
assert.equal(honestRate.stats.cpu.pps, 1250);
assert.equal(honestRate.stats.nps, 1250);

// Proofs from different lanes compose into an all-root proof.
const proved = mergeLaneResults([
    laneResult(0, [move(0, 2, 2, true), move(1, 6, 1)], { settled: true }),
    laneResult(1, [move(0, 4, 0), move(1, 6, 6, true)], { settled: true }),
], 2);
assert.equal(proved.stats.allMovesExact, true);
assert.equal(proved.stats.positionLower, 2);
assert.equal(proved.stats.positionUpper, 2);
assert.equal(proved.stats.state, "proven");

assert.throws(() => mergeLaneResults([
    laneResult(0, [move(0, 2, 2, true)]),
    laneResult(1, [move(0, 3, 3, true)]),
]), /proof disagreement/);
assert.throws(() => mergeLaneResults([
    laneResult(0, [move(0, 2, 2, true)]),
    laneResult(1, [move(0, 1, 0, false)]),
]), /contradicts proof/);

// Every reported and composed interval must remain valid. In particular, a
// peer lower bound above an exact value or above another peer's constructive
// witness is a contradiction, even when each individual peer interval looked
// locally ordered before composition.
assert.throws(() => mergeLaneResults([
    laneResult(0, [move(0, Number.NaN, 0)]),
]), /invalid worker bounds/);
assert.throws(() => mergeLaneResults([
    laneResult(0, [move(0, 3, Number.POSITIVE_INFINITY)]),
]), /invalid worker bounds/);
assert.throws(() => mergeLaneResults([
    laneResult(0, [move(0, 2, 3)]),
]), /invalid worker bounds/);
assert.throws(() => mergeLaneResults([
    laneResult(0, [move(0, 2, 0)]),
    laneResult(1, [move(0, 5, 4)]),
]), /lower bound contradicts constructive score/);
assert.throws(() => mergeLaneResults([
    laneResult(0, [move(0, 2, 0, true)]),
    laneResult(1, [move(0, 5, 3)]),
]), /lower bound contradicts proof/);
assert.throws(() => mergeLaneResults([
    laneResult(0, [{ ...move(0, 2, 0), exact: 1 }]),
]), /invalid worker exact flag/);

// An exhaustive proof may legitimately be stronger than the static lower
// bound reported by that worker; the merge promotes its effective lower bound
// to the proven value.
const promotedExact = mergeLaneResults([
    laneResult(0, [move(0, 5, 1, true)]),
]);
assert.deepEqual({ score: promotedExact.moves[0].score, lower: promotedExact.moves[0].lower,
    exact: promotedExact.moves[0].exact }, { score: 5, lower: 5, exact: true });

// Main-thread pool wiring: only lane zero owns GPU, analyze boards are cloned,
// and streaming lane results are merged.
class FakeWorker {
    static instances = [];
    constructor(url) {
        this.url = url;
        this.messages = [];
        this.terminated = false;
        FakeWorker.instances.push(this);
    }
    postMessage(message) { this.messages.push(message); }
    terminate() { this.terminated = true; }
    emit(data) { this.onmessage({ data }); }
}

const pool = new EngineWorkerPool("https://example.test/worker.js", {
    Worker: FakeWorker,
    laneCount: 2,
    mergeIntervalMs: 0, // synchronous merges keep these asserts step-by-step
});
assert.equal(FakeWorker.instances[0].url.searchParams.get("gpu"), "1");
assert.equal(FakeWorker.instances[1].url.searchParams.get("gpu"), "0");
const emitted = [];
pool.onmessage = (event) => emitted.push(event.data);
const board = new Uint8Array(144).fill(1);
pool.postMessage({ type: "analyze", id: 7, board });
board[0] = 5;
assert.equal(FakeWorker.instances[0].messages[0].board[0], 1);
assert.notEqual(FakeWorker.instances[0].messages[0].board,
    FakeWorker.instances[1].messages[0].board);
FakeWorker.instances[0].emit({ type: "ready", gpu: "on" });
assert.equal(emitted.length, 0);
FakeWorker.instances[1].emit({ type: "ready", gpu: "off" });
assert.deepEqual(emitted.pop(), { type: "ready", gpu: "on", workers: 2 });
FakeWorker.instances[0].emit(laneResult(0, [move(0, 5, 0), move(1, 4, 1)]));
FakeWorker.instances[1].emit(laneResult(1, [move(0, 3, 2), move(1, 4, 4, true)]));
assert.equal(emitted.at(-1).moves[0].score, 3);
assert.equal(emitted.at(-1).stats.cpu.workers, 2);

// Exact rows can compose one message before every lane has sent its stopped
// snapshot. That bounded wind-down is `optimal`, never a changing `proven`.
// Once the final stopped snapshot produces `proven`, the pool latches it and
// ignores any queued same-position result so terminal counters cannot move.
FakeWorker.instances[0].emit(laneResult(0,
    [move(0, 2, 2, true), move(1, 6, 1)], { settled: true }));
FakeWorker.instances[1].emit(laneResult(1,
    [move(0, 4, 0), move(1, 6, 6, true)], { settled: false }));
const windingDown = emitted.at(-1);
assert.equal(windingDown.stats.allMovesExact, true);
assert.equal(windingDown.stats.settled, false);
assert.equal(windingDown.stats.state, "optimal");

FakeWorker.instances[1].emit(laneResult(1,
    [move(0, 4, 0), move(1, 6, 6, true)], { settled: true }));
const terminal = emitted.at(-1);
assert.equal(terminal.stats.settled, true);
assert.equal(terminal.stats.state, "proven");
const terminalEmissions = emitted.length;
FakeWorker.instances[1].emit(laneResult(1,
    [move(0, 4, 0), move(1, 6, 6, true)], {
        settled: true,
        cpu: { positions: 999999, pps: 999999 },
    }));
assert.equal(emitted.length, terminalEmissions);
assert.equal(emitted.at(-1).stats.totalPositions, terminal.stats.totalPositions);
pool.terminate();
assert.ok(FakeWorker.instances.every((worker) => worker.terminated));

// A positive bound is a distributed proof over a complete adaptive frontier.
// A hard task may split, but neither the split nor partial/duplicate misses
// can raise a root until every resulting branch is covered.
FakeWorker.instances = [];
const thresholdPool = new EngineWorkerPool("https://example.test/worker.js", {
    Worker: FakeWorker,
    laneCount: 3,
    mergeIntervalMs: 0, // synchronous merges keep these asserts step-by-step
});
const thresholdEmitted = [];
thresholdPool.onmessage = (event) => thresholdEmitted.push(event.data);
thresholdPool.postMessage({ type: "analyze", id: 7, board: new Uint8Array(144) });
const thresholdMoves = [move(0, 1, 0), move(1, 1, 0)];
FakeWorker.instances[0].emit({ ...laneResult(0, thresholdMoves), remaining: 84 });
FakeWorker.instances[1].emit({ ...laneResult(1, thresholdMoves), remaining: 84 });
FakeWorker.instances[2].emit({ ...laneResult(2, thresholdMoves), remaining: 84 });
const plans = FakeWorker.instances.map((worker) =>
    worker.messages.find((message) => message.type === "threshold-plan"));
assert.ok(plans.every(Boolean));
assert.deepEqual(plans.map(({ roots, target }) => ({ roots, target })), [
    { roots: [0, 1], target: 0 },
    { roots: [0, 1], target: 0 },
    { roots: [0, 1], target: 0 },
]);
const plan = plans[0];
const proofBoard = (value) => new Uint8Array(144).fill(value);
const outcome = (lane, type, rootCell, prefix, extra = {}) =>
    FakeWorker.instances[lane].emit({
        type,
        id: 7,
        epoch: plan.epoch,
        target: 0,
        round: extra.round ?? 0,
        rootCell,
        prefix,
        ...extra,
    });
outcome(1, "threshold-prefix-split", 0, [], { children: [
    { cell: 10, board: proofBoard(1) },
    { cell: 20, board: proofBoard(2) },
] });
assert.ok(FakeWorker.instances.every((worker) =>
    !worker.messages.some((message) => message.type === "threshold-root-bound")));
outcome(2, "threshold-prefix-miss", 1, []);
assert.ok(FakeWorker.instances.every((worker) => worker.messages.some((message) =>
    message.type === "threshold-root-bound" && message.rootCell === 1 && message.lower === 1)));
const roundOne = FakeWorker.instances[0].messages.find((message) =>
    message.type === "threshold-frontier" && message.round === 1);
// every task of root 0 is owned by root 0's task lane, not spread by task index
assert.deepEqual(roundOne.tasks, [
    { rootCell: 0, prefix: [10], lane: 1 },
    { rootCell: 0, prefix: [20], lane: 1 },
]);
const miss = (lane, prefix) => FakeWorker.instances[lane].emit({
    type: "threshold-prefix-miss",
    id: 7,
    epoch: plan.epoch,
    target: 0,
    round: 1,
    rootCell: 0,
    prefix,
});
miss(1, [10]);
miss(1, [10]); // duplicate is idempotent
assert.equal(FakeWorker.instances[0].messages.filter((message) =>
    message.type === "threshold-root-bound" && message.rootCell === 0).length, 0);
miss(1, [20]);
assert.ok(FakeWorker.instances.every((worker) => worker.messages.some((message) =>
    message.type === "threshold-root-bound" && message.rootCell === 0 && message.lower === 1)));
assert.ok(FakeWorker.instances.every((worker) => worker.messages.some((message) =>
    message.type === "threshold-cancel" && message.id === 7 &&
    message.epoch === plan.epoch)),
"completed coordinated frontier cancels every worker's local idle ladder");
assert.deepEqual(thresholdEmitted.at(-1).moves.map(({ score, lower, exact }) =>
    ({ score, lower, exact })), [
    { score: 1, lower: 1, exact: true },
    { score: 1, lower: 1, exact: true },
]);
const boundMessages = FakeWorker.instances[0].messages.filter((message) =>
    message.type === "threshold-root-bound").length;
miss(1, [20]); // stale completed-plan traffic is ignored
assert.equal(FakeWorker.instances[0].messages.filter((message) =>
    message.type === "threshold-root-bound").length, boundMessages);
thresholdPool.terminate();

// Commuting move orders that reach the exact same 144-byte board are one
// threshold state. A single miss may discharge every participating root, but
// the pool must retain one replayable prefix per root until that miss lands.
FakeWorker.instances = [];
const aliasPool = new EngineWorkerPool("https://example.test/worker.js", {
    Worker: FakeWorker,
    laneCount: 3,
    mergeIntervalMs: 0, // synchronous merges keep these asserts step-by-step
});
const aliasEmitted = [];
aliasPool.onmessage = (event) => aliasEmitted.push(event.data);
aliasPool.postMessage({ type: "analyze", id: 7, board: new Uint8Array(144) });
FakeWorker.instances[0].emit({ ...laneResult(0, thresholdMoves), remaining: 84 });
FakeWorker.instances[1].emit({ ...laneResult(1, thresholdMoves), remaining: 84 });
FakeWorker.instances[2].emit({ ...laneResult(2, thresholdMoves), remaining: 84 });
const aliasPlan = FakeWorker.instances[0].messages.find((message) =>
    message.type === "threshold-plan");
const aliasSplit = (lane, rootCell, child, boardState) =>
    FakeWorker.instances[lane].emit({
        type: "threshold-prefix-split",
        id: 7,
        epoch: aliasPlan.epoch,
        target: 0,
        round: 0,
        rootCell,
        prefix: [],
        children: [{ cell: child, board: boardState }],
    });
const sharedState = proofBoard(3);
aliasSplit(1, 0, 10, sharedState);
aliasSplit(2, 1, 20, sharedState.slice());
const aliasRound = FakeWorker.instances[0].messages.find((message) =>
    message.type === "threshold-frontier" && message.round === 1);
assert.deepEqual(aliasRound.tasks, [{ rootCell: 0, prefix: [10], lane: 1 }]);
FakeWorker.instances[1].emit({
    type: "threshold-prefix-miss",
    id: 7,
    epoch: aliasPlan.epoch,
    target: 0,
    round: 1,
    rootCell: 0,
    prefix: [10],
});
for (const rootCell of [0, 1]) {
    assert.ok(FakeWorker.instances.every((worker) => worker.messages.some((message) =>
        message.type === "threshold-root-bound" &&
        message.rootCell === rootCell && message.lower === 1)));
}
assert.deepEqual(aliasEmitted.at(-1).moves.map(({ lower, exact }) => ({ lower, exact })), [
    { lower: 1, exact: true },
    { lower: 1, exact: true },
]);
aliasPool.terminate();

// An outcome from a lane that does not own the task is a protocol error: the
// plan is abandoned and blacklisted, never partially credited.
FakeWorker.instances = [];
const ownerPool = new EngineWorkerPool("https://example.test/worker.js", {
    Worker: FakeWorker,
    laneCount: 3,
    mergeIntervalMs: 0,
});
const ownerEmitted = [];
ownerPool.onmessage = (event) => ownerEmitted.push(event.data);
ownerPool.postMessage({ type: "analyze", id: 7, board: new Uint8Array(144) });
FakeWorker.instances[0].emit({ ...laneResult(0, thresholdMoves), remaining: 84 });
FakeWorker.instances[1].emit({ ...laneResult(1, thresholdMoves), remaining: 84 });
FakeWorker.instances[2].emit({ ...laneResult(2, thresholdMoves), remaining: 84 });
const ownerPlan = FakeWorker.instances[0].messages.find((message) => message.type === "threshold-plan");
const ownerFrontier = FakeWorker.instances[0].messages.find((message) => message.type === "threshold-frontier");
assert.deepEqual(ownerFrontier.tasks.map((task) => task.lane), [1, 2]);
FakeWorker.instances[0].emit({
    type: "threshold-prefix-miss", id: 7, epoch: ownerPlan.epoch, target: 0, round: 0,
    rootCell: 0, prefix: [],
});
assert.ok(ownerEmitted.some((message) => message.type === "error" &&
    /does not own threshold task/.test(message.message)));
assert.ok(FakeWorker.instances.every((worker) => worker.messages.some((message) =>
    message.type === "threshold-cancel" && message.epoch === ownerPlan.epoch)));
ownerPool.terminate();

// A CPU-only peer that has exhausted its search must release lane zero from
// an otherwise unbounded GPU caretaker loop. This is a control message only;
// it does not manufacture an exact result for the unresolved peer row.
FakeWorker.instances = [];
const caretakerPool = new EngineWorkerPool("https://example.test/worker.js", {
    Worker: FakeWorker,
    laneCount: 2,
    mergeIntervalMs: 0, // synchronous merges keep these asserts step-by-step
});
caretakerPool.postMessage({ type: "analyze", id: 7, board: new Uint8Array(144) });
FakeWorker.instances[0].emit(laneResult(0,
    [move(0, 3, 2), move(1, 4, 1)], { settled: false }));
FakeWorker.instances[1].emit(laneResult(1,
    [move(0, 3, 2), move(1, 4, 1)], { settled: true }));
assert.ok(FakeWorker.instances[0].messages.some((message) =>
    message.type === "stop-caretaker" && message.id === 7));
caretakerPool.terminate();

// Losing a lane changes modulo ownership. The pool must restart every lane
// at N-1 and replay the current position, never silently strand failed roots.
FakeWorker.instances = [];
const fallbackPool = new EngineWorkerPool("https://example.test/worker.js", {
    Worker: FakeWorker,
    laneCount: 3,
    mergeIntervalMs: 0, // synchronous merges keep these asserts step-by-step
});
fallbackPool.postMessage({ type: "analyze", id: 8, board: new Uint8Array(144) });
const firstGeneration = FakeWorker.instances.slice();
firstGeneration[2].onerror({ message: "synthetic lane failure" });
assert.ok(firstGeneration.every((worker) => worker.terminated));
const secondGeneration = FakeWorker.instances.slice(3);
assert.equal(fallbackPool.laneCount, 2);
assert.equal(secondGeneration.length, 2);
assert.ok(secondGeneration.every((worker) => worker.messages[0].id === 8));
assert.ok(secondGeneration.every((worker) => worker.messages[0].lanes === 2));
fallbackPool.terminate();

// Merge coalescing: results arrive up to laneCount/POST_INTERVAL per second,
// and running the merge/emit pipeline per arrival scales main-thread cost
// with the lane count (a 16-lane pool visibly starves the page). A result
// burst must produce one leading emission plus one trailing flush that
// carries the final composite; the trailing flush must also latch terminal
// snapshots so `proven` is never skipped by the rate limit.
{
    FakeWorker.instances = [];
    const coalescingPool = new EngineWorkerPool("https://example.test/worker.js", {
        Worker: FakeWorker,
        laneCount: 2,
        mergeIntervalMs: 25,
    });
    const coalesced = [];
    coalescingPool.onmessage = (event) => {
        if (event.data.type === "result") coalesced.push(event.data);
    };
    coalescingPool.postMessage({ type: "analyze", id: 7, board: new Uint8Array(144).fill(1) });
    FakeWorker.instances[0].emit(laneResult(0, [move(0, 5, 0), move(1, 4, 1)]));
    assert.equal(coalesced.length, 1); // leading edge: a lone result is not delayed
    FakeWorker.instances[1].emit(laneResult(1, [move(0, 3, 2), move(1, 4, 4, true)]));
    FakeWorker.instances[0].emit(laneResult(0, [move(0, 4, 0), move(1, 4, 1)]));
    assert.equal(coalesced.length, 1); // burst inside the interval is coalesced
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(coalesced.length, 2); // one trailing flush for the whole burst
    assert.equal(coalesced.at(-1).moves[0].score, 3); // composite of both lanes
    FakeWorker.instances[0].emit(laneResult(0,
        [move(0, 3, 3, true), move(1, 4, 4, true)], { settled: true }));
    FakeWorker.instances[1].emit(laneResult(1,
        [move(0, 3, 3, true), move(1, 4, 4, true)], { settled: true }));
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(coalesced.at(-1).stats.state, "proven"); // terminal survives the limiter
    coalescingPool.terminate();
}

// Processor selection: gpuAllowed=false never grants lane zero WebGPU, and
// cpuSearch=false collapses the pool to a single GPU-pump lane regardless of
// the requested lane count. Both are advertised to workers via URL params.
{
    FakeWorker.instances = [];
    const noGpuPool = new EngineWorkerPool("https://example.test/worker.js", {
        Worker: FakeWorker,
        laneCount: 2,
        gpuAllowed: false,
        mergeIntervalMs: 0,
    });
    assert.equal(FakeWorker.instances[0].url.searchParams.get("gpu"), "0");
    assert.equal(FakeWorker.instances[0].url.searchParams.get("cpu"), "1");
    noGpuPool.postMessage({ type: "analyze", id: 1, board: new Uint8Array(144) });
    assert.equal(FakeWorker.instances[0].messages[0].gpu, false);
    noGpuPool.terminate();

    FakeWorker.instances = [];
    const noCpuPool = new EngineWorkerPool("https://example.test/worker.js", {
        Worker: FakeWorker,
        laneCount: 8,
        cpuSearch: false,
        mergeIntervalMs: 0,
    });
    assert.equal(noCpuPool.laneCount, 1);
    assert.equal(FakeWorker.instances.length, 1);
    assert.equal(FakeWorker.instances[0].url.searchParams.get("gpu"), "1");
    assert.equal(FakeWorker.instances[0].url.searchParams.get("cpu"), "0");
    // no CPU search means no coordinated CPU B&B threshold plans
    noCpuPool.postMessage({ type: "analyze", id: 7, board: new Uint8Array(144) });
    FakeWorker.instances[0].emit({
        ...laneResult(0, [move(0, 1, 0), move(1, 1, 0)]), remaining: 84 });
    assert.ok(!FakeWorker.instances[0].messages.some((message) =>
        message.type === "threshold-plan"));
    noCpuPool.terminate();
}

// Resource scaling: reduced utilization first trades lane count (fewer lanes
// flat out beat many half-asleep ones), pacing only the fractional remainder
// inside the surviving lanes; the analyze/throttle percents forwarded to
// workers are the per-lane residual, not the user's raw setting.
{
    FakeWorker.instances = [];
    const scaledPool = new EngineWorkerPool("https://example.test/worker.js", {
        Worker: FakeWorker,
        laneCount: 16,
        resourcePercent: 20,
        mergeIntervalMs: 0,
    });
    assert.equal(scaledPool.laneCount, 3); // round(16 × 0.20) = 3 lanes
    assert.equal(FakeWorker.instances.length, 3);
    scaledPool.postMessage({ type: "analyze", id: 1,
        board: new Uint8Array(144), resourcePercent: 20 });
    // 3.2 lane-equivalents over 3 lanes: each runs flat out (residual clamps),
    // but the GPU device gains nothing from dropped lanes — it paces raw 20%
    assert.equal(FakeWorker.instances[0].messages[0].resourcePercent, 100);
    assert.equal(FakeWorker.instances[0].messages[0].gpuResourcePercent, 20);
    assert.equal(FakeWorker.instances[0].messages[0].lanes, 3);
    assert.equal(scaledPool.resourceRestartNeeded(18), false); // round(2.88) = 3
    assert.equal(scaledPool.resourceRestartNeeded(25), true);  // round(4.0) = 4
    scaledPool.terminate();

    // 1% whisper mode on a 16-lane machine: a single lane paced to 16% —
    // exactly 1% of the machine's full pool, still proving, just slowly
    FakeWorker.instances = [];
    const whisperPool = new EngineWorkerPool("https://example.test/worker.js", {
        Worker: FakeWorker,
        laneCount: 16,
        resourcePercent: 1,
        mergeIntervalMs: 0,
    });
    assert.equal(whisperPool.laneCount, 1);
    whisperPool.postMessage({ type: "analyze", id: 1,
        board: new Uint8Array(144), resourcePercent: 1 });
    assert.equal(FakeWorker.instances[0].messages[0].resourcePercent, 16);
    whisperPool.terminate();

    FakeWorker.instances = [];
    const residualPool = new EngineWorkerPool("https://example.test/worker.js", {
        Worker: FakeWorker,
        laneCount: 8,
        resourcePercent: 30,
        mergeIntervalMs: 0,
    });
    assert.equal(residualPool.laneCount, 2); // round(8 × 0.30) = 2 lanes
    residualPool.postMessage({ type: "analyze", id: 1,
        board: new Uint8Array(144), resourcePercent: 30 });
    // 2.4 lane-equivalents over 2 lanes: residual 120% clamps to flat out
    assert.equal(FakeWorker.instances[0].messages[0].resourcePercent, 100);
    assert.equal(residualPool.resourceRestartNeeded(30), false);
    assert.equal(residualPool.resourceRestartNeeded(50), true); // round(4.0) = 4
    residualPool.postMessage({ type: "throttle", percent: 25 }); // still 2 lanes
    const throttleMsg = FakeWorker.instances[0].messages.at(-1);
    assert.equal(throttleMsg.type, "throttle");
    assert.equal(throttleMsg.percent, 100); // 2.0 over 2 lanes = flat out
    assert.equal(throttleMsg.gpuPercent, 25); // device still paces the raw 25%
    residualPool.terminate();

    // independent GPU share: the device percent travels raw beside the lane
    // residual instead of inheriting the CPU share
    FakeWorker.instances = [];
    const gpuSplitPool = new EngineWorkerPool("https://example.test/worker.js", {
        Worker: FakeWorker,
        laneCount: 4,
        resourcePercent: 50,
        gpuResourcePercent: 15,
        mergeIntervalMs: 0,
    });
    assert.equal(gpuSplitPool.laneCount, 2); // round(4 × 0.50)
    gpuSplitPool.postMessage({ type: "analyze", id: 1,
        board: new Uint8Array(144), resourcePercent: 50 });
    assert.equal(FakeWorker.instances[0].messages[0].resourcePercent, 100);
    assert.equal(FakeWorker.instances[0].messages[0].gpuResourcePercent, 15);
    gpuSplitPool.postMessage({ type: "throttle", percent: 50, gpuPercent: 30 });
    assert.equal(FakeWorker.instances[0].messages.at(-1).gpuPercent, 30);
    gpuSplitPool.terminate();

    // GPU-pump-only pool (CPU share 0 / Use CPU off): the single lane's JS is
    // bookkeeping and is never paced; only the device share throttles, and a
    // CPU-share change can never demand a lane restart
    FakeWorker.instances = [];
    const pumpPool = new EngineWorkerPool("https://example.test/worker.js", {
        Worker: FakeWorker,
        laneCount: 8,
        cpuSearch: false,
        resourcePercent: 100,
        gpuResourcePercent: 15,
        mergeIntervalMs: 0,
    });
    assert.equal(pumpPool.laneCount, 1);
    pumpPool.postMessage({ type: "analyze", id: 1,
        board: new Uint8Array(144), resourcePercent: 100 });
    assert.equal(FakeWorker.instances[0].messages[0].resourcePercent, 100);
    assert.equal(FakeWorker.instances[0].messages[0].gpuResourcePercent, 15);
    assert.equal(pumpPool.resourceRestartNeeded(40), false);
    pumpPool.terminate();

    // single lane (mobile): the whole reduction is paced inside the lane
    FakeWorker.instances = [];
    const singlePool = new EngineWorkerPool("https://example.test/worker.js", {
        Worker: FakeWorker,
        laneCount: 1,
        resourcePercent: 20,
        mergeIntervalMs: 0,
    });
    assert.equal(singlePool.laneCount, 1);
    singlePool.postMessage({ type: "analyze", id: 1,
        board: new Uint8Array(144), resourcePercent: 20 });
    assert.equal(FakeWorker.instances[0].messages[0].resourcePercent, 20);
    // absent resourcePercent (older callers, tools) stays absent — full speed
    singlePool.postMessage({ type: "analyze", id: 2, board: new Uint8Array(144) });
    assert.equal(FakeWorker.instances[0].messages.at(-1).resourcePercent, undefined);
    singlePool.terminate();
}

// User stop conditions: the first satisfied limit latches the merged snapshot
// as terminal ("stopped", with a reason), broadcasts a stop so every lane
// sleeps, and ignores any later same-position traffic.
{
    const stopCases = [
        { limits: { stopOnZero: true }, moves: [move(0, 0, 0), move(1, 4, 1)],
            reason: "zero" },
        { limits: { maxTimeMs: 500 }, moves: [move(0, 5, 0)], reason: "time" },
        { limits: { maxPositions: 10000 }, moves: [move(0, 5, 0)],
            reason: "positions" },
    ];
    for (const { limits, moves, reason } of stopCases) {
        FakeWorker.instances = [];
        const limitPool = new EngineWorkerPool("https://example.test/worker.js", {
            Worker: FakeWorker,
            laneCount: 2,
            mergeIntervalMs: 0,
        });
        const limitEmitted = [];
        limitPool.onmessage = (event) => limitEmitted.push(event.data);
        limitPool.postMessage({ type: "analyze", id: 7,
            board: new Uint8Array(144), limits });
        FakeWorker.instances[0].emit(laneResult(0, moves));
        const stopped = limitEmitted.at(-1);
        assert.equal(stopped.stats.settled, true);
        assert.equal(stopped.stats.state, "stopped");
        assert.equal(stopped.stats.stopReason, reason);
        assert.ok(FakeWorker.instances.every((worker) => worker.messages.some(
            (message) => message.type === "stop" && message.id === 7)));
        const emissions = limitEmitted.length;
        FakeWorker.instances[1].emit(laneResult(1, moves)); // ignored: terminal
        assert.equal(limitEmitted.length, emissions);
        limitPool.terminate();
    }

    // no limits (or an unlimited analyze) never stops on its own
    FakeWorker.instances = [];
    const freePool = new EngineWorkerPool("https://example.test/worker.js", {
        Worker: FakeWorker,
        laneCount: 1,
        mergeIntervalMs: 0,
    });
    const freeEmitted = [];
    freePool.onmessage = (event) => freeEmitted.push(event.data);
    freePool.postMessage({ type: "analyze", id: 7, board: new Uint8Array(144),
        limits: { stopOnZero: false, maxTimeMs: 0, maxPositions: 0 } });
    FakeWorker.instances[0].emit(laneResult(0, [move(0, 0, 0)]));
    assert.equal(freeEmitted.at(-1).stats.settled, false);
    assert.ok(!FakeWorker.instances[0].messages.some(
        (message) => message.type === "stop"));
    freePool.terminate();
}


// Proof-edge channel and pre-limiter observer (BENCHMARKS.md, proof-edge-v1):
// an edge result merges at once, every merge reaches onMergedResult with its
// identity, sequence and pool clock before the UI limiter, only a new
// milestone (first proven zero, first all-moves proof) or a terminal snapshot
// bypasses the coalesced UI emission, and a terminal board is exact by itself.
{
    FakeWorker.instances = [];
    const edgePool = new EngineWorkerPool("https://example.test/worker.js", {
        Worker: FakeWorker,
        laneCount: 2,
        mergeIntervalMs: 10_000, // nothing reaches the UI unless it bypasses the limiter
    });
    const observed = [];
    const uiEmitted = [];
    edgePool.onMergedResult = (merged) => observed.push(merged);
    edgePool.onmessage = (event) => {
        if (event.data.type === "result") uiEmitted.push(event.data);
    };
    edgePool.postMessage({ type: "analyze", id: 7, board: new Uint8Array(144).fill(1) });
    FakeWorker.instances[0].emit(laneResult(0, [move(0, 5, 0), move(1, 4, 1)]));
    assert.equal(observed.length, 1); // the first result of an analysis is never delayed
    assert.equal(uiEmitted.length, 1);
    assert.deepEqual([observed[0].workerGeneration, observed[0].analysisId, observed[0].sequence],
        [1, 7, 1]);
    assert.ok(observed[0].elapsedMs >= 0);
    FakeWorker.instances[1].emit(laneResult(1, [move(0, 3, 2), move(1, 4, 1)])); // no edge: coalesced
    assert.equal(observed.length, 1);
    FakeWorker.instances[1].emit({ ...laneResult(1, [move(0, 3, 2), move(1, 4, 3)]), edge: true });
    assert.equal(observed.length, 2); // edge: merged immediately for the observer
    assert.equal(observed[1].sequence, 2);
    assert.equal(observed[1].moves.find((m) => m.cell === 1).lower, 3);
    assert.equal(uiEmitted.length, 1); // but no milestone: the UI keeps its cadence
    // cross-lane exactness: lane 0 supplies the score, lane 1 the lower bound
    FakeWorker.instances[0].emit({ ...laneResult(0, [move(0, 2, 0), move(1, 4, 1)]), edge: true });
    FakeWorker.instances[1].emit({ ...laneResult(1, [move(0, 3, 2), move(1, 4, 4, true)]), edge: true });
    assert.equal(observed.length, 4);
    assert.equal(observed[3].moves.find((m) => m.cell === 0).lower, 2);
    assert.equal(observed[3].moves.find((m) => m.cell === 0).exact, true);
    assert.equal(observed[3].stats.allMovesExact, true);
    assert.equal(observed[3].stats.state, "optimal"); // A observed before every lane stopped
    assert.equal(uiEmitted.length, 2); // the all-moves proof bypassed the UI limiter
    assert.equal(uiEmitted[1].sequence, 4);
    FakeWorker.instances[0].emit({ ...laneResult(0, [move(0, 2, 2, true), move(1, 4, 4, true)],
        { settled: true }), edge: true });
    FakeWorker.instances[1].emit({ ...laneResult(1, [move(0, 3, 2), move(1, 4, 4, true)],
        { settled: true }), edge: true });
    assert.equal(observed.at(-1).stats.state, "proven"); // terminal snapshot still goes through
    assert.equal(uiEmitted.at(-1).stats.state, "proven");
    edgePool.terminate();

    // the first proven zero is a milestone: published at once, then latched
    FakeWorker.instances = [];
    const zeroPool = new EngineWorkerPool("https://example.test/worker.js", {
        Worker: FakeWorker,
        laneCount: 1,
        mergeIntervalMs: 10_000,
    });
    const zeroUi = [];
    zeroPool.onmessage = (event) => {
        if (event.data.type === "result") zeroUi.push(event.data);
    };
    zeroPool.postMessage({ type: "analyze", id: 7, board: new Uint8Array(144).fill(1) });
    FakeWorker.instances[0].emit(laneResult(0, [move(0, 5, 0), move(1, 4, 1)]));
    FakeWorker.instances[0].emit({ ...laneResult(0, [move(0, 0, 0, true), move(1, 4, 1)]), edge: true });
    assert.equal(zeroUi.length, 2);
    assert.equal(zeroUi[1].moves[0].score, 0);
    FakeWorker.instances[0].emit({ ...laneResult(0, [move(0, 0, 0, true), move(1, 3, 1)]), edge: true });
    assert.equal(zeroUi.length, 2); // a later edge with the same zero is ordinary progress
    zeroPool.postMessage({ type: "analyze", id: 8, board: new Uint8Array(144).fill(2) });
    FakeWorker.instances[0].emit({ ...laneResult(0, [move(0, 5, 0), move(1, 4, 1)]), id: 8 });
    FakeWorker.instances[0].emit({ ...laneResult(0, [move(0, 0, 0, true), move(1, 4, 1)]), id: 8, edge: true });
    assert.equal(zeroUi.at(-1).sequence, 2); // latches and sequence reset per analysis
    assert.equal(zeroUi.at(-1).moves[0].score, 0);
    zeroPool.terminate();

    // a terminal board has no legal move: exact by itself, with its remaining count
    const terminal = mergeLaneResults([
        { ...laneResult(0, []), remaining: 7, stats: { ...laneResult(0, []).stats, settled: true } },
    ], 1);
    assert.deepEqual([terminal.stats.positionLower, terminal.stats.positionUpper,
        terminal.stats.positionExact, terminal.stats.allMovesExact, terminal.stats.state],
    [7, 7, true, true, "proven"]);
}

console.log("ok    adaptive engine worker pool");
