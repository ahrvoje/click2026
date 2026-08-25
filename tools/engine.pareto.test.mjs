/** Acceptance tests for the proof-pareto-v2 milestone latch and journal recovery. */

import assert from "node:assert/strict";
import { classifyJournal, createMilestoneLatch } from "./engine.pareto.latch.mjs";

// Replay twin: a line is legal when every move is a distinct listed cell; the
// remaining count is the number after the last move, encoded by the test.
const outcomes = new Map();
const replay = (line) => outcomes.get(line.join(",")) ?? -1;
const move = (cell, score, lower, exact, line) => ({ cell, score, lower, exact, line });
const snapshot = (sequence, moves, extra = {}) => ({
    workerGeneration: 1, analysisId: 1, sequence, elapsedMs: sequence * 10,
    moves,
    stats: { cpu: { positions: sequence * 1000 }, gpuStats: { positions: 0 },
        totalPositions: sequence * 1000, allMovesExact: moves.every((m) => m.exact), ...extra },
});
const legalRoots = [3, 9];

// 1. Z latches once and the analysis continues; 2. A latches on the first
// all-exact merge, before any later terminal notification.
{
    const latch = createMilestoneLatch({ legalRoots, replay });
    outcomes.set("3,20,30", 0);
    outcomes.set("9,40", 2);
    assert.equal(latch.observe(snapshot(1, [move(3, 1, 0, false, [3, 20]), move(9, 2, 0, false, [9, 40])])),
        "progress");
    assert.equal(latch.observe(snapshot(2, [move(3, 0, 0, true, [3, 20, 30]), move(9, 2, 0, false, [9, 40])])),
        "zero");
    assert.deepEqual(latch.state.Z, { sequence: 2, elapsedMs: 20, cpuPositions: 2000, gpuPositions: 0,
        totalPositions: 2000, beamPositions: null, exactPositions: null, playoutPositions: null,
        rootCell: 3, line: [3, 20, 30] });
    assert.equal(latch.observe(snapshot(3, [move(3, 0, 0, true, [3, 20, 30]), move(9, 2, 1, false, [9, 40])])),
        "progress");
    assert.equal(latch.state.Z.sequence, 2, "Z relatched");
    assert.equal(latch.observe(snapshot(4, [move(3, 0, 0, true, [3, 20, 30]), move(9, 2, 2, true, [9, 40])],
        { settled: false, state: "optimal" })), "all-exact");
    assert.equal(latch.state.A.sequence, 4);
    assert.equal(latch.state.done, true);
    assert.equal(latch.observe(snapshot(5, [move(3, 0, 0, true, [3, 20, 30]), move(9, 2, 2, true, [9, 40])],
        { settled: true, state: "proven" })), "ignored", "A latched again on the proven snapshot");
    assert.deepEqual(latch.state.valuesByRoot, {
        3: { lower: 0, score: 0, exact: true, line: "3,20,30" },
        9: { lower: 2, score: 2, exact: true, line: "9,40" },
    });
}

// 3. A positive optimal result does not produce Z.
{
    const latch = createMilestoneLatch({ legalRoots, replay });
    outcomes.set("3,21", 1);
    outcomes.set("9,41", 3);
    assert.equal(latch.observe(snapshot(1, [move(3, 1, 1, true, [3, 21]), move(9, 3, 3, true, [9, 41])])),
        "all-exact");
    assert.equal(latch.state.Z, null);
}

// 4. An invalid zero line fails the case; 9. the root move is applied once —
// a line that repeats its root cannot replay.
{
    const latch = createMilestoneLatch({ legalRoots, replay });
    assert.equal(latch.observe(snapshot(1, [move(3, 0, 0, true, [3, 3, 20]), move(9, 2, 0, false, [9, 40])])),
        "fail");
    assert.equal(latch.state.failureKind, "invalid-zero-line");
    assert.equal(latch.observe(snapshot(2, [move(3, 0, 0, true, [3, 20, 30]), move(9, 2, 0, false, [9, 40])])),
        "ignored");
}

// 5. A missing (or duplicated, or foreign) root fails the case.
{
    for (const moves of [
        [move(3, 1, 0, false, [3, 20])],
        [move(3, 1, 0, false, [3, 20]), move(3, 1, 0, false, [3, 20])],
        [move(3, 1, 0, false, [3, 20]), move(9, 2, 0, false, [9, 40]), move(5, 2, 0, false, [5])],
    ]) {
        const latch = createMilestoneLatch({ legalRoots, replay });
        assert.equal(latch.observe(snapshot(1, moves)), "fail");
        assert.equal(latch.state.failureKind, "root-set-mismatch");
    }
}

// 6. A lane restart (worker generation change) is counted for the profile rule.
{
    const latch = createMilestoneLatch({ legalRoots, replay });
    latch.observe(snapshot(1, [move(3, 1, 0, false, [3, 20]), move(9, 2, 0, false, [9, 40])]));
    latch.observe({ ...snapshot(2, [move(3, 1, 0, false, [3, 20]), move(9, 2, 0, false, [9, 40])]),
        workerGeneration: 2 });
    assert.equal(latch.state.laneRestartCount, 1);
}

// 7. Stale, duplicate or foreign-analysis sequences cannot relatch a milestone.
{
    const latch = createMilestoneLatch({ legalRoots, replay });
    outcomes.set("3,20,30", 0);
    latch.observe(snapshot(5, [move(3, 0, 0, true, [3, 20, 30]), move(9, 2, 0, false, [9, 40])]));
    assert.equal(latch.observe(snapshot(5, [move(3, 0, 0, true, [3, 20, 30]), move(9, 2, 0, false, [9, 40])])),
        "ignored");
    assert.equal(latch.observe(snapshot(4, [move(3, 0, 0, true, [3, 20, 30]), move(9, 2, 0, false, [9, 40])])),
        "ignored");
    assert.equal(latch.observe({ ...snapshot(6, [move(3, 0, 0, true, [3, 20, 30]), move(9, 2, 2, true, [9, 40])]),
        analysisId: 2 }), "ignored");
    assert.equal(latch.state.staleSnapshots, 2);
    assert.equal(latch.state.Z.sequence, 5);
    assert.equal(latch.state.A, null);
}

// An exact flag that contradicts the numeric interval is a protocol error.
{
    const latch = createMilestoneLatch({ legalRoots, replay });
    assert.equal(latch.observe(snapshot(1, [move(3, 1, 0, true, [3, 21]), move(9, 3, 3, true, [9, 41])])),
        "fail");
    assert.equal(latch.state.failureKind, "exact-flag-contradiction");
}

// 8. An unmatched case-start survives as an interrupted, censored case.
{
    const start = { recordType: "case-start", runId: "r1", orderIndex: 1, case: "x",
        environment: { build: "candidate" } };
    const done = { recordType: "case-start", runId: "r1", orderIndex: 2, case: "y",
        environment: { build: "candidate" } };
    const result = { recordType: "case-result", runId: "r1", orderIndex: 2, case: "y",
        runOutcome: "completed", environment: { build: "candidate" } };
    const classified = classifyJournal([start, done, result]);
    assert.equal(classified.results.length, 1);
    assert.equal(classified.interrupted.length, 1);
    assert.equal(classified.interrupted[0].case, "x");
    assert.equal(classified.interrupted[0].runOutcome, "interrupted");
    assert.equal(classified.interrupted[0].A.status, "censored");
}

console.log("ok    proof-pareto-v2 milestone latch and journal recovery");
