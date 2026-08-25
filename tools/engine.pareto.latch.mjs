/**
 * Click2026 — proof-pareto-v2 milestone latch (browser-safe, pure).
 *
 * One implementation of the Z/A predicates of docs/BENCHMARKS.md, shared by
 * the in-page measurement of engine.pareto.bench.mjs and the Node tests.
 * `replay(line)` must return the remaining cells after replaying `line` from
 * the case board through the independent JS rules, or -1 for an illegal move.
 *
 * Copyright 2014-2026, Hrvoje Abraham ahrvoje@gmail.com
 * Released under the MIT license.
 */

export function createMilestoneLatch({ legalRoots, replay, analysisId = 1 }) {
    const legal = new Set(legalRoots);
    const countersOf = (m) => ({
        sequence: m.sequence,
        elapsedMs: m.elapsedMs,
        cpuPositions: m.stats.cpu?.positions ?? m.stats.nodes ?? 0,
        gpuPositions: m.stats.gpuStats?.positions ?? 0,
        totalPositions: m.stats.totalPositions ?? 0,
        // diagnostics: how the CPU work splits (never a Pareto coordinate)
        beamPositions: m.stats.cpu?.beamPositions ?? null,
        exactPositions: m.stats.cpu?.exactPositions ?? null,
        playoutPositions: m.stats.cpu?.playoutPositions ?? null,
    });
    const state = {
        Z: null, A: null, latest: null, workerGeneration: null, laneRestartCount: 0,
        staleSnapshots: 0, mergeCount: 0, stopReason: null, valuesByRoot: null,
        failureKind: null, done: false,
    };
    let lastSequence = 0;
    const fail = (kind) => {
        state.failureKind = kind;
        state.done = true;
        return "fail";
    };

    return {
        state,
        // Returns "ignored", "progress", "zero", "all-exact" or "fail".
        observe(m) {
            if (state.done) return "ignored";
            if (m.analysisId !== analysisId) return "ignored";
            if (state.workerGeneration === null) {
                state.workerGeneration = m.workerGeneration;
            } else if (m.workerGeneration !== state.workerGeneration) {
                state.laneRestartCount++;
                state.workerGeneration = m.workerGeneration;
            }
            if (!(m.sequence > lastSequence)) {
                state.staleSnapshots++;
                return "ignored";
            }
            lastSequence = m.sequence;
            state.mergeCount = m.sequence;
            state.latest = countersOf(m);
            if (m.stats.stopReason) state.stopReason = m.stats.stopReason;

            const cells = m.moves.map((move) => move.cell);
            if (cells.length !== legal.size || new Set(cells).size !== cells.length ||
                cells.some((cell) => !legal.has(cell))) {
                return fail("root-set-mismatch");
            }
            let event = "progress";
            if (state.Z === null) {
                const zero = m.moves.find((move) => move.score === 0 && move.exact === true &&
                    move.line[0] === move.cell);
                if (zero) {
                    if (replay(zero.line) !== 0) return fail("invalid-zero-line");
                    state.Z = { ...countersOf(m), rootCell: zero.cell, line: zero.line.slice() };
                    event = "zero";
                }
            }
            if (m.stats.allMovesExact === true) {
                if (!m.moves.every((move) => move.exact === true && move.lower === move.score)) {
                    return fail("exact-flag-contradiction");
                }
                if (m.moves.some((move) => move.line[0] !== move.cell ||
                    replay(move.line) !== move.score)) {
                    return fail("invalid-line");
                }
                state.A = countersOf(m);
                state.valuesByRoot = Object.fromEntries(m.moves.map((move) => [move.cell, {
                    lower: move.lower, score: move.score, exact: move.exact,
                    line: move.line.join(","),
                }]));
                state.done = true;
                event = "all-exact";
            }
            return event;
        },
    };
}

// Journal recovery: every case-start needs one case-result with the same run
// and order index. An unmatched start is an interrupted case, never a
// completion; it stays in the file and in every summary.
export function classifyJournal(records) {
    const results = records.filter((record) => record.recordType === "case-result");
    const completed = new Set(results.map((record) => `${record.runId}/${record.orderIndex}`));
    const interrupted = records.filter((record) => record.recordType === "case-start" &&
        !completed.has(`${record.runId}/${record.orderIndex}`))
        .map((record) => ({ ...record, recordType: "case-result", runOutcome: "interrupted",
            failureKind: "unmatched-case-start",
            Z: { status: "censored" }, A: { status: "censored" } }));
    return { results, interrupted };
}
