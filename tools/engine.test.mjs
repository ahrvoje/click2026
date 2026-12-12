/**
 * Click2026 — engine test suite (Node).
 *
 * Proves the WASM engine equivalent to the reference rules in
 * src/scripts/board.js and validates search results by replaying every
 * claimed line through the JS rules:
 *
 *   1. rule equivalence on random boards (groups, moves, enumeration order)
 *   2. full random playthroughs staying bit-identical in both implementations
 *   3. beam search: every root score must replay to its claimed final
 *   4. playout determinism (fixed seed -> fixed line -> fixed final)
 *   5. exact solver vs brute force on small boards
 *   6. example games from click.js analyzed end to end
 *
 * Run: npm run test:engine
 *
 * Copyright 2014-2026, Hrvoje Abraham ahrvoje@gmail.com
 * Released under the MIT license.
 */

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const assetSourcePaths = {
    index: "src/index.html",
    main: "src/scripts/main.js",
    click: "src/scripts/click.js",
    ui: "src/scripts/engine-ui.js",
    worker: "src/scripts/engine/worker.js",
    e2e: "tools/engine.e2e.mjs",
};
const assetSources = Object.fromEntries(await Promise.all(
    Object.entries(assetSourcePaths).map(async ([name, path]) =>
        [name, await readFile(join(root, path), "utf8")])),
);

const { SIZE, clonePosition, extractGroup, removeGroup, enumerateGroups } =
    await import("../src/scripts/board.js");
const { Game } = await import("../src/scripts/game.js");
const {
    createSearchProgress,
    recordSearchPass,
    settlementReady,
    summarizePositionProof,
    analysisState,
    canTransferExactSuffix,
    caretakerProofCandidates,
    exactCandidateOrder,
    mirrorClickedPrefixTasks,
    positionProofCandidates,
    prefixTaskOwner,
    remainingAfterMove,
    roundRobinPrefixTasks,
    shouldGpuCaretake,
} =
    await import("../src/scripts/engine/schedule.js");

// --- wasm setup -------------------------------------------------------------

const wasmAsset = process.env.ENGINE_TEST_WASM || "src/scripts/engine/engine.wasm";
const wasmBytes = await readFile(join(root, wasmAsset));
const { instance } = await WebAssembly.instantiate(wasmBytes, {
    env: { abort: () => { throw new Error("wasm abort"); } },
});
const eng = instance.exports;
const IO = eng.ioPtr();

const mem = () => new Uint8Array(eng.memory.buffer);
const memU32 = () => new Uint32Array(eng.memory.buffer);
const memI32 = () => new Int32Array(eng.memory.buffer);

// --- helpers ----------------------------------------------------------------

// deterministic RNG for reproducible tests
function mulberry32(seed) {
    return () => {
        seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const cellOf = ([x, y]) => x * SIZE + y;
const fieldOf = (cell) => [Math.floor(cell / SIZE), cell % SIZE];

function positionToBytes(position) {
    const bytes = new Uint8Array(144);
    for (let i = 0; i < SIZE; i++) {
        for (let j = 0; j < SIZE; j++) {
            bytes[i * SIZE + j] = position[i]?.[j] ?? 0;
        }
    }
    return bytes;
}

function bytesToPosition(bytes) {
    return Array.from({ length: SIZE }, (_, i) =>
        Array.from({ length: SIZE }, (_, j) => bytes[i * SIZE + j]));
}

function randomPosition(rnd) {
    return Array.from({ length: SIZE }, () =>
        Array.from({ length: SIZE }, () => Math.floor(rnd() * 5) + 1));
}

// plays `steps` random legal moves on a copy, returns the resulting position
function randomlyPlayed(position, rnd, steps) {
    const pos = clonePosition(position);
    for (let s = 0; s < steps; s++) {
        const groups = enumerateGroups(pos);
        if (groups.length === 0) break;
        const group = groups[Math.floor(rnd() * groups.length)];
        removeGroup(pos, group.cells);
    }
    return pos;
}

function setIOBoard(position) {
    mem().set(positionToBytes(position), IO);
}

function readIOBoard() {
    return bytesToPosition(mem().slice(IO, IO + 144));
}

const remainingOf = (position) =>
    position.flat().reduce((n, v) => n + (v > 0 ? 1 : 0), 0);

// replays a move line (cell indices) through the JS rules; returns final
// remaining, or -1 if any move is illegal
function replayLine(position, line) {
    const pos = clonePosition(position);
    for (const cell of line) {
        const group = extractGroup(pos, fieldOf(cell));
        if (group.length < 2) return -1;
        removeGroup(pos, group);
    }
    return remainingOf(pos);
}

// parses a collect() snapshot from wasm IO — layout documented in asm/engine.ts
function collectResults() {
    const len = eng.collect();
    const bytes = mem().slice(IO, IO + len);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    const rootCount = view.getUint32(0, true);
    const stats = {
        nodes: view.getUint32(4, true) + view.getUint32(8, true) * 2 ** 32,
        depth: view.getUint32(12, true),
        width: view.getUint32(16, true),
        remaining: view.getUint32(20, true),
    };

    const roots = [];
    let at = 24;
    for (let k = 0; k < rootCount; k++) {
        roots.push({
            rep: bytes[at], color: bytes[at + 1], size: bytes[at + 2],
            exact: bytes[at + 3] !== 0, best: view.getInt32(at + 4, true),
        });
        at += 8;
    }
    for (let k = 0; k < rootCount; k++) {
        const n = bytes[at++];
        roots[k].cells = Array.from(bytes.slice(at, at + n));
        at += n;
    }
    for (let k = 0; k < rootCount; k++) {
        const n = bytes[at++];
        roots[k].line = Array.from(bytes.slice(at, at + n));
        at += n;
    }

    if (bytes.length >= at + 40 && view.getUint32(at, true) === 0x32544154) {
        const u64 = (offset) => view.getUint32(offset, true) +
            view.getUint32(offset + 4, true) * 2 ** 32;
        stats.flags = view.getUint32(at + 4, true);
        stats.beamPositions = u64(at + 8);
        stats.exactPositions = u64(at + 16);
        stats.playoutPositions = u64(at + 24);
        stats.playouts = u64(at + 32);
    }

    return { stats, roots };
}

// --- test runner ------------------------------------------------------------

let failures = 0;

function check(ok, title, detail) {
    if (!ok) {
        failures++;
        console.error(`FAIL  ${title}`);
        if (detail !== undefined) console.error("      " + JSON.stringify(detail));
    }
}

function suite(name, fn) {
    const before = failures;
    const t0 = performance.now();
    fn();
    const dt = (performance.now() - t0).toFixed(0);
    console.log(`${failures === before ? "ok  " : "FAIL"}  ${name} (${dt} ms)`);
}

// --- 1 + 2: rule equivalence ------------------------------------------------

suite("rule equivalence on random boards", () => {
    const rnd = mulberry32(20260711);

    for (let iter = 0; iter < 400; iter++) {
        const depth = Math.floor(rnd() * 30);
        const position = randomlyPlayed(randomPosition(rnd), rnd, depth);

        // group extraction at every cell
        setIOBoard(position);
        for (let probe = 0; probe < 10; probe++) {
            const cell = Math.floor(rnd() * 144);
            const jsGroup = extractGroup(position, fieldOf(cell)).map(cellOf).sort((a, b) => a - b);
            const n = eng.testGroup(cell);
            const wasmGroup = Array.from(mem().slice(IO + 256, IO + 256 + n)).sort((a, b) => a - b);
            check(JSON.stringify(jsGroup) === JSON.stringify(wasmGroup),
                "extractGroup mismatch", { iter, cell, jsGroup, wasmGroup });
        }

        // enumeration: same groups, same order, same reps
        setIOBoard(position);
        const jsGroups = enumerateGroups(position);
        const n = eng.testEnumerate();
        check(n === jsGroups.length, "enumerate count mismatch", { iter, n, js: jsGroups.length });
        for (let g = 0; g < Math.min(n, jsGroups.length); g++) {
            const rep = mem()[IO + 256 + g];
            const size = mem()[IO + 512 + g];
            check(rep === cellOf(jsGroups[g].rep) && size === jsGroups[g].cells.length,
                "enumerate group mismatch", { iter, g, rep, jsRep: cellOf(jsGroups[g].rep) });
        }

        // full playthrough with random moves, boards compared after every move
        const pos = clonePosition(position);
        setIOBoard(pos);
        for (;;) {
            const groups = enumerateGroups(pos);
            if (groups.length === 0) break;
            const group = groups[Math.floor(rnd() * groups.length)];
            const clicked = group.cells[Math.floor(rnd() * group.cells.length)];

            removeGroup(pos, extractGroup(pos, clicked));
            const removed = eng.testApply(cellOf(clicked));

            check(removed === group.cells.length, "removed size mismatch", { iter, removed });
            check(JSON.stringify(readIOBoard()) === JSON.stringify(pos),
                "board mismatch after move", { iter, clicked });
        }
    }
});

suite("group masks cross column seams without row wrap", () => {
    // A solid board, a winding component that leaves and re-enters each
    // strip, and an isolated last row matching the next column's bottom.
    const solid = Array.from({ length: SIZE }, () => Array(SIZE).fill(1));
    const snake = solid.map((col, x) => col.map((_, y) =>
        y % 2 === 0 || x === (y % 4 === 1 ? SIZE - 1 : 0) ? 1 : 2 + x % 2));
    const isolated = solid.map((col, x) => col.map((_, y) => 1 + (x + y) % 2));
    for (const position of [solid, snake, isolated]) {
        setIOBoard(position);
        const groups = enumerateGroups(position);
        const n = eng.testEnumerate();
        check(n === groups.length, "edge mask group count", { n, expected: groups.length });
        groups.forEach((g, i) => {
            check(mem()[IO + 256 + i] === cellOf(g.rep) &&
                mem()[IO + 512 + i] === g.cells.length, "edge mask group mismatch", { i });
        });
        eng.setBoard();
        for (const row of collectResults().roots) {
            check(replayLine(position, row.line) === row.best, "greedy seam line", row);
        }
    }
});

// --- 3: beam search achievability --------------------------------------------

suite("beam search: every score replays to its claimed final", () => {
    const rnd = mulberry32(77);

    for (let iter = 0; iter < 12; iter++) {
        const position = randomlyPlayed(randomPosition(rnd), rnd, Math.floor(rnd() * 20));
        setIOBoard(position);
        const rootCount = eng.setBoard();

        const jsGroups = enumerateGroups(position);
        check(rootCount === jsGroups.length, "root count mismatch", { iter, rootCount });

        for (const width of [8, 32, 128]) {
            eng.beamBegin(width, 0);
            while (eng.beamStep(50000) === 0) { /* run pass to completion */ }
        }
        eng.beamBegin(256, 12345); // one stochastic pass
        while (eng.beamStep(50000) === 0) { /* run */ }

        const { roots, stats } = collectResults();
        check(stats.remaining === remainingOf(position), "remaining mismatch", { iter });

        for (const r of roots) {
            check(r.best < 1e9 && r.line.length > 0, "root without result", { iter, r });
            check(r.line[0] === r.rep, "line does not start with the root move", { iter, r });
            const replayed = replayLine(position, r.line);
            check(replayed === r.best, "score does not replay", { iter, rep: r.rep, best: r.best, replayed });

            const jsGroup = extractGroup(position, fieldOf(r.rep));
            check(r.size === jsGroup.length && r.color === position[fieldOf(r.rep)[0]][fieldOf(r.rep)[1]],
                "root group metadata mismatch", { iter, r });
            check(JSON.stringify([...r.cells].sort((a, b) => a - b)) ===
                JSON.stringify(jsGroup.map(cellOf).sort((a, b) => a - b)),
                "root group cells mismatch", { iter, rep: r.rep });
        }
    }
});

suite("parallel beam partitions and GPU candidate bridge preserve the rules", () => {
    const position = randomPosition(mulberry32(20260713));
    const lanes = 4;

    for (let lane = 0; lane < lanes; lane++) {
        setIOBoard(position);
        eng.setBoard();
        const before = collectResults().roots;
        eng.beamBeginPartition(128, lane + 1, lane, lanes);
        while (eng.beamStep(100000) === 0) { /* run */ }
        const { roots: after, stats } = collectResults();
        for (let k = 0; k < after.length; k++) {
            if (k % lanes === lane) continue;
            check(after[k].best === before[k].best &&
                JSON.stringify(after[k].line) === JSON.stringify(before[k].line),
            "partition changed a root owned by another lane",
            { lane, rep: before[k].rep, before: before[k].best, after: after[k].best });
        }
        check(stats.nodes === stats.beamPositions + stats.exactPositions + stats.playoutPositions,
            "telemetry footer does not reconcile", stats);
    }

    // The bridge materializes exactly the JS root child and second-ply boards
    // consumed by the heuristic-only GPU feature kernel.
    setIOBoard(position);
    eng.setBoard();
    const roots = collectResults().roots;
    for (let k = 0; k < Math.min(5, roots.length); k++) {
        const rootChild = clonePosition(position);
        removeGroup(rootChild, extractGroup(rootChild, fieldOf(roots[k].rep)));
        const jsSeconds = enumerateGroups(rootChild);
        const n = eng.childGroupsToIO(k);
        const wasmSeconds = Array.from(mem().slice(IO + 256, IO + 256 + n));
        const wasmSecondSizes = Array.from(mem().slice(IO + 512, IO + 512 + n));
        check(JSON.stringify(wasmSeconds) === JSON.stringify(jsSeconds.map((group) => cellOf(group.rep))),
            "GPU bridge second-ply enumeration mismatch", { k, wasmSeconds });
        check(JSON.stringify(wasmSecondSizes) === JSON.stringify(jsSeconds.map((group) => group.cells.length)),
            "GPU bridge second-ply size metadata mismatch", { k, wasmSecondSizes });
        check(JSON.stringify(Array.from(mem().slice(IO, IO + 144))) ===
            JSON.stringify(Array.from(positionToBytes(rootChild))),
        "GPU bridge root-child board mismatch", { k });

        for (let g = 0; g < Math.min(3, jsSeconds.length); g++) {
            const grandchild = clonePosition(rootChild);
            removeGroup(grandchild, jsSeconds[g].cells);
            check(eng.grandchildToIO(k, cellOf(jsSeconds[g].rep)) === 1,
                "GPU bridge rejected a legal second move", { k, g });
            check(JSON.stringify(Array.from(mem().slice(IO, IO + 144))) ===
                JSON.stringify(Array.from(positionToBytes(grandchild))),
            "GPU bridge grandchild board mismatch", { k, g });
        }
    }
});

suite("explicit second-ply beams lift clicked-child clearing corridors", () => {
    const game = new Game("?v=5&g=Bp-rtMfMUUaxsQwaoLBDFQp4_m1oPxZc7RzdEmIsH6ErajTAL9v9H5JAlMB");
    const position = game.getStartPosition();
    const lanes = 144; // one stable enumeration-ordinal partition per lane
    const cases = [
        { parent: 27, second: 89, width: 128, seed: 0 },
        { parent: 86, second: 87, width: 512, seed: 0 },
        { parent: 60, second: 1, width: 2048, seed: 2 },
        { parent: 126, second: 1, width: 2048, seed: 0 },
    ];

    for (const spec of cases) {
        setIOBoard(position);
        eng.setBoard();
        const before = collectResults().roots;
        const k = before.findIndex((root) => root.rep === spec.parent);
        check(k >= 0, "second-ply fixture lost its parent root", spec);
        if (k < 0) continue;

        eng.beamBeginRootChild(k, spec.second, spec.width, spec.seed);
        while (eng.beamStep(400_000) === 0) { /* complete the single-prefix beam */ }

        const after = collectResults().roots;
        const result = after[k];
        check(result.best === 0 && result.exact,
            "single-prefix beam missed its clearing corridor", { spec, result });
        check(result.line[0] === spec.parent && result.line[1] === spec.second,
            "single-prefix beam lost a prefix edge", { spec, line: result.line });
        check(replayLine(position, result.line) === 0,
            "single-prefix beam line does not replay", { spec, result });

        for (let i = 0; i < after.length; i++) {
            if (i === k) continue;
            check(after[i].best === before[i].best && after[i].exact === before[i].exact &&
                JSON.stringify(after[i].line) === JSON.stringify(before[i].line),
            "single-prefix beam modified an unrelated root",
            { spec, i, before: before[i], after: after[i] });
        }

        // A proved parent is an inactive no-op, even if a scheduler submits a
        // queued partition after receiving the proof.
        const proved = JSON.stringify(after);
        eng.beamBeginRootChild(k, spec.second, spec.width, spec.seed);
        check(eng.beamStep(1) === 1,
            "proved single-prefix beam remained active", spec);
        check(JSON.stringify(collectResults().roots) === proved,
            "proved single-prefix beam changed the table", spec);
    }

    // Invalid roots and lanes which own no second move must abandon any prior
    // pass and leave the complete result table untouched.
    setIOBoard(position);
    eng.setBoard();
    const before = collectResults().roots;
    const beforeJSON = JSON.stringify(before);
    eng.beamBeginRootChild(-1, 89, 128, 0);
    check(eng.beamStep(1) === 1 && JSON.stringify(collectResults().roots) === beforeJSON,
        "invalid single-prefix parent was not an inactive no-op");

    const k = before.findIndex((root) => root.rep === 27);
    eng.beamBeginRootChild(k, 255, 128, 0);
    check(eng.beamStep(1) === 1 && JSON.stringify(collectResults().roots) === beforeJSON,
        "illegal single-prefix second move was not an inactive no-op");
    eng.beamBeginRootChild(k, 89, 0, 0);
    check(eng.beamStep(1) === 1 && JSON.stringify(collectResults().roots) === beforeJSON,
        "zero-width single-prefix beam was not an inactive no-op");

    const secondCount = eng.childGroupsToIO(k);
    const emptyLane = Array.from({ length: lanes }, (_, lane) => lane)
        .find((lane) => lane >= secondCount);
    check(emptyLane !== undefined, "fixture has no empty second-move partition");
    if (emptyLane !== undefined) {
        eng.beamBeginRootChildrenPartition(k, 128, 0, emptyLane, lanes);
        check(eng.beamStep(1) === 1 && JSON.stringify(collectResults().roots) === beforeJSON,
            "empty second-ply partition was not an inactive no-op", { emptyLane });
    }
});

suite("forced-prefix target seeks cannot be starved by sibling branches", () => {
    const game = new Game("?v=5&g=Bp-rtMfMUUaxsQwaoLBDFQp4_m1oPxZc7RzdEmIsH6ErajTAL9v9H5JAlMB");
    const position = game.getStartPosition();
    const cases = [
        { parent: 60, second: 1, budget: 700_000 },
        { parent: 86, second: 91, budget: 70_000 },
        { parent: 126, second: 28, budget: 900_000 },
    ];

    for (const spec of cases) {
        setIOBoard(position);
        eng.setBoard();
        const before = collectResults();
        const k = before.roots.findIndex((root) => root.rep === spec.parent);
        check(k >= 0, "forced-prefix fixture lost its parent root", spec);
        if (k < 0) continue;

        check(eng.exactBeginRootChildSeek(k, spec.second, spec.budget, 0) === 1,
            "forced-prefix target seek rejected a legal prefix", spec);
        let result = -1;
        while (result === -1) result = eng.exactStep(60_000);
        const searched = collectResults();
        check(result === 0, "forced-prefix target seek missed zero", { spec, result });
        check(searched.stats.nodes - before.stats.nodes <= spec.budget,
            "forced-prefix target seek exceeded its deterministic budget",
            { spec, nodes: searched.stats.nodes - before.stats.nodes });

        // A caller cannot attach the live witness to a different second move.
        const beforeMismatch = JSON.stringify(searched.roots);
        check(eng.exactCommitRootChild(k, spec.second + 1) > SIZE * SIZE,
            "mismatched forced-prefix commit was accepted", spec);
        check(JSON.stringify(collectResults().roots) === beforeMismatch,
            "mismatched forced-prefix commit changed the table", spec);

        check(eng.exactCommitRootChild(k, spec.second) === 0,
            "forced-prefix witness did not commit its score", spec);
        const after = collectResults().roots;
        check(after[k].best === 0 && after[k].exact,
            "forced-prefix zero did not prove the parent bound", { spec, root: after[k] });
        check(after[k].line[0] === spec.parent && after[k].line[1] === spec.second,
            "forced-prefix exact line lost a prefix edge", { spec, line: after[k].line });
        check(replayLine(position, after[k].line) === 0,
            "forced-prefix exact line does not replay", { spec, root: after[k] });
        for (let i = 0; i < after.length; i++) {
            if (i === k) continue;
            check(after[i].best === before.roots[i].best &&
                after[i].exact === before.roots[i].exact &&
                JSON.stringify(after[i].line) === JSON.stringify(before.roots[i].line),
            "forced-prefix commit modified an unrelated root",
            { spec, i, before: before.roots[i], after: after[i] });
        }

        const committed = JSON.stringify(after);
        check(eng.exactMergeChild(k) > SIZE * SIZE && eng.exactMerge() > SIZE * SIZE,
            "consumed forced-prefix state remained mergeable as a whole-child proof", spec);
        const unrelated = after.findIndex((root, index) => index !== k && !root.exact);
        if (unrelated >= 0) eng.exactCommitChild(unrelated);
        check(JSON.stringify(collectResults().roots) === committed,
            "consumed forced-prefix witness was reusable on an unrelated root", spec);
        check(eng.exactCommitRootChild(k, spec.second) > SIZE * SIZE &&
            JSON.stringify(collectResults().roots) === committed,
        "stale forced-prefix commit was not a no-op", spec);
    }

    // Solving one positive second branch supplies an upper bound, not a proof
    // of the parent child position: an unvisited sibling can still do better.
    setIOBoard(position);
    eng.setBoard();
    let roots = collectResults().roots;
    let k = roots.findIndex((root) => root.rep === 60);
    check(eng.exactBeginRootChildSeek(k, 1, 700_000, 1) === 1,
        "positive forced-prefix seek did not start");
    let positive = -1;
    while (positive === -1) positive = eng.exactStep(60_000);
    check(positive === 1 && eng.exactCommitRootChild(k, 1) === 1,
        "positive forced-prefix witness did not commit", { positive });
    roots = collectResults().roots;
    check(roots[k].best === 1 && !roots[k].exact && eng.getRootLower(k) === 0,
        "one positive branch incorrectly proved its parent", roots[k]);
    check(replayLine(position, roots[k].line) === 1,
        "positive forced-prefix line does not replay", roots[k]);

    // Exhausting a budget without a terminal witness is not evidence, and an
    // illegal begin invalidates any earlier live prefix identity.
    setIOBoard(position);
    eng.setBoard();
    const before = collectResults().roots;
    const beforeJSON = JSON.stringify(before);
    k = before.findIndex((root) => root.rep === 60);
    check(eng.exactBeginRootChildSeek(k, 1, 0, 0) === 1,
        "zero-budget forced-prefix seek did not start");
    check(eng.exactStep(60_000) === -2,
        "zero-budget forced-prefix seek did not exhaust");
    check(eng.exactCommitRootChild(k, 1) > SIZE * SIZE &&
        JSON.stringify(collectResults().roots) === beforeJSON,
    "budget exhaustion without a witness changed the root table");

    check(eng.exactBeginRootChildSeek(k, 1, 700_000, 0) === 1,
        "stale-identity setup seek did not start");
    check(eng.exactBeginRootChildSeek(k, 255, 700_000, 0) === 0,
        "illegal forced-prefix second move was accepted");
    check(eng.exactCommitRootChild(k, 1) > SIZE * SIZE &&
        JSON.stringify(collectResults().roots) === beforeJSON,
    "illegal begin left a stale committable prefix");
});

suite("arbitrary prefixes reproduce visible-board search semantics", () => {
    const game = new Game("?v=5&g=c8_xC_qbkOmoL9PZI-OPrF1IvXT0gZS4-eB6ANOq1WKyA6e1WMZK-_U0qw4HFOrYA0HyOF3Gd0XWMZZfgVegxTEykEHwefiPh");
    let node = game.getRoot();
    for (const child of [0, 0, 0, 0, 0, 1]) node = node.children[child];
    game.focusNode(node);
    const position = game.getCurrentPosition();

    const positionAfter = (line) => {
        const next = clonePosition(position);
        for (const cell of line) {
            const group = extractGroup(next, fieldOf(cell));
            check(group.length >= 2, "arbitrary-prefix fixture contains an illegal move",
                { line, cell });
            if (group.length < 2) break;
            removeGroup(next, group);
        }
        return next;
    };

    setIOBoard(position);
    eng.setBoard();
    let roots = collectResults().roots;
    const fa = roots.findIndex((root) => root.rep === 60);
    check(fa >= 0, "arbitrary-prefix fixture lost FA");
    if (fa < 0) return;

    // Enumeration writes the fully materialized board and the next-root table
    // while retaining the IO prefix long enough to replay-validate it.
    const faAc = positionAfter([60, 2]);
    const jsNext = enumerateGroups(faAc);
    mem().set(Uint8Array.from([2]), IO);
    const count = eng.prefixGroupsToIO(fa, 1);
    check(count === jsNext.length, "prefix next-group count differs from visible board",
        { count, expected: jsNext.length });
    check(JSON.stringify(Array.from(mem().slice(IO, IO + SIZE * SIZE))) ===
        JSON.stringify(Array.from(positionToBytes(faAc))),
    "prefix bridge materialized the wrong board");
    check(JSON.stringify(Array.from(mem().slice(IO + 256, IO + 256 + count))) ===
        JSON.stringify(jsNext.map((group) => cellOf(group.rep))) &&
        JSON.stringify(Array.from(mem().slice(IO + 512, IO + 512 + count))) ===
        JSON.stringify(jsNext.map((group) => group.cells.length)),
    "prefix bridge next-group metadata differs from visible roots");

    // Its one-ply greedy lift must equal setBoard's root baselines on that
    // visible virtual board, modulo a better line already known elsewhere
    // below FA. Only FA may change.
    setIOBoard(faAc);
    eng.setBoard();
    const visibleBest = Math.min(...collectResults().roots.map((root) => root.best));
    setIOBoard(position);
    eng.setBoard();
    const beforeGreedy = collectResults().roots;
    mem().set(Uint8Array.from([2]), IO);
    const greedy = eng.probeRootPrefixTable(fa, 1);
    const afterGreedy = collectResults().roots;
    check(greedy === Math.min(beforeGreedy[fa].best, visibleBest),
        "prefix greedy table differs from visible-board baselines",
        { greedy, parent: beforeGreedy[fa].best, visibleBest });
    check(replayLine(position, afterGreedy[fa].line) === afterGreedy[fa].best,
        "prefix greedy lift produced a non-replayable line", afterGreedy[fa]);
    if (afterGreedy[fa].best < beforeGreedy[fa].best) {
        check(afterGreedy[fa].line[0] === 60 && afterGreedy[fa].line[1] === 2,
            "prefix greedy lift lost its fixed moves", afterGreedy[fa]);
    }
    for (let i = 0; i < afterGreedy.length; i++) {
        if (i === fa) continue;
        check(JSON.stringify(afterGreedy[i]) === JSON.stringify(beforeGreedy[i]),
            "prefix greedy lift modified an unrelated root", { i });
    }

    // Hard and soft playouts must use the tabu color of the board after the
    // complete prefix. Compare their final result directly with the standalone
    // visible-board twins for the same seeds.
    const tail = [2, 36];
    const faAcDa = positionAfter([60, ...tail]);
    for (const [soft, seed] of [[false, 0x12345678], [true, 0x13579BDF]]) {
        setIOBoard(faAcDa);
        const expected = soft ? eng.testPlayoutSoft(seed) : eng.testPlayout(seed);

        setIOBoard(position);
        eng.setBoard();
        const before = collectResults().roots;
        mem().set(Uint8Array.from(tail), IO);
        const actual = soft
            ? eng.playoutRootPrefixSoft(fa, tail.length, 1, seed)
            : eng.playoutRootPrefix(fa, tail.length, 1, seed);
        const after = collectResults().roots;
        check(actual === expected, "prefix playout differs from visible-board tabu semantics",
            { soft, seed, actual, expected });
        check(replayLine(position, after[fa].line) === after[fa].best,
            "prefix playout left a non-replayable root line", { soft, root: after[fa] });
        if (after[fa].best < before[fa].best) {
            check(JSON.stringify(after[fa].line.slice(0, 3)) === JSON.stringify([60, 2, 36]),
                "prefix playout lost its fixed moves", { soft, line: after[fa].line });
        }
        for (let i = 0; i < after.length; i++) {
            if (i === fa) continue;
            check(JSON.stringify(after[i]) === JSON.stringify(before[i]),
                "prefix playout modified an unrelated root", { soft, i });
        }
    }

    setIOBoard(position);
    eng.setBoard();
    const unchanged = JSON.stringify(collectResults().roots);
    mem().set(Uint8Array.from([255]), IO);
    const badGroups = eng.prefixGroupsToIO(fa, 1);
    mem().set(Uint8Array.from([255]), IO);
    const badGreedy = eng.probeRootPrefixTable(fa, 1);
    const currentBest = collectResults().roots[fa].best;
    mem().set(Uint8Array.from([255]), IO);
    const badPlayout = eng.playoutRootPrefix(fa, 1, 1, 1);
    check(badGroups === -1 && badGreedy === currentBest && badPlayout > SIZE * SIZE &&
        JSON.stringify(collectResults().roots) === unchanged,
    "illegal arbitrary prefix changed the result table");
});

suite("arbitrary-prefix beam and target search preserve full parent lines", () => {
    const game = new Game("?v=5&g=c8_xC_qbkOmoL9PZI-OPrF1IvXT0gZS4-eB6ANOq1WKyA6e1WMZK-_U0qw4HFOrYA0HyOF3Gd0XWMZZfgVegxTEykEHwefiPh");
    let node = game.getRoot();
    for (const child of [0, 0, 0, 0, 0, 1]) node = node.children[child];
    game.focusNode(node);
    const position = game.getCurrentPosition();

    // FA -> AC -> DA: the visible child finds this exact target in about 218k
    // nodes. A generation token prevents an abandoned begin from stealing or
    // consuming the next begin's witness, and the prefix survives IO reuse.
    setIOBoard(position);
    eng.setBoard();
    let before = collectResults();
    let k = before.roots.findIndex((root) => root.rep === 60);
    const faTail = [2, 36];
    mem().set(Uint8Array.from(faTail), IO);
    const staleToken = eng.exactBeginRootPrefixSeek(k, faTail.length, 1_000_000, 0);
    mem().set(Uint8Array.from(faTail), IO);
    const token = eng.exactBeginRootPrefixSeek(k, faTail.length, 1_000_000, 0);
    check(staleToken > 0 && token > 0 && token !== staleToken,
        "prefix exact begin did not issue distinct generation tokens",
        { staleToken, token });
    check(eng.exactCommitRootPrefix(staleToken) > SIZE * SIZE,
        "stale prefix token consumed the newer search");
    let result = -1;
    while (result === -1) result = eng.exactStep(60_000);
    check(result === 0, "FA -> AC -> DA target seek missed zero", { result });
    const searched = collectResults();
    check(searched.stats.nodes - before.stats.nodes <= 1_000_001,
        "arbitrary-prefix exact seek exceeded its budget",
        { nodes: searched.stats.nodes - before.stats.nodes });
    mem().fill(255, IO, IO + 32); // commit must use its durable saved prefix
    check(eng.exactCommitRootPrefix(token) === 0,
        "arbitrary-prefix exact witness did not commit");
    let after = collectResults().roots;
    check(after[k].best === 0 && after[k].exact &&
        JSON.stringify(after[k].line.slice(0, 3)) === JSON.stringify([60, 2, 36]) &&
        replayLine(position, after[k].line) === 0,
    "FA arbitrary-prefix proof lost soundness or its full prefix", after[k]);
    for (let i = 0; i < after.length; i++) {
        if (i === k) continue;
        check(JSON.stringify(after[i]) === JSON.stringify(before.roots[i]),
            "FA arbitrary-prefix proof modified an unrelated root", { i });
    }
    const committed = JSON.stringify(after);
    check(eng.exactCommitRootPrefix(token) > SIZE * SIZE &&
        JSON.stringify(collectResults().roots) === committed,
    "consumed arbitrary-prefix token remained reusable");

    // An invalid begin invalidates the earlier live token without changing any
    // row. Budget misses and malformed queued work cannot become evidence.
    setIOBoard(position);
    eng.setBoard();
    before = collectResults();
    k = before.roots.findIndex((root) => root.rep === 60);
    mem().set(Uint8Array.from(faTail), IO);
    const abandoned = eng.exactBeginRootPrefixSeek(k, faTail.length, 1_000_000, 0);
    mem().set(Uint8Array.from([255, 36]), IO);
    check(eng.exactBeginRootPrefixSeek(k, 2, 1_000_000, 0) === 0 &&
        eng.exactCommitRootPrefix(abandoned) > SIZE * SIZE &&
        JSON.stringify(collectResults().roots) === JSON.stringify(before.roots),
    "illegal prefix left stale exact evidence");

    // DC -> GD -> DB is the second clicked-child discontinuity. A private
    // width-2048 seed-1 beam clears it directly when the complete prefix owns
    // its heap; all unrelated parent rows remain isolated.
    setIOBoard(position);
    eng.setBoard();
    before = collectResults();
    k = before.roots.findIndex((root) => root.rep === 38);
    const dcTail = [75, 37];
    mem().set(Uint8Array.from(dcTail), IO);
    check(eng.beamBeginRootPrefix(k, dcTail.length, 2048, 1) === 1,
        "DC arbitrary-prefix beam rejected its legal corridor");
    while (eng.beamStep(400_000) === 0) { /* complete private prefix pass */ }
    after = collectResults().roots;
    check(after[k].best === 0 && after[k].exact &&
        JSON.stringify(after[k].line.slice(0, 3)) === JSON.stringify([38, 75, 37]) &&
        replayLine(position, after[k].line) === 0,
    "DC arbitrary-prefix beam missed or lost its clearing corridor", after[k]);
    for (let i = 0; i < after.length; i++) {
        if (i === k) continue;
        check(JSON.stringify(after[i]) === JSON.stringify(before.roots[i]),
            "DC arbitrary-prefix beam modified an unrelated root", { i });
    }

    setIOBoard(position);
    eng.setBoard();
    before = collectResults();
    k = before.roots.findIndex((root) => root.rep === 38);
    mem().set(Uint8Array.from(dcTail), IO);
    check(eng.beamBeginRootPrefix(k, 2, 2048, 1) === 1,
        "invalid-beam setup rejected its legal prefix");
    mem().set(Uint8Array.from([75, 255]), IO);
    check(eng.beamBeginRootPrefix(k, 2, 2048, 1) === 0 && eng.beamStep(1) === 1 &&
        JSON.stringify(collectResults().roots) === JSON.stringify(before.roots),
    "illegal prefix did not cancel a queued beam safely");

    // A positive target is a constructive upper bound for one fixed branch,
    // never a proof of siblings that were not searched.
    const oldGame = new Game("?v=5&g=Bp-rtMfMUUaxsQwaoLBDFQp4_m1oPxZc7RzdEmIsH6ErajTAL9v9H5JAlMB");
    const oldPosition = oldGame.getStartPosition();
    setIOBoard(oldPosition);
    eng.setBoard();
    before = collectResults();
    k = before.roots.findIndex((root) => root.rep === 60);
    mem().set(Uint8Array.from([1]), IO);
    const positiveToken = eng.exactBeginRootPrefixSeek(k, 1, 700_000, 1);
    result = -1;
    while (result === -1) result = eng.exactStep(60_000);
    check(positiveToken > 0 && result === 1 &&
        eng.exactCommitRootPrefix(positiveToken) === 1,
    "positive arbitrary-prefix witness did not commit", { positiveToken, result });
    after = collectResults().roots;
    check(after[k].best === 1 && !after[k].exact && eng.getRootLower(k) === 0 &&
        replayLine(oldPosition, after[k].line) === 1,
    "positive arbitrary-prefix witness unsafely proved its parent", after[k]);

    // The second reported game has a deterministic zero corridor beginning
    // GL -> FH -> AF. Its remaining suffix is below the 100k target budget.
    const startGame = new Game("?v=5&g=G7hGDfQ_u8-RuUiNwlBPWQYGCitOqgY9Zi1Z-F0sf3WHSpfuQsGhchAYNCVsfRfGbplq37oZTqDrFgFqovNPzrBidRg_D");
    const start = startGame.getStartPosition();
    setIOBoard(start);
    eng.setBoard();
    before = collectResults();
    k = before.roots.findIndex((root) => root.rep === 83);
    const startTail = [67, 5];
    mem().set(Uint8Array.from(startTail), IO);
    const startToken = eng.exactBeginRootPrefixSeek(k, startTail.length, 100_000, 0);
    result = -1;
    while (result === -1) result = eng.exactStep(20_000);
    check(startToken > 0 && result === 0 && eng.exactCommitRootPrefix(startToken) === 0,
        "GL -> FH -> AF target seek missed its deterministic zero",
        { startToken, result });
    after = collectResults().roots;
    check(after[k].exact && after[k].best === 0 &&
        JSON.stringify(after[k].line.slice(0, 3)) === JSON.stringify([83, 67, 5]) &&
        replayLine(start, after[k].line) === 0,
    "start-position arbitrary-prefix line is not a replayable zero", after[k]);
    for (let i = 0; i < after.length; i++) {
        if (i === k) continue;
        check(JSON.stringify(after[i]) === JSON.stringify(before.roots[i]),
            "start-position arbitrary prefix modified an unrelated root", { i });
    }
});

// --- 4: playouts -------------------------------------------------------------

suite("playouts: deterministic, legal, lines replay", () => {
    const rnd = mulberry32(4242);

    for (let iter = 0; iter < 30; iter++) {
        const position = randomlyPlayed(randomPosition(rnd), rnd, Math.floor(rnd() * 25));
        const seed = Math.floor(rnd() * 2 ** 31) + 1;

        setIOBoard(position);
        const final1 = eng.testPlayout(seed);
        const len1 = mem()[IO + 256];
        const line1 = Array.from(mem().slice(IO + 257, IO + 257 + len1));

        setIOBoard(position);
        const final2 = eng.testPlayout(seed);
        const len2 = mem()[IO + 256];
        const line2 = Array.from(mem().slice(IO + 257, IO + 257 + len2));

        check(final1 === final2 && JSON.stringify(line1) === JSON.stringify(line2),
            "playout not deterministic", { iter, seed });
        check(replayLine(position, line1) === final1,
            "playout line does not replay", { iter, seed, final1 });
    }

    // playoutRoot must only ever improve scores, with replayable lines
    const position = randomPosition(mulberry32(99));
    setIOBoard(position);
    eng.setBoard();
    const before = collectResults().roots.map((r) => r.best);
    for (let k = 0; k < before.length; k++) eng.playoutRoot(k, 24, 1000 + 100 * k);
    const after = collectResults().roots;
    after.forEach((r, k) => {
        check(r.best <= before[k], "playoutRoot made a score worse", { k });
        check(replayLine(position, r.line) === r.best, "playoutRoot line broken", { k, best: r.best });
    });

    // The soft portfolio member is supplemental: it must preserve every hard
    // result and any newly adopted line must remain constructive.
    for (let k = 0; k < after.length; k++) eng.playoutRootSoft(k, 8, 5000 + 100 * k);
    const afterSoft = collectResults().roots;
    afterSoft.forEach((r, k) => {
        check(r.best <= after[k].best, "playoutRootSoft made a score worse", { k });
        check(replayLine(position, r.line) === r.best,
            "playoutRootSoft line broken", { k, best: r.best });
    });
});

suite("playouts: tabu is a bias, not a hard action mask", () => {
    const position = Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
    position[0][0] = position[0][1] = 1;
    position[1][0] = position[1][1] = 1; // dominant color, one group of four
    position[2][0] = position[2][1] = 2; // non-tabu alternative

    let sawTabuFirst = false, sawAlternativeFirst = false;
    for (let seed = 1; seed <= 256 && !(sawTabuFirst && sawAlternativeFirst); seed++) {
        setIOBoard(position);
        eng.testPlayoutSoft(seed);
        const len = mem()[IO + 256];
        const first = mem()[IO + 257];
        check(len === 2, "two-group playout has wrong length", { seed, len });
        const color = position[Math.floor(first / SIZE)][first % SIZE];
        if (color === 1) sawTabuFirst = true;
        if (color === 2) sawAlternativeFirst = true;
    }
    check(sawTabuFirst && sawAlternativeFirst,
        "soft tabu did not preserve support for every legal first move",
        { sawTabuFirst, sawAlternativeFirst });
});

// --- 4b: warm starts and root-locked passes ------------------------------------

suite("warm start: lines and proofs transfer across positions", () => {
    const rnd = mulberry32(31337);

    for (let iter = 0; iter < 8; iter++) {
        const position = randomPosition(rnd);
        setIOBoard(position);
        eng.setBoard();
        for (const width of [8, 32, 128]) {
            eng.beamBegin(width, 0);
            while (eng.beamStep(100000) === 0) { /* run */ }
        }
        const best = collectResults().roots.reduce((a, b) => (a.best <= b.best ? a : b));
        if (best.line.length < 2) continue;

        // play the best move in JS, then seed the line suffix into the child
        const child = clonePosition(position);
        removeGroup(child, extractGroup(child, fieldOf(best.line[0])));
        setIOBoard(child);
        eng.setBoard();
        const suffix = best.line.slice(1);
        mem().set(Uint8Array.from(suffix), IO);
        const final = eng.seedLine(suffix.length);
        check(final === best.best, "seeded suffix does not reproduce the score", { iter, final, best: best.best });

        const seeded = collectResults().roots;
        check(Math.min(...seeded.map((r) => r.best)) <= best.best,
            "seeding failed to carry the line", { iter, best: best.best });
        for (const r of seeded) {
            check(replayLine(child, r.line) === r.best, "seeded root line broken", { iter, rep: r.rep });
        }

        // a seed starting on an empty cell must be rejected
        const emptyCell = child.flatMap((col, i) => col.map((v, j) => [v, i * 12 + j]))
            .find(([v]) => v === 0)?.[1];
        if (emptyCell !== undefined) {
            mem().set(Uint8Array.from([emptyCell]), IO);
            check(eng.seedLine(1) === -1, "empty-cell seed accepted", { iter, emptyCell });
        }
    }

    // proof flags survive re-analysis of the same position
    const board = Array.from({ length: 12 }, () => Array(12).fill(0));
    const brnd = mulberry32(999);
    for (let i = 0; i < 5; i++) for (let j = 0; j < 4; j++) board[i][j] = 1 + Math.floor(brnd() * 3);
    setIOBoard(board);
    eng.setBoard();
    eng.exactBeginChild(0, 2_000_000);
    let r = -1;
    while (r === -1) r = eng.exactStep(200_000);
    if (r >= 0) {
        eng.exactMergeChild(0);
        const proven = collectResults().roots[0];
        check(proven.exact && proven.best === r, "child proof did not merge", { r, proven });

        setIOBoard(board);
        eng.setBoard(); // fresh analysis: flags gone
        check(!collectResults().roots[0].exact, "exact flag survived setBoard");

        mem().set(Uint8Array.from(proven.line), IO);
        check(eng.seedLine(proven.line.length) === proven.best, "proof line seed failed");
        check(eng.seedExactByCell(proven.rep, proven.best) === 1, "seedExactByCell rejected");
        const restored = collectResults().roots[0];
        check(restored.exact && restored.best === proven.best, "proof not restored", { restored });
    }
});

suite("child table lifts an instant child clear into its parent root", () => {
    const boardBytes = Uint8Array.from([
        5,2,4,4,4,1,2,2,1,2,2,3, 3,2,4,2,4,2,5,3,5,4,1,5,
        3,3,2,3,5,1,2,5,5,3,2,5, 2,5,5,5,4,1,4,3,1,3,3,3,
        1,1,1,5,3,3,4,1,1,1,1,5, 1,1,4,3,4,1,5,2,3,5,3,3,
        5,4,4,5,1,5,3,1,4,1,1,5, 4,4,1,5,5,1,2,4,5,4,3,2,
        2,3,2,5,5,5,1,2,3,3,2,4, 3,5,1,3,5,2,3,3,2,4,1,4,
        1,3,2,2,1,5,1,4,5,1,1,2, 3,1,1,5,2,1,2,4,4,1,3,3,
    ]);
    const position = bytesToPosition(boardBytes);
    setIOBoard(position);
    eng.setBoard();
    const initial = collectResults().roots;
    const initialK = initial.findIndex((root) => root.rep === 37);
    check(initialK >= 0, "parent fixture lost target root");
    check(initial[initialK].best === 3 && !initial[initialK].exact,
        "parent fixture no longer exposes the missed tactic", initial[initialK]);

    // Entering the child exposes every second move as a root. Its ordinary
    // setBoard baseline therefore discovers and proves the clear immediately.
    const child = clonePosition(position);
    removeGroup(child, extractGroup(child, fieldOf(37)));
    setIOBoard(child);
    eng.setBoard();
    const childClear = collectResults().roots.find((root) => root.rep === 122);
    check(childClear?.best === 0 && childClear.exact,
        "child baseline did not prove its immediate clear", childClear);
    check(replayLine(child, childClear?.line ?? []) === 0,
        "child clear line does not replay", childClear);

    // The parent probe must perform that same child-root table without making
    // the user click first, and it must not alter unrelated root rows.
    setIOBoard(position);
    eng.setBoard();
    const before = collectResults().roots;
    const k = before.findIndex((root) => root.rep === 37);
    check(eng.probeRootChildTable(k) === 0, "parent child-table probe missed the clear");
    const after = collectResults().roots;
    check(after[k].best === 0 && after[k].exact,
        "lifted parent root was not proved zero", after[k]);
    check(replayLine(position, after[k].line) === 0,
        "lifted parent line does not replay", after[k]);
    for (let i = 0; i < after.length; i++) {
        if (i === k) continue;
        check(after[i].best === before[i].best && after[i].exact === before[i].exact &&
            JSON.stringify(after[i].line) === JSON.stringify(before[i].line),
        "child-table probe modified an unrelated root", { i, before: before[i], after: after[i] });
    }
});

suite("intrinsic proofs: terminal and lower-bound scores need no search", () => {
    const board = Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
    board[0][0] = 1;
    board[0][1] = 1;
    board[0][2] = 2; // permanently single after the only legal move

    setIOBoard(board);
    check(eng.setBoard() === 1, "intrinsic proof fixture has wrong root count");
    let { roots, stats } = collectResults();
    check(eng.getRootLower(0) === 1, "exported root lower bound is wrong", {
        lower: eng.getRootLower(0),
    });
    check(roots[0].best === 1 && roots[0].exact,
        "score matching the singleton-color lower bound was not auto-proven", roots[0]);
    check(replayLine(board, roots[0].line) === 1,
        "auto-proven lower-bound line does not replay", roots[0]);

    // Proven roots are not admitted into later heuristic passes.
    eng.beamBegin(128, 0);
    check(eng.beamStep(1000) === 1, "beam searched an already proven root");
    ({ roots, stats } = collectResults());
    check(stats.nodes === 0, "proven-root beam work changed the node counter", stats);

    board[0][2] = 0;
    setIOBoard(board);
    eng.setBoard();
    roots = collectResults().roots;
    check(eng.getRootLower(0) === 0, "zero fixture has a nonzero root lower bound", {
        lower: eng.getRootLower(0),
    });
    check(roots[0].best === 0 && roots[0].exact,
        "constructive zero score was not auto-proven", roots[0]);
});

suite("permanent separators: fixed-point lower bound is sound", () => {
    const empty = () => Array.from({ length: SIZE }, () => Array(SIZE).fill(0));

    // Horizontal R-B-R: the globally singleton B makes its column permanent,
    // so the two globally unique R partners can never become adjacent.
    const horizontal = empty();
    horizontal[0][0] = 1;
    horizontal[1][0] = 2;
    horizontal[2][0] = 1;
    horizontal[3][0] = horizontal[3][1] = 3;
    horizontal[4][0] = horizontal[4][1] = 4;
    setIOBoard(horizontal);
    check(eng.testLowerBound() === 3, "horizontal RBR lower bound missed", {
        lower: eng.testLowerBound(),
    });
    check(eng.setBoard() === 2, "horizontal RBR fixture has wrong root count");
    let roots = collectResults().roots;
    check(roots.every((_, k) => eng.getRootLower(k) === 3),
        "horizontal RBR root bounds were not strengthened");
    check(roots.every((root) => root.best === 3 && root.exact),
        "horizontal RBR scores were not intrinsically proven", roots);

    // Vertical order inside a column is invariant, so the singleton B also
    // permanently separates the only two R cells above and below it.
    const vertical = empty();
    vertical[0][0] = 1;
    vertical[0][1] = 2;
    vertical[0][2] = 1;
    vertical[1][0] = vertical[1][1] = 3;
    setIOBoard(vertical);
    check(eng.testLowerBound() === 3, "vertical RBR lower bound missed", {
        lower: eng.testLowerBound(),
    });

    // Fixed point: B proves both R cells; their now-permanent columns prove
    // both outer G cells in the following wave.
    const cascade = empty();
    cascade[0][0] = 4;
    cascade[1][0] = 1;
    cascade[2][0] = 2;
    cascade[3][0] = 1;
    cascade[4][0] = 4;
    cascade[5][0] = cascade[5][1] = 3;
    setIOBoard(cascade);
    check(eng.testLowerBound() === 5, "separator fixed point did not cascade", {
        lower: eng.testLowerBound(),
    });

    // A color-disjoint slab with no legal pair is immutable even without a
    // singleton seed. The left 2x2 checkerboard can never interact with the
    // two active one-color slabs on its right.
    const island = empty();
    island[0][0] = 1; island[0][1] = 2;
    island[1][0] = 2; island[1][1] = 1;
    island[2][0] = island[2][1] = 3;
    island[3][0] = island[3][1] = 4;
    setIOBoard(island);
    check(eng.testLowerBound() === 4, "immutable disjoint slab was not proved", {
        lower: eng.testLowerBound(),
    });
    check(eng.setBoard() === 2, "immutable-slab fixture has wrong root count");
    roots = collectResults().roots;
    check(roots.every((root) => root.best === 4 && root.exact),
        "immutable-slab roots were not intrinsically proven", roots);

    // The same slab proof must run for large roots even when no color is a
    // singleton. Every child still has 40 cells, beyond the late-beam gate.
    const largeIsland = empty();
    largeIsland[0][0] = 1; largeIsland[0][1] = 2;
    largeIsland[1][0] = 2; largeIsland[1][1] = 1;
    for (let col = 2; col < SIZE; col++) {
        const color = 3 + (col - 2) % 3;
        for (let row = 0; row < 4; row++) largeIsland[col][row] = color;
    }
    setIOBoard(largeIsland);
    check(eng.setBoard() === 10, "large immutable-slab fixture has wrong root count");
    roots = collectResults().roots;
    check(roots.every((root, k) => root.best === 4 && root.exact && eng.getRootLower(k) === 4),
        "large no-singleton slab roots were not proved at setup", roots);

    // Counterexamples to naive isolation: the separator is removable, so
    // horizontal column closure or vertical fall joins and clears the R pair.
    const closes = empty();
    closes[0][0] = 1;
    closes[1][0] = closes[1][1] = 2;
    closes[2][0] = 1;
    setIOBoard(closes);
    check(eng.testLowerBound() === 0, "removable horizontal separator was treated as permanent");
    eng.setBoard();
    roots = collectResults().roots;
    check(roots.length === 1 && roots[0].best === 0 && roots[0].exact,
        "horizontal mergeable counterexample no longer clears", roots);

    const falls = empty();
    falls[0][0] = 1;
    falls[0][1] = falls[0][2] = 2;
    falls[0][3] = 1;
    setIOBoard(falls);
    check(eng.testLowerBound() === 0, "removable vertical separator was treated as permanent");
    eng.setBoard();
    roots = collectResults().roots;
    check(roots.length === 1 && roots[0].best === 0 && roots[0].exact,
        "vertical mergeable counterexample no longer clears", roots);

    // No color is globally singleton and the separator fixed point therefore
    // has no seed. Nevertheless, after the only legal 1-pair is removed the
    // remaining 2-1-2 column is immutable. The delete relaxation proves all
    // three leftovers without mistaking either removable 1 for permanent.
    const relaxedTrap = empty();
    relaxedTrap[0][0] = 1;
    for (const [row, color] of [1, 2, 1, 2].entries()) {
        relaxedTrap[1][row] = color;
    }
    setIOBoard(relaxedTrap);
    check(eng.testLowerBound() === 0,
        "delete-relaxation fixture was already covered by the old bound");
    check(eng.testPotentialLowerBound() === 3,
        "delete relaxation missed the forced 2-1-2 tail", {
            potential: eng.testPotentialLowerBound(),
        });

    // Exhaust every normalized board up to 3x3 with three colors. A shared
    // brute-force memo covers the entire reachable state family cheaply.
    const columns = [];
    for (let height = 1; height <= 3; height++) {
        const make = (prefix) => {
            if (prefix.length === height) { columns.push(prefix); return; }
            for (let color = 1; color <= 3; color++) make([...prefix, color]);
        };
        make([]);
    }
    const memo = new Map();
    const brute = (position) => {
        let key = "";
        for (let col = 0; col < 3; col++) {
            for (let row = 0; row < 3; row++) key += String.fromCharCode(48 + position[col][row]);
        }
        const cached = memo.get(key);
        if (cached !== undefined) return cached;
        const groups = enumerateGroups(position);
        if (groups.length === 0) {
            const value = remainingOf(position);
            memo.set(key, value);
            return value;
        }
        let value = Infinity;
        for (const group of groups) {
            const child = clonePosition(position);
            removeGroup(child, group.cells);
            value = Math.min(value, brute(child));
        }
        memo.set(key, value);
        return value;
    };

    let checked = 0;
    let violation = null;
    let potentialViolation = null;
    const enumerateBoards = (chosen, width) => {
        if (violation || potentialViolation) return;
        if (chosen.length === width) {
            const position = empty();
            for (let col = 0; col < width; col++) {
                for (let row = 0; row < chosen[col].length; row++) position[col][row] = chosen[col][row];
            }
            setIOBoard(position);
            const lower = eng.testLowerBound();
            const potential = eng.testPotentialLowerBound();
            const optimum = brute(position);
            checked++;
            if (lower > optimum) violation = { chosen, lower, optimum };
            if (potential > optimum) {
                potentialViolation = { chosen, potential, optimum };
            }
            return;
        }
        for (const column of columns) enumerateBoards([...chosen, column], width);
    };
    for (let width = 0; width <= 3; width++) enumerateBoards([], width);
    check(checked === 60_880, "separator exhaustive corpus incomplete", { checked });
    check(violation === null, "separator lower bound exceeded exact optimum", violation);
    check(potentialViolation === null,
        "delete-relaxation lower bound exceeded exact optimum", potentialViolation);
});

suite("value solver: exact per-move values from one shared enumeration", () => {
    const rnd = mulberry32(60451);

    function bruteForce(position, memo = new Map()) {
        const key = position.flat().join("");
        const seen = memo.get(key);
        if (seen !== undefined) return seen;
        const groups = enumerateGroups(position);
        if (groups.length === 0) {
            const r = remainingOf(position);
            memo.set(key, r);
            return r;
        }
        let best = Infinity;
        for (const group of groups) {
            const pos = clonePosition(position);
            removeGroup(pos, extractGroup(pos, group.rep));
            best = Math.min(best, bruteForce(pos, memo));
        }
        memo.set(key, best);
        return best;
    }

    const runValue = (k, budget) => {
        let r = eng.vsBegin(k, budget);
        while (r === -1) r = eng.vsStep(200_000);
        return r;
    };

    for (let iter = 0; iter < 50; iter++) {
        // Wide, shallow boards force column closures and commuting
        // moves across both strip boundaries while still tractable.
        const cols = iter < 10 ? 4 + Math.floor(rnd() * 2) : 9 + Math.floor(rnd() * 4);
        const rows = iter < 10 ? 3 + Math.floor(rnd() * 2) : 2;
        const position = Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
        for (let i = 0; i < cols; i++) {
            for (let j = 0; j < rows; j++) position[i][j] = 1 + Math.floor(rnd() * 3);
        }
        if (enumerateGroups(position).length === 0) continue;

        setIOBoard(position);
        eng.setBoard();
        const roots = collectResults().roots;

        // ladder flow for every move: value -> flag or line-seek -> merge
        for (let k = 0; k < roots.length; k++) {
            const childPos = clonePosition(position);
            removeGroup(childPos, extractGroup(childPos, fieldOf(roots[k].rep)));
            const expected = enumerateGroups(childPos).length === 0
                ? remainingOf(childPos) : bruteForce(childPos);

            const value = runValue(k, 20_000_000);
            check(value === expected, "value solver wrong", { iter, k, value, expected });
            if (value !== expected) continue;

            // A fresh value traversal must preserve its improving terminal
            // directly from the live DFS stack. Exact memo entries are a
            // replaceable cache and cannot be the only copy of the witness.
            if (iter === 0 && k === 0) {
                const witnessed = collectResults().roots[k];
                check(witnessed.best === value && replayLine(position, witnessed.line) === value,
                    "value solver did not retain its terminal witness", { value, witnessed });
            }

            const built = eng.vsBuildLine(k, value);
            check(built === 1, "value memo failed to reconstruct an optimal line",
                { iter, k, value });
            if (built !== 1 && eng.seedExactByCell(roots[k].rep, value) !== 1) {
                eng.exactChildSeek(k, 20_000_000, value);
                let r = -1;
                while (r === -1) r = eng.exactStep(200_000);
                check(r === value, "line seek missed the proven value", { iter, k, r, value });
                if (r === value) eng.exactMergeChild(k);
            }
        }

        const proven = collectResults().roots;
        for (const r of proven) {
            check(r.exact, "move left unproven", { iter, rep: r.rep });
            check(replayLine(position, r.line) === r.best, "proven line does not replay", { iter, rep: r.rep });
        }
    }

    // wasm-vs-wasm consistency on a bigger board: the minimum over per-move
    // values must equal the root optimum of the branch & bound solver
    const big = Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
    const brnd = mulberry32(777);
    for (let i = 0; i < 8; i++) for (let j = 0; j < 4; j++) big[i][j] = 1 + Math.floor(brnd() * 3);
    setIOBoard(big);
    eng.setBoard();
    const rootsBig = collectResults().roots;
    let minValue = Infinity;
    for (let k = 0; k < rootsBig.length; k++) {
        const v = runValue(k, 50_000_000);
        check(v >= 0, "big-board value solve did not finish", { k, v });
        minValue = Math.min(minValue, v);
    }
    eng.exactBegin(50_000_000);
    let r = -1;
    while (r === -1) r = eng.exactStep(400_000);
    if (r >= 0) check(r === minValue, "value solver disagrees with B&B optimum", { r, minValue });
});

suite("max-width pass (w=16384) stays sound", () => {
    const rnd = mulberry32(46368);
    const position = randomlyPlayed(randomPosition(rnd), rnd, 25); // mid-sized board
    setIOBoard(position);
    eng.setBoard();

    eng.beamBegin(16384, 7);
    while (eng.beamStep(400000) === 0) { /* run */ }

    const { roots, stats } = collectResults();
    check(stats.width === 16384, "width not accepted", { width: stats.width });
    for (const r of roots) {
        check(replayLine(position, r.line) === r.best, "wide-pass line broken", { rep: r.rep, best: r.best });
    }
});

suite("root-locked passes improve only their move", () => {
    const position = randomPosition(mulberry32(2718));
    setIOBoard(position);
    eng.setBoard();
    const before = collectResults().roots.map((r) => r.best);

    eng.beamBeginRoot(0, 64, 0);
    while (eng.beamStep(100000) === 0) { /* run */ }

    const after = collectResults().roots;
    check(after[0].best <= before[0], "locked root regressed", { before: before[0], after: after[0].best });
    for (let k = 1; k < after.length; k++) {
        check(after[k].best === before[k], "non-locked root changed", { k });
    }
    for (const r of after) {
        check(replayLine(position, r.line) === r.best, "line broken after locked pass", { rep: r.rep });
    }
});

suite("permanent-only portfolio crosses temporary fragmentation", () => {
    // Supplied game at move 25, compact columns bottom-up. Every tuned beam
    // stalls above zero because the clearing line is temporarily fragmented;
    // the orthogonal permanent-only member must retain and replay that line.
    const compact = [
        "5424343", "54", "534", "552444", "515141",
        "12342443225", "313245151", "342415341", "353121411211",
    ];
    const position = Array.from({ length: SIZE }, (_, col) =>
        Array.from({ length: SIZE }, (_, row) => Number(compact[col]?.[row] ?? 0)));
    setIOBoard(position);
    eng.setBoard();
    let roots = collectResults().roots;
    const k = roots.findIndex((root) => root.rep === 62); // FC
    check(k >= 0, "move-25 clearing root FC is missing");
    if (k < 0) return;

    // Reproduce the 16-lane owner's real history. Ordinary partitioned beams
    // improve FC to a nonzero incumbent first; the complementary pass must be
    // invariant to that improvement. Incumbent-dependent beam pruning used to
    // change the bounded heap trajectory and lose the clearing corridor here.
    const lane = k % 16;
    let localSeed = 1;
    for (let root = 0; root < roots.length; root++) {
        if (root % 16 !== lane) continue;
        eng.playoutRoot(root, 32, localSeed);
        eng.playoutRootSoft(root, 4, localSeed);
        localSeed += 32;
    }
    for (const width of [8, 32, 128, 512]) {
        eng.beamBeginPartition(width, 0, lane, 16);
        while (eng.beamStep(400_000) === 0) { /* complete pass */ }
    }
    roots = collectResults().roots;
    check(roots[k].best > 0 && roots[k].best <= 5,
        "partitioned worker history did not establish the incumbent trap", roots[k]);
    eng.beamBeginRootPermanent(k, 8192);
    while (eng.beamStep(400_000) === 0) { /* run complementary pass */ }
    roots = collectResults().roots;
    check(roots[k].best === 0 && roots[k].exact,
        "better incumbent changed the complementary beam's clearing result", roots[k]);

    setIOBoard(position);
    eng.setBoard();
    roots = collectResults().roots;

    // Mirror the worker stages up through width 512, then its bounded
    // score-ordered portfolio audit.
    let seed = 1;
    for (let root = 0; root < roots.length; root++) {
        eng.playoutRoot(root, 32, seed);
        eng.playoutRootSoft(root, 4, seed);
        seed += 32;
    }
    for (const width of [8, 32, 128, 512]) {
        eng.beamBegin(width, 0);
        while (eng.beamStep(400_000) === 0) { /* complete pass */ }
    }
    roots = collectResults().roots;
    const ordered = roots.map((root, index) => ({ ...root, index }))
        .sort((a, b) => a.best - b.best || b.size - a.size || a.rep - b.rep);
    const candidates = ordered.filter((root) => !root.exact &&
        eng.getRootLower(root.index) === 0).slice(0, 2);
    check(ordered[0].best <= 5 && candidates.some((root) => root.index === k),
        "move-25 clear fell outside the bounded worker portfolio", ordered);
    for (const candidate of candidates) {
        eng.beamBeginRootPermanent(candidate.index, 8192);
        while (eng.beamStep(400_000) === 0) { /* run complementary pass */ }
        if (collectResults().roots.some((root) => root.best === 0)) break;
    }
    roots = collectResults().roots;
    check(roots[k].best === 0 && roots[k].exact,
        "permanent-only portfolio missed the move-25 clear", roots[k]);
    check(replayLine(position, roots[k].line) === 0,
        "move-25 portfolio line does not replay to a clean board", roots[k]);

    // The admissible separator bound must stay zero along this solution; the
    // original miss is heuristic focusing, not an unsound permanent prune.
    const replay = clonePosition(position);
    for (const cell of roots[k].line) {
        setIOBoard(replay);
        check(eng.testLowerBound() === 0, "clear line received a positive permanent bound", { cell });
        removeGroup(replay, extractGroup(replay, fieldOf(cell)));
    }
});

suite("counterexample: root-private beam width escalates past starvation", () => {
    const game = new Game("?v=5&g=Bp-rtMfMUUaxsQwaoLBDFQp4_m1oPxZc7RzdEmIsH6ErajTAL9v9H5JAlMB");
    const position = game.getStartPosition();
    setIOBoard(position);
    eng.setBoard();
    const initial = collectResults().roots;
    const k = initial.findIndex((root) => root.rep === 18);
    check(k >= 0, "counterexample clearing root is missing");
    if (k < 0) return;

    eng.beamBeginRoot(k, 2048, 0);
    while (eng.beamStep(400_000) === 0) { /* width below the known cliff */ }
    const narrow = collectResults().roots[k];
    check(replayLine(position, narrow.line) === narrow.best,
        "narrow private-beam line does not replay", narrow);

    // Today this fixture needs 4096. If a future evaluator clears at 2048,
    // that is an improvement, not a regression; do not reject it.
    if (narrow.best > 0) {
        eng.beamBeginRoot(k, 4096, 0);
        while (eng.beamStep(400_000) === 0) { /* private iterative widening */ }
    }
    const wide = collectResults().roots[k];
    check(wide.best === 0 && wide.exact,
        "widened private beam failed to recover the clearing corridor", wide);
    check(replayLine(position, wide.line) === 0,
        "counterexample clearing line does not replay", wide);
});

suite("scheduler: settlement counts only unchanged max-width global passes", () => {
    const maxWidth = 16384;
    let progress = createSearchProgress("top=2;tail=8", 2);

    // Locked and submaximal work still advances the widening clock, but it
    // cannot spend the settlement budget.
    progress = recordSearchPass(progress, "top=2;tail=8", 2, 0, maxWidth);
    progress = recordSearchPass(progress, "top=2;tail=8", 2, 8192, maxWidth);
    check(progress.maxGlobalFruitless === 0 && progress.bestFruitless === 2,
        "non-max passes corrupted scheduler counters", progress);

    // Tail churn resets settlement, but must not reset objective widening.
    progress = recordSearchPass(progress, "top=2;tail=7", 2, maxWidth, maxWidth);
    check(progress.maxGlobalFruitless === 0 && progress.bestFruitless === 3,
        "tail progress reset objective stagnation", progress);

    for (let i = 0; i < 24; i++) {
        progress = recordSearchPass(progress, "top=2;tail=7", 2, maxWidth, maxWidth);
        // Interleaved private passes are deliberately not counted.
        progress = recordSearchPass(progress, "top=2;tail=7", 2, 0, maxWidth);
    }
    check(progress.maxGlobalFruitless === 24,
        "settlement did not count actual max-width globals", progress);
    check(!settlementReady(progress, 24, 144, 56, 1),
        "scheduler settled before private root coverage");
    check(settlementReady(progress, 24, 144, 56, 0),
        "scheduler did not settle after global and private exhaustion");
    check(!settlementReady(progress, 24, 56, 56, 0),
        "scheduler settled inside the exact-solving gate");

    progress = recordSearchPass(progress, "top=1;tail=7", 1, 0, maxWidth);
    check(progress.bestFruitless === 0 && progress.bestScore === 1,
        "best-score improvement did not reset widening", progress);
});

suite("scheduler: child gates and prefix budgets are parent-fair", () => {
    check(remainingAfterMove(89, { size: 2 }) === 87,
        "child exact gate ignored the first move");
    check(remainingAfterMove(72, { size: 5 }) === 67 &&
        remainingAfterMove(3, { size: 9 }) === 0,
    "child remaining count was not clamped correctly");

    const parents = [
        { cell: 10, seconds: [1, 2, 3] },
        { cell: 20, seconds: [4] },
        { cell: 30, seconds: [5, 6] },
    ];
    const tasks = roundRobinPrefixTasks(parents);
    check(JSON.stringify(tasks) === JSON.stringify([
        { cell: 10, second: 1 }, { cell: 20, second: 4 }, { cell: 30, second: 5 },
        { cell: 10, second: 2 }, { cell: 30, second: 6 },
        { cell: 10, second: 3 },
    ]), "prefix task order let a long child list starve another parent", tasks);
    check(JSON.stringify(parents) === JSON.stringify([
        { cell: 10, seconds: [1, 2, 3] },
        { cell: 20, seconds: [4] },
        { cell: 30, seconds: [5, 6] },
    ]), "prefix task ordering mutated its input", parents);

    const clickedBranches = [
        { tasks: [{ prefix: [2, 36] }, { prefix: [2, 48] }] },
        { tasks: [{ prefix: [14, 50] }] },
        { tasks: [{ prefix: [75, 37] }, { prefix: [75, 49] }] },
    ];
    const mirrored = mirrorClickedPrefixTasks(clickedBranches, 4);
    check(JSON.stringify(mirrored) === JSON.stringify([
        { prefix: [2, 36], postClickOrdinal: 0 },
        { prefix: [14, 50], postClickOrdinal: 2 },
        { prefix: [75, 37], postClickOrdinal: 3 },
        { prefix: [2, 48], postClickOrdinal: 1 },
    ]), "parent recursion changed post-click order or lane identity", mirrored);
    check(JSON.stringify(clickedBranches) === JSON.stringify([
        { tasks: [{ prefix: [2, 36] }, { prefix: [2, 48] }] },
        { tasks: [{ prefix: [14, 50] }] },
        { tasks: [{ prefix: [75, 37] }, { prefix: [75, 49] }] },
    ]), "post-click mirroring mutated its input", clickedBranches);

    const contexts = [
        { cell: 38, prefix: [75, 37] },
        { cell: 60, prefix: [2, 36] },
        { cell: 83, prefix: [67, 5, 51] },
    ];
    for (let lanes = 1; lanes <= 16; lanes++) {
        for (const context of contexts) {
            const owner = prefixTaskOwner(context.cell, context.prefix, lanes);
            check(owner >= 0 && owner < lanes &&
                Array.from({ length: lanes }, (_, lane) => lane === owner)
                    .filter(Boolean).length === 1,
            "fixed prefix did not have exactly one stable lane owner",
            { lanes, context, owner });
            check(prefixTaskOwner(context.cell, context.prefix, lanes) === owner,
                "fixed-prefix ownership was not deterministic", { lanes, context, owner });
        }
    }
});

suite("scheduler: exact suffix transfer requires the actual child board", () => {
    const previous = { childKeys: new Map([[60, "actual-child"]]) };
    const exactMove = { cell: 60, exact: true };
    check(canTransferExactSuffix(previous, exactMove, "actual-child"),
        "exact suffix was not retained for its actual child");
    check(!canTransferExactSuffix(previous, exactMove, "unrelated-board") &&
        !canTransferExactSuffix(previous, { ...exactMove, exact: false }, "actual-child") &&
        !canTransferExactSuffix({ childKeys: new Map() }, exactMove, "actual-child"),
    "constructive suffix was promoted to an exact proof on an unrelated board");
});

suite("scheduler: position proof is distinct from an exact move table", () => {
    // The first move's static bound is deliberately weak. Once that row is
    // exact, its proved score is the effective lower bound and certifies the
    // position even though a worse alternative remains unresolved.
    const partlyExact = [
        { k: 0, cell: 3, size: 2, score: 2, exact: true },
        { k: 1, cell: 9, size: 4, score: 5, exact: false },
    ];
    const rawLower = new Map([[0, 0], [1, 4]]);
    const lowerOf = (move) => rawLower.get(move.k);
    const proof = summarizePositionProof(partlyExact, lowerOf);

    check(proof.positionLower === 2 && proof.positionUpper === 2,
        "exact row score did not strengthen the position lower bound", proof);
    check(proof.positionExact && !proof.allMovesExact,
        "partial move-table proof was classified incorrectly", proof);
    check(analysisState(proof, false) === "optimal",
        "running analysis hid a proved position value", analysisState(proof, false));

    const allExact = partlyExact.map((move) => ({ ...move, exact: true }));
    const complete = summarizePositionProof(allExact, lowerOf);
    check(analysisState(complete, false) === "proven",
        "exact move table was not classified as proven", complete);

    const unresolved = summarizePositionProof([
        { k: 0, cell: 3, size: 2, score: 2, exact: false },
        { k: 1, cell: 9, size: 4, score: 5, exact: false },
    ], lowerOf);
    check(!unresolved.positionExact && analysisState(unresolved, true) === "settled",
        "stopped unproved position was not classified as settled", unresolved);

    const candidates = positionProofCandidates([
        { k: 0, cell: 30, size: 2, score: 3, exact: false },
        { k: 1, cell: 20, size: 2, score: 2, exact: false },
        { k: 2, cell: 10, size: 5, score: 2, exact: false },
        { k: 3, cell: 40, size: 3, score: 4, exact: true },
    ], (move) => new Map([[0, 0], [1, 1], [2, 1], [3, 0]]).get(move.k));
    check(JSON.stringify(candidates.map((move) => move.k)) === JSON.stringify([2, 1, 0]),
        "position-proof probes are not ordered by tight gap and group size", candidates);
});

suite("scheduler: GPU owner survives local CPU completion until the global proof", () => {
    const unresolvedPeer = [
        { cell: 8, exact: true },
        { cell: 9, exact: false },
    ];
    check(shouldGpuCaretake(unresolvedPeer, 0, "on"),
        "GPU owner stopped while a peer-owned root was unresolved");
    check(!shouldGpuCaretake(unresolvedPeer, 1, "on"),
        "CPU-only satellite incorrectly entered GPU caretaker mode");
    check(!shouldGpuCaretake(unresolvedPeer, 0, "failed"),
        "failed GPU kept its worker alive");
    check(!shouldGpuCaretake(unresolvedPeer.map((move) => ({ ...move, exact: true })), 0, "on"),
        "GPU caretaker survived a true all-moves proof");
});

suite("scheduler: exact-ladder rotation gives every root its attempt per tier", () => {
    const ladderMoves = [
        { cell: 4, score: 2, size: 3 }, // hard root, one 8M tier already spent
        { cell: 7, score: 6, size: 3 }, // fresh, provable within its first tier
        { cell: 9, score: 3, size: 2 }, // fresh, broadest child goes first
    ];
    const invested = new Map([[4, 8000000]]);
    const fresh = exactCandidateOrder(ladderMoves,
        (move) => invested.get(move.cell) ?? 0).map((move) => move.cell);
    check(JSON.stringify(fresh) === JSON.stringify([9, 7, 4]),
        "fresh roots did not all precede the invested hard root", fresh);
    invested.set(9, 8000000).set(7, 32000000);
    const tiered = exactCandidateOrder(ladderMoves,
        (move) => invested.get(move.cell) ?? 0).map((move) => move.cell);
    check(JSON.stringify(tiered) === JSON.stringify([9, 4, 7]),
        "rotation did not order equal tiers broadest-first", tiered);
    check(JSON.stringify(ladderMoves.map((move) => move.cell)) ===
        JSON.stringify([4, 7, 9]), "candidate ordering mutated its input");
});

suite("scheduler: lane-zero caretaker adopts stuck in-band satellite roots", () => {
    const owns = (move) => move.cell % 4 === 0;
    const caretakerMoves = [
        { cell: 4, score: 0, size: 2, exact: true },  // owned, proved
        { cell: 3, score: 2, size: 3, exact: false }, // satellite, in band
        { cell: 5, score: 1, size: 2, exact: true },  // satellite, already proved
        { cell: 6, score: 3, size: 2, exact: false }, // satellite, above the band
    ];
    const options = {
        lane: 0,
        owns,
        childRemainingOf: (move) => (move.cell === 6 ? 100 : 81),
        gate: 88,
    };
    const adopted = caretakerProofCandidates(caretakerMoves, options)
        .map((move) => move.cell);
    check(JSON.stringify(adopted) === JSON.stringify([3]),
        "caretaker did not adopt exactly the unproven in-band satellite root", adopted);
    check(caretakerProofCandidates(caretakerMoves, { ...options, lane: 1 }).length === 0,
        "a satellite lane incorrectly volunteered as caretaker");
    const ownedUnproven = caretakerMoves.map((move) =>
        (move.cell === 4 ? { ...move, exact: false } : move));
    check(caretakerProofCandidates(ownedUnproven, options).length === 0,
        "caretaking started before the lane's own roots were exact");
});

suite("worker asset graph uses one cache generation", () => {
    const match = assetSources.ui.match(/ENGINE_ASSET_VERSION\s*=\s*"([^"]+)"/);
    check(match !== null, "engine asset version is missing from the UI bootstrap");
    if (!match) return;
    const version = match[1];
    const expected = {
        index: `scripts/main.js?build=${version}`,
        main: `./click.js?build=${version}`,
        click: `./engine-ui.js?build=${version}`,
        workerGpu: `./gpu.js?build=${version}`,
        workerSchedule: `./schedule.js?build=${version}`,
        workerPool: `./pool.js?build=${version}`,
        workerWasm: `wasmURL.searchParams.set("build", "${version}")`,
        e2e: `/src/scripts/engine-ui.js?build=${version}`,
    };
    for (const [name, token] of Object.entries(expected)) {
        const source = name.startsWith("worker") ? assetSources.worker : assetSources[name];
        check(source.includes(token), `cache generation mismatch in ${name}`, { version, token });
    }
    const cssToken = `css/click2026.css?build=${version}`;
    check(assetSources.index.includes(cssToken), "cache generation mismatch in engine CSS",
        { version, token: cssToken });
});

suite("supplied v5 position: bounded root proof certifies the global zero", () => {
    const game = new Game("?v=5&g=Bp90fqatzsB7kFTAXXPCEWyEfOe9QpfTxpzrosY7GaqDbBs0gqCRIQnwnZa");
    const position = game.getStartPosition();
    check(remainingOf(position) === 144, "supplied proof fixture is not the full board", {
        remaining: remainingOf(position),
    });

    setIOBoard(position);
    const rootCount = eng.setBoard();
    check(rootCount === 27, "supplied proof fixture has the wrong root count", { rootCount });

    // Mirror the deterministic CPU portion of the worker's production setup.
    let seed = 1;
    for (let k = 0; k < rootCount; k++) {
        eng.playoutRoot(k, 32, seed);
        eng.playoutRootSoft(k, 4, seed);
        seed += 32;
    }
    for (const width of [8, 32, 128, 512, 2048]) {
        eng.beamBegin(width, 0);
        while (eng.beamStep(400_000) === 0) { /* complete production pass */ }
    }

    const asMoves = () => collectResults().roots.map((root, k) => ({
        ...root,
        k,
        cell: root.rep,
        score: root.best,
    }));
    const lowerOf = (move) => eng.getRootLower(move.k);
    let moves = asMoves();
    let proof = summarizePositionProof(moves, lowerOf);
    const candidates = positionProofCandidates(moves, lowerOf);
    const beforeProbeNodes = collectResults().stats.nodes;
    const budget = 2_000_000;
    let attempts = 0;

    // A budget-out may still have discovered a constructive zero. Commit the
    // witness without claiming exhaustive per-move exactness, then recompute
    // the global proof before trying the next threatening root.
    for (const candidate of candidates) {
        if (proof.positionExact || attempts >= 3) break;
        attempts++;
        eng.exactBeginChild(candidate.k, budget);
        let result = -1;
        while (result === -1) result = eng.exactStep(200_000);
        if (result >= 0) eng.exactMergeChild(candidate.k);
        else if (result === -2) eng.exactCommitChild(candidate.k);
        moves = asMoves();
        proof = summarizePositionProof(moves, lowerOf);
    }

    const after = collectResults();
    const probeNodes = after.stats.nodes - beforeProbeNodes;
    const winner = moves.find((move) => move.score === proof.positionUpper && move.exact);
    check(proof.positionExact && proof.positionLower === 0 && proof.positionUpper === 0,
        "bounded root probes did not certify the supplied position", { proof, attempts });
    check(winner !== undefined && replayLine(position, winner.line) === 0,
        "supplied position has no replayable exact clearing line", winner);
    check(attempts > 0 && attempts <= 3 && probeNodes <= attempts * (budget + 1),
        "supplied position proof exceeded its bounded probe envelope",
        { attempts, probeNodes, budget });
});

suite("budgeted child proof keeps a witness without claiming exactness", () => {
    const columns = [
        "155541400000", "535500000000", "240000000000", "531240000000",
        "513100000000", "251000000000", "553112100000", "334121000000",
        "121531215000", "344323150000", "532435342530", "000000000000",
    ];
    const position = columns.map((column) => Array.from(column, Number));
    setIOBoard(position);
    eng.setBoard();

    const before = collectResults().roots[0];
    const lower = eng.getRootLower(0);
    eng.exactBeginChild(0, 20_000);
    let result = -1;
    while (result === -1) result = eng.exactStep(10_000);
    check(result === -2, "partial-witness fixture unexpectedly completed", { result, before });

    const committed = eng.exactCommitChild(0);
    const after = collectResults().roots[0];
    check(committed === after.best && after.best < before.best,
        "budget exhaustion discarded its constructive improvement", { before, after, committed });
    check(after.best > lower && !after.exact,
        "partial positive witness was unsafely marked exact", { lower, after });
    check(replayLine(position, after.line) === after.best,
        "committed partial witness does not replay", after);
});

suite("exact operations carry a scope, root and token", () => {
    const position = Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
    for (const [x, column] of ["231", "123", "223", "132"].entries()) {
        for (let y = 0; y < column.length; y++) position[x][y] = Number(column[y]);
    }
    const fresh = () => {
        setIOBoard(position);
        eng.setBoard();
        return JSON.stringify(collectResults().roots);
    };
    const runChild = (k, budget = 100_000) => {
        const token = eng.exactBeginChild(k, budget);
        let r = -1;
        while (r === -1) r = eng.exactStep(1_000);
        return { token, r };
    };
    const unchanged = (before, title) =>
        check(JSON.stringify(collectResults().roots) === before, title);

    // a child completion is not a whole-position completion, and vice versa
    let before = fresh();
    let { token, r } = runChild(0);
    check(token > 0 && r >= 0, "scope fixture child search did not complete", { token, r });
    check(eng.exactMerge() > SIZE * SIZE, "child completion merged through the whole-position API");
    unchanged(before, "rejected whole merge changed the table");
    check(eng.exactMergeChild(1) > SIZE * SIZE, "child completion merged into another root");
    unchanged(before, "wrong-root merge changed the table");
    check(eng.exactMergeChild(0) === r, "matching child merge was rejected");
    check(collectResults().roots[0].exact, "matching child merge did not prove its root");
    check(eng.exactMergeChild(0) > SIZE * SIZE, "consumed child operation merged twice");

    before = fresh();
    check(eng.exactBegin(100_000) > 0, "whole begin issued no token");
    r = -1;
    while (r === -1) r = eng.exactStep(1_000);
    check(r >= 0, "scope fixture whole search did not complete", { r });
    check(eng.exactMergeChild(0) > SIZE * SIZE && eng.exactCommitChild(0) > SIZE * SIZE,
        "whole completion merged or committed as a child result");
    unchanged(before, "rejected child merge changed the table");
    check(eng.exactMerge() === r, "matching whole merge was rejected");
    check(eng.exactMerge() > SIZE * SIZE, "consumed whole operation merged twice");

    // a threshold or value begin reuses the arena and invalidates the token
    before = fresh();
    ({ token, r } = runChild(0));
    check(eng.thresholdBeginChild(1, 0, 1) !== -2, "arena fixture threshold begin failed");
    eng.thresholdCancel();
    check(eng.exactMergeChild(0) > SIZE * SIZE, "threshold begin left a child completion mergeable");
    unchanged(before, "stale child merge after threshold changed the table");
    ({ token, r } = runChild(0));
    let v = eng.vsBegin(1, 1);
    while (v === -1) v = eng.vsStep(1);
    check(eng.exactMergeChild(0) > SIZE * SIZE, "value begin left a child completion mergeable");
    unchanged(before, "stale child merge after value solve changed the table");

    // every token dies with setBoard
    ({ token, r } = runChild(0));
    fresh();
    check(eng.exactMergeChild(0) > SIZE * SIZE && eng.exactCommitChild(0) > SIZE * SIZE,
        "setBoard left a child operation mergeable");
    check(!collectResults().roots[0].exact, "stale merge after setBoard proved a root");

    // a witness seek proves its root only for the value the solver completed
    fresh();
    v = eng.vsBegin(0, 1_000_000);
    while (v === -1) v = eng.vsStep(1_000);
    check(v >= 0, "seek fixture value solve did not complete", { v });
    const seekBest = collectResults().roots[0].best;
    check(eng.exactChildSeek(0, 1_000_000, seekBest) > 0, "witness seek issued no token");
    let s = -1;
    while (s === -1) s = eng.exactStep(1_000);
    if (seekBest !== v) {
        check(s === seekBest && eng.exactMergeChild(0) > SIZE * SIZE,
            "unauthorized witness seek claimed exactness", { s, v, seekBest });
        check(!collectResults().roots[0].exact, "unauthorized seek marked the root exact");
    }
    check(eng.exactChildSeek(0, 1_000_000, v) > 0, "authorized seek issued no token");
    s = -1;
    while (s === -1) s = eng.exactStep(1_000);
    check(s === v && eng.exactMergeChild(0) === v, "authorized witness seek was rejected", { s, v });
    check(collectResults().roots[0].exact && collectResults().roots[0].best === v,
        "authorized seek did not prove its root");

    // budget boundary: a slice never copies, applies or counts a child beyond
    // its budget, so zero-budget and boundary searches leave exact counts
    const wide = [
        "155541400000", "535500000000", "240000000000", "531240000000",
        "513100000000", "251000000000", "553112100000", "334121000000",
        "121531215000", "344323150000", "532435342530", "000000000000",
    ].map((column) => Array.from(column, Number));
    for (const budget of [0, 1, 7, 1000]) {
        setIOBoard(wide);
        eng.setBoard();
        const nodes = collectResults().stats.nodes;
        check(eng.exactBeginChild(0, budget) > 0, "budget fixture begin failed", { budget });
        let b = -1;
        while (b === -1) b = eng.exactStep(3);
        const spent = collectResults().stats.nodes - nodes;
        check(b === -2 && spent === budget, "budget boundary expanded a stranded child",
            { budget, b, spent });
        check(eng.exactBeginChild(0, -1) === 0 && eng.exactStep(1) === -2,
            "negative budget was accepted", { budget });
    }
});

suite("whole-position exact proof raises every root lower bound", () => {
    const position = Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
    for (const [x, column] of ["231", "123", "223", "132"].entries()) {
        for (let y = 0; y < column.length; y++) position[x][y] = Number(column[y]);
    }

    setIOBoard(position);
    eng.setBoard();
    const before = collectResults().roots;
    check(before.length === 2 && before.every((_, k) => eng.getRootLower(k) === 0) &&
        before.some((root) => root.best === 5 && !root.exact),
    "positive-optimum fixture no longer has weak per-root bounds", before);

    eng.exactBegin(10_000);
    let result = -1;
    while (result === -1) result = eng.exactStep(1_000);
    check(result === 5 && eng.exactMerge() === 5,
        "whole-position fixture did not prove its positive optimum", { result });

    const after = collectResults().roots;
    check(after.every((_, k) => eng.getRootLower(k) >= 5),
        "global proof did not propagate its lower bound to every root",
        after.map((root, k) => ({ root, lower: eng.getRootLower(k) })));
    check(after.filter((root) => root.best === 5).every((root) => root.exact) &&
        after.filter((root) => root.best > 5).every((root) => !root.exact),
    "global lower bound marked the wrong parent rows exact", after);
    for (const root of after) {
        check(replayLine(position, root.line) === root.best,
            "positive-optimum merge damaged a constructive line", root);
    }

    // Whole-position B&B borrows the primary value table's key/stamp arrays
    // as a larger transient seen set. Its generation stamps must never be
    // interpreted as memoized values when the per-root solver starts next.
    // The exact child values are deliberately positive: accepting an empty
    // seen slot's zero-initialized policy word would fail deterministically.
    for (const [k, expected] of [7, 5].entries()) {
        let value = eng.vsBegin(k, 100_000);
        while (value === -1) value = eng.vsStep(1_000);
        check(value === expected,
            "transient whole-position stamp leaked into the value memo",
            { k, value, expected });
    }
});

suite("fixed-prefix threshold decisions isolate branch proofs", () => {
    // Root 0 has three legal second moves on this compact fixture. Their
    // exact values are: second 1 -> 2, second 24 -> 1, second 27 -> 4.
    // Its initial constructive score is 2 and its static lower bound is 0,
    // so both witness and no-target behavior are observable independently.
    const position = Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
    const columns = [
        [1, 1, 1, 2, 3],
        [3, 3, 3, 2, 3],
        [2, 2, 2, 1, 1],
        [1, 2, 3, 2, 3],
    ];
    for (let x = 0; x < columns.length; x++) {
        for (let y = 0; y < columns[x].length; y++) position[x][y] = columns[x][y];
    }

    const reset = () => {
        setIOBoard(position);
        eng.setBoard();
        const roots = collectResults().roots;
        const k = roots.findIndex((root) => root.rep === 0);
        check(k >= 0 && roots[k].best === 2 && eng.getRootLower(k) === 0,
            "fixed-prefix fixture lost its weak root", { k, roots });
        return k;
    };
    const begin = (k, prefix, target, budget) => {
        mem().set(Uint8Array.from(prefix), IO);
        return eng.thresholdBeginRootPrefix(k, prefix.length, target, budget);
    };
    const finish = (k, prefix, target, budget = 1) => {
        let result = begin(k, prefix, target, budget);
        let turns = 0;
        while (result < 0 && turns++ < 100_000) {
            result = result === -2
                ? begin(k, prefix, target, budget)
                : eng.thresholdStep(1);
        }
        check(turns < 100_000, "fixed-prefix threshold did not terminate",
            { prefix, target, result, turns });
        return result;
    };

    // Pause second=1 before expanding a node, then begin second=24 with the
    // same root, target and prefix length. Resuming by shape alone would keep
    // the old board and return the former branch's miss (2); byte-identity
    // must restart on second=24 and recover its score-1 witness instead.
    let k = reset();
    check(begin(k, [1], 1, 0) === -1 && eng.thresholdStep(1) === -2,
        "fixed-prefix resume fixture did not retain a paused frontier");
    const witness = finish(k, [24], 1);
    check(witness === 1 && eng.thresholdMerge() === 1,
        "a different same-length prefix resumed the stale branch", { witness });
    let after = collectResults().roots;
    check(after[k].best === 1 && after[k].line[0] === 0 && after[k].line[1] === 24 &&
        replayLine(position, after[k].line) === 1,
    "fixed-prefix witness did not prepend root and saved prefix", after[k]);

    // Exhausting second=1 proves only that fixed branch is above target 1.
    // It is not a lower bound for the parent, because sibling second=24 has a
    // score-1 witness. Neither that root nor any unrelated root may change.
    k = reset();
    const before = collectResults().roots;
    const lowers = before.map((_, root) => eng.getRootLower(root));
    const miss = finish(k, [1], 1);
    check(miss === 2 && eng.thresholdMerge() === 2,
        "fixed-prefix miss returned the wrong threshold certificate", { miss });
    after = collectResults().roots;
    check(after.every((entry, index) =>
        eng.getRootLower(index) === lowers[index] &&
        JSON.stringify(entry) === JSON.stringify(before[index])),
    "one fixed-prefix miss raised or otherwise changed a parent row", {
        before,
        after,
        lowers,
        afterLowers: after.map((_, root) => eng.getRootLower(root)),
    });

    // A new begin consumes the old completed decision before it starts. Until
    // the new prefix completes, thresholdMerge must not expose the stale miss.
    check(begin(k, [24], 1, 0) === -1 && eng.thresholdMerge() > SIZE * SIZE,
        "a stale fixed-prefix completion remained mergeable after a new begin");
    eng.thresholdCancel();

    // The pool-facing lower bridge is monotonic and interval-checked. It may
    // mark a row exact only when complete manifest coverage meets the already
    // replayable constructive score.
    k = reset();
    const rootCell = collectResults().roots[k].rep;
    check(eng.seedRootLowerByCell(rootCell, 1) === 1 &&
        eng.getRootLower(k) === 1 && !collectResults().roots[k].exact,
    "partial certified lower did not preserve the root interval");
    check(eng.seedRootLowerByCell(rootCell, 3) === 0 && eng.getRootLower(k) === 1,
        "caller-composed lower crossed the constructive upper bound");
    check(eng.seedRootLowerByCell(rootCell, 2) === 1 &&
        eng.getRootLower(k) === 2 && collectResults().roots[k].exact,
    "complete certified lower did not close the exact root interval");
});

suite("threshold solver persists and composes completed no-target proofs", () => {
    const position = Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
    for (const [x, column] of ["231", "123", "223", "132"].entries()) {
        for (let y = 0; y < column.length; y++) position[x][y] = Number(column[y]);
    }
    const childPosition = Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
    for (const [x, column] of ["23122", "2213", "113313", "23"].entries()) {
        for (let y = 0; y < column.length; y++) childPosition[x][y] = Number(column[y]);
    }

    const finishWhole = (target, budget = 1) => {
        let result = eng.thresholdBegin(target, budget);
        let turns = 0;
        while (result < 0 && turns++ < 1_000_000) {
            result = result === -2
                ? eng.thresholdBegin(target, budget)
                : eng.thresholdStep(1);
        }
        check(turns < 1_000_000, "resumable whole threshold did not terminate",
            { target, result, turns });
        return result;
    };
    const finishChild = (k, target, budget = 1) => {
        let result = eng.thresholdBeginChild(k, target, budget);
        let turns = 0;
        while (result < 0 && turns++ < 1_000_000) {
            result = result === -2
                ? eng.thresholdBeginChild(k, target, budget)
                : eng.thresholdStep(1);
        }
        check(turns < 1_000_000, "resumable child threshold did not terminate",
            { k, target, result, turns });
        return result;
    };

    setIOBoard(position);
    eng.setBoard();
    const before = collectResults().roots;
    check(before.some((root) => root.best === 5),
        "threshold fixture lost its constructive score-5 incumbent", before);
    check(finishWhole(4) === 5 && eng.thresholdMerge() === 5,
        "completed below-five decision did not merge lower bound 5");
    let after = collectResults().roots;
    check(after.every((_, k) => eng.getRootLower(k) >= 5) &&
        after.filter((root) => root.best === 5).every((root) => root.exact),
    "whole threshold miss did not compose into the positive optimum", after);

    // The completed root-board certificate is persistent and monotone: a
    // no-zero proof answers target 0 immediately, but it cannot answer the
    // stronger target 1 query. That query must return a replayable witness.
    check(eng.thresholdBegin(4, 0) === 5 && eng.thresholdMerge() === 5,
        "completed threshold certificate was not reused");
    const witness = finishWhole(5, 1);
    check(witness <= 5 && eng.thresholdMerge() <= 5,
        "weaker certificate incorrectly pruned a target-5 witness", { witness });
    after = collectResults().roots;
    const winning = after.find((root) => root.best <= 5);
    check(winning && replayLine(position, winning.line) === winning.best,
        "threshold witness did not leave a replayable line", winning);

    // Child completion raises exactly one row. A partial prefix/child result
    // can never manufacture a lower bound for its siblings.
    setIOBoard(childPosition);
    eng.setBoard();
    const childBefore = collectResults().roots;
    const childLowersBefore = childBefore.map((_, k) => eng.getRootLower(k));
    const ac = childBefore.findIndex((root) => root.rep === 2);
    check(ac >= 0 && finishChild(ac, 0) === 1 && eng.thresholdMerge() === 1,
        "AC child threshold did not prove value above zero", { ac });
    const childAfter = collectResults().roots;
    check(eng.getRootLower(ac) === 1 && !childAfter[ac].exact &&
        childAfter.every((root, k) => k === ac ||
            eng.getRootLower(k) === childLowersBefore[k]),
    "child threshold changed an unsearched sibling", {
        ac,
        before: childLowersBefore,
        after: childAfter.map((_, k) => eng.getRootLower(k)),
        roots: childAfter,
    });

    // Every solver/context change consumes the previous completion token.
    setIOBoard(position);
    eng.setBoard();
    check(finishWhole(4, 1000) === 5, "stale-merge setup did not finish");
    check(eng.thresholdBeginChild(999, 0, 1) === -2 &&
        eng.thresholdMerge() > SIZE * SIZE,
    "invalid threshold begin left an old proof mergeable");
    check(finishWhole(4, 1000) === 5, "setBoard stale-merge setup did not finish");
    setIOBoard(position);
    eng.setBoard();
    check(eng.thresholdMerge() > SIZE * SIZE,
        "setBoard left an old threshold proof mergeable");
});

suite("value search consumes threshold certificates as lower bounds", () => {
    // unified probe: exact entries win, the strongest certificate is reported,
    // transient stamps and same-bucket foreign keys are ignored
    const probeBoard = Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
    for (const [x, column] of ["23122", "2213", "113313", "23"].entries()) {
        for (let y = 0; y < column.length; y++) probeBoard[x][y] = Number(column[y]);
    }
    const probe = () => ({ exact: eng.testVttProbe(), lower: eng.testVttHitLower(), move: eng.testVttHitMove() });
    const clearBucket = () => {
        for (let way = 0; way < 4; way++) eng.testVttInject(way, 0, 0, 0, 0);
    };
    setIOBoard(probeBoard);
    clearBucket();
    check(JSON.stringify(probe()) === JSON.stringify({ exact: -1, lower: -1, move: -1 }),
        "empty bucket probe is not a clean miss", probe());
    eng.testVttInject(0, 0, 2, 0, 0);
    check(probe().exact === -1 && probe().lower === 1, "stamp 2 did not decode as lower 1", probe());
    eng.testVttInject(0, 0, 146, 0, 0);
    check(probe().lower === 145, "stamp 146 did not decode as lower 145", probe());
    eng.testVttInject(0, 0, 147, 0, 0);
    check(probe().lower === -1 && probe().exact === -1, "transient stamp 147 was consumed", probe());
    clearBucket();
    eng.testVttInject(0, 0, 5, 0, 0);
    eng.testVttInject(1, 0, 40, 0, 0);
    eng.testVttInject(2, 0, 12, 0, 0);
    check(probe().lower === 39, "strongest matching certificate was not selected", probe());
    eng.testVttInject(3, 0, 1, 3, 7);
    check(JSON.stringify(probe()) === JSON.stringify({ exact: 3, lower: 39, move: 7 }),
        "exact entry did not take precedence over certificates", probe());
    clearBucket();
    eng.testVttInject(0, 1, 100, 0, 0);
    eng.testVttInject(1, 2, 1, 4, 9);
    check(JSON.stringify(probe()) === JSON.stringify({ exact: -1, lower: -1, move: -1 }),
        "same-bucket entries with another key were consumed", probe());
    clearBucket();

    // Root AC (rep 2) has exact value 1 and static lower bound 0. A certificate
    // `value > 0` for its child board — as left by another root's threshold
    // search, a coordinated prefix task or an earlier position — must raise
    // the root frame bound: the value solve returns the same value and a
    // replayable line with no more expansions than a cold table needs.
    setIOBoard(probeBoard);
    eng.setBoard();
    const ac = collectResults().roots.findIndex((root) => root.rep === 2);
    check(eng.getRootLower(ac) === 0, "certificate fixture root bound is not weak");
    const coldEng = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {
        env: { abort: () => { throw new Error("wasm abort"); } },
    }).exports;
    new Uint8Array(coldEng.memory.buffer).set(positionToBytes(probeBoard), coldEng.ioPtr());
    coldEng.setBoard();
    const coldNodes = () => {
        const len = coldEng.collect();
        return new DataView(coldEng.memory.buffer, coldEng.ioPtr(), len).getUint32(4, true);
    };
    const coldBefore = coldNodes();
    let coldValue = coldEng.vsBegin(ac, 10_000_000);
    while (coldValue === -1) coldValue = coldEng.vsStep(1_000);
    const coldSpent = coldNodes() - coldBefore;

    eng.childToIO(ac);
    eng.testVttInject(0, 0, 2, 0, 0); // value > 0 for the child board itself
    const hitsBefore = eng.getVttCertificateHits();
    const before = collectResults().stats.nodes;
    let value = eng.vsBegin(ac, 10_000_000);
    while (value === -1) value = eng.vsStep(1); // one-position slicing
    const spent = collectResults().stats.nodes - before;
    check(value === 1 && value === coldValue, "warmed value solve changed the value", { value, coldValue });
    check(eng.getVttCertificateHits() > hitsBefore, "value solve consumed no certificate");
    check(spent <= coldSpent, "certificates increased value-search expansions", { spent, coldSpent });
    check(eng.vsBuildLine(ac, value) === 1 || eng.seedExactByCell(2, value) === 1,
        "warmed value solve left no line");
    const proven = collectResults().roots[ac];
    check(proven.exact && proven.best === 1 && replayLine(probeBoard, proven.line) === 1,
        "warmed value solve did not prove a replayable line", proven);

    // the same root's own threshold miss raises its bound directly; the
    // later value solve must still agree with the certificate-free value
    setIOBoard(probeBoard);
    eng.setBoard();
    let miss = eng.thresholdBeginChild(ac, 0, 10_000_000);
    while (miss === -1) miss = eng.thresholdStep(1_000);
    check(miss === 1 && eng.thresholdMerge() === 1, "certificate fixture threshold did not miss", { miss });
    let after = eng.vsBegin(ac, 10_000_000);
    while (after === -1) after = eng.vsStep(1_000);
    check(after === 1, "value solve after an own threshold miss changed the value", { after });
});

suite("threshold decisions agree with exhaustive small-board values", () => {
    const memo = new Map();
    const brute = (position) => {
        const key = position.flat().join("");
        if (memo.has(key)) return memo.get(key);
        const groups = enumerateGroups(position);
        if (groups.length === 0) {
            const value = remainingOf(position);
            memo.set(key, value);
            return value;
        }
        let value = SIZE * SIZE;
        for (const group of groups) {
            const child = clonePosition(position);
            removeGroup(child, group.cells);
            value = Math.min(value, brute(child));
        }
        memo.set(key, value);
        return value;
    };
    const finish = (target) => {
        let result = eng.thresholdBegin(target, 1);
        let turns = 0;
        while (result < 0 && turns++ < 1_000_000) {
            result = result === -2
                ? eng.thresholdBegin(target, 1)
                : eng.thresholdStep(1);
        }
        check(turns < 1_000_000, "one-node threshold resumes did not terminate",
            { target, result, turns });
        return result;
    };

    const rnd = mulberry32(0x7A12E501);
    for (let sample = 0; sample < 24; sample++) {
        const position = Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
        const columns = 2 + Math.floor(rnd() * 3);
        for (let x = 0; x < columns; x++) {
            const height = 2 + Math.floor(rnd() * 4);
            for (let y = 0; y < height; y++) position[x][y] = 1 + Math.floor(rnd() * 3);
        }
        if (enumerateGroups(position).length === 0) continue;
        const value = brute(position);
        for (const target of new Set([Math.max(0, value - 1), value, value + 1])) {
            setIOBoard(position);
            eng.setBoard();
            const result = finish(target);
            const merged = eng.thresholdMerge();
            check(result === merged && (value <= target ? result <= target : result === target + 1),
                "threshold decision disagrees with brute force",
                { sample, target, value, result, merged });
            const roots = collectResults().roots;
            if (value <= target) {
                check(roots.some((root) => root.best <= target &&
                    replayLine(position, root.line) === root.best),
                "threshold witness did not replay to its claimed terminal",
                { sample, target, value, roots });
            } else {
                check(roots.every((_, k) => eng.getRootLower(k) >= target + 1),
                    "threshold miss did not raise every root safely",
                    { sample, target, value, roots });
            }
        }
    }
});

suite("clear seek decisions agree with exhaustive small-board values", () => {
    const memo = new Map();
    const brute = (position) => {
        const key = position.flat().join("");
        if (memo.has(key)) return memo.get(key);
        const groups = enumerateGroups(position);
        let value = groups.length === 0 ? remainingOf(position) : SIZE * SIZE;
        for (const group of groups) {
            const child = clonePosition(position);
            removeGroup(child, group.cells);
            value = Math.min(value, brute(child));
        }
        memo.set(key, value);
        return value;
    };

    const SLOTS = eng.CS_SLOTS.value;
    const WHOLE = eng.CS_SCOPE_WHOLE.value;
    const SET = eng.CS_SCOPE_SET.value;
    const MODES = [
        0,
        eng.CS_MODE_SCAN.value | eng.CS_MODE_COMMUTE.value,
        eng.CS_MODE_SCAN.value,
        eng.CS_MODE_CONTACT.value | eng.CS_MODE_NO_TABU.value | eng.CS_MODE_RANDOM.value | (7 << 8),
        eng.CS_MODE_NO_TABU.value,
        eng.CS_MODE_RANDOM.value | (0x1234 << 8),
        eng.CS_MODE_RANDOM.value | eng.CS_MODE_NO_TABU.value | (0x77 << 8),
    ];
    // Requests csBegin could not answer from the root table: the test is
    // vacuous if the instant baselines decide everything.
    const searched = { unguided: 0, guided: 0 };

    const load = (position) => {
        setIOBoard(position);
        eng.setBoard();
        return collectResults().roots;
    };
    const begin = (slot, scope, guide, target, mode, flags) => {
        if (flags) mem().set(flags, IO);
        const result = eng.csBegin(slot, scope, guide, target, mode);
        if (result === -1) searched[guide >= 0 ? "guided" : "unguided"]++;
        return result;
    };
    const finish = (slot, scope, guide, target, mode, chunk, flags) => {
        let result = begin(slot, scope, guide, target, mode, flags);
        let turns = 0;
        while (result === -1 && turns++ < 1_000_000) result = eng.csStep(slot, chunk);
        check(result >= 0, "clear seek did not finish", { slot, scope, guide, target, mode, result });
        return result;
    };
    const lowersOf = (roots) => roots.map((_, k) => eng.getRootLower(k));
    // A bound may never cross the exact value of its row, and every line is a
    // legal line of its own row that ends at the claimed score.
    const sound = (position, values, context) => {
        const roots = collectResults().roots;
        roots.forEach((root, k) => {
            check(eng.getRootLower(k) <= values[k] && root.best >= values[k],
                "clear seek bound crossed the exact row value",
                { ...context, k, value: values[k], lower: eng.getRootLower(k), best: root.best });
            check(replayLine(position, root.line) === root.best &&
                root.cells.includes(root.line[0]),
            "clear seek line does not replay inside its row", { ...context, k, root });
        });
        return roots;
    };

    const rnd = mulberry32(0xC1EA25EE);
    let samples = 0;
    for (let sample = 0; sample < 100; sample++) {
        const position = Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
        const columns = sample < 60 ? 3 + Math.floor(rnd() * 3) : SIZE;
        for (let x = 0; x < columns; x++) {
            const height = sample < 60 ? 2 + Math.floor(rnd() * 4) : 1 + Math.floor(rnd() * 2);
            for (let y = 0; y < height; y++) position[x][y] = 1 + Math.floor(rnd() * 3);
        }
        const groups = enumerateGroups(position);
        if (groups.length < 2) continue;
        samples++;
        const first = load(position);
        const values = first.map((root) => {
            const child = clonePosition(position);
            removeGroup(child, root.cells.map(fieldOf));
            return brute(child);
        });
        const value = Math.min(...values);
        const mode = (i) => MODES[(sample + i) % MODES.length];
        const chunk = 1 + (sample % 3);

        // whole position: a witness at or below the value, a proof above it
        for (const [i, target] of [value - 1, value, value + 1].entries()) {
            if (target < 0) continue;
            load(position);
            const result = finish(i, WHOLE, -1, target, mode(i), chunk);
            const roots = sound(position, values, { sample, scope: "whole", target });
            if (value <= target) {
                check(result <= target && roots.some((root) => root.best <= target),
                    "whole clear seek missed an existing line", { sample, target, value, result });
            } else {
                check(result === target + 1 &&
                    lowersOf(roots).every((lower) => lower >= target + 1),
                "whole clear seek miss did not raise every row", { sample, target, value, result });
            }
        }

        for (let k = 0; k < values.length; k++) {
            // one row: a miss raises that row only and certifies nothing
            // about the analysis board
            if (values[k] > 0) {
                const target = values[k] - 1;
                const before = lowersOf(load(position));
                const result = finish(SLOTS - 1, k, -1, target, mode(k), chunk);
                const after = lowersOf(sound(position, values, { sample, scope: k, target }));
                check(result === values[k] && after[k] === values[k] &&
                    after.every((lower, j) => j === k || lower === before[j]),
                "row clear seek miss changed another row", { sample, k, target, before, after });
                const whole = finish(0, WHOLE, -1, target, mode(k + 1), chunk);
                sound(position, values, { sample, scope: "whole after row", target });
                check(value <= target ? whole <= target : whole === target + 1,
                    "a row miss decided the whole position", { sample, k, target, value, whole });
            }
            // one row at its value, following the best line of another row
            const roots = load(position);
            const guide = roots.map((root, j) => ({ j, best: root.best }))
                .filter(({ j }) => j !== k).sort((a, b) => a.best - b.best)[0].j;
            const result = finish(k % SLOTS, k, guide, values[k], mode(k), chunk);
            const after = sound(position, values, { sample, scope: k, guide, target: values[k] });
            check(result === values[k] && after[k].best === values[k],
                "guided row clear seek missed the row value", { sample, k, guide, result });
        }

        // a set of rows: only its members are searched and raised
        const flags = Uint8Array.from(values, (_, k) => (k % 2 === sample % 2 ? 1 : 0));
        const members = values.filter((_, k) => flags[k] !== 0);
        if (members.length > 0) {
            const lowest = Math.min(...members);
            if (lowest > 0) {
                const before = lowersOf(load(position));
                const result = finish(2, SET, -1, lowest - 1, mode(2), chunk, flags);
                const after = lowersOf(sound(position, values, { sample, scope: "set miss" }));
                check(result === lowest && after.every((lower, k) =>
                    (flags[k] !== 0 ? lower >= lowest : lower === before[k])),
                "set clear seek miss raised the wrong rows", { sample, flags, before, after });
            }
            load(position);
            const result = finish(3, SET, -1, lowest, mode(3), chunk, flags);
            const after = sound(position, values, { sample, scope: "set witness" });
            check(result <= lowest && after.some((root, k) => flags[k] !== 0 && root.best === lowest),
                "set clear seek missed a member line", { sample, flags, lowest, result });
        }

        // every slot at once, one expansion per turn, sharing certificates
        for (const target of [value - 1, value]) {
            if (target < 0) continue;
            load(position);
            const open = [];
            const results = [];
            for (let slot = 0; slot < SLOTS; slot++) {
                const result = begin(slot, WHOLE, -1, target, slot === 0 ? MODES[1] : mode(slot));
                if (result === -1) open.push(slot);
                else results.push(result);
            }
            for (let turns = 0; open.length > 0 && turns < 1_000_000; turns++) {
                const slot = open.shift();
                const result = eng.csStep(slot, 1);
                if (result === -1) open.push(slot);
                else results.push(result);
            }
            sound(position, values, { sample, scope: "interleaved", target });
            check(open.length === 0 && results.length === SLOTS && results.every((result) =>
                (value <= target ? result >= 0 && result <= target : result === target + 1)),
            "interleaved clear seeks disagree with brute force", { sample, target, value, results });
        }
    }
    check(samples >= 30 && searched.unguided >= 100 && searched.guided >= 10,
        "clear seek fixture no longer exercises the search", { samples, searched });

    // request validation, and every way a slot stops
    const position = Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
    for (const [x, column] of ["23122", "2213", "113313", "23"].entries()) {
        for (let y = 0; y < column.length; y++) position[x][y] = Number(column[y]);
    }
    const count = load(position).length;
    check(eng.csBegin(SLOTS, WHOLE, -1, 0, 0) === -2 && eng.csBegin(-1, WHOLE, -1, 0, 0) === -2 &&
        eng.csBegin(0, count, -1, 0, 0) === -2 && eng.csBegin(0, SET - 1, -1, 0, 0) === -2 &&
        eng.csBegin(0, WHOLE, count, 0, 0) === -2 && eng.csBegin(0, WHOLE, -1, -1, 0) === -2 &&
        eng.csBegin(0, WHOLE, -1, SIZE * SIZE + 1, 0) === -2,
    "clear seek accepted an invalid request");
    check(eng.csStep(0, 1) === -2 && eng.csStep(SLOTS, 1) === -2, "an idle clear seek slot stepped");
    const openSlots = () => {
        load(position);
        return eng.csBegin(0, WHOLE, -1, 0, 0) === -1 && eng.csBegin(1, WHOLE, -1, 0, MODES[1]) === -1;
    };
    check(openSlots(), "clear seek fixture is decided without search");
    eng.csCancel(0);
    check(eng.csStep(0, 1) === -2 && eng.csStep(1, 1) === -1, "csCancel stopped the wrong slot");
    eng.csCancel(-1);
    check(eng.csStep(1, 1) === -2, "csCancel(-1) left a slot open");
    check(openSlots(), "clear seek fixture is decided without search");
    load(position);
    check(eng.csStep(0, 1) === -2 && eng.csStep(1, 1) === -2, "setBoard left a clear seek open");
});

// --- 5: exact solver vs brute force -------------------------------------------

suite("exact solver agrees with brute force on small boards", () => {
    const rnd = mulberry32(5150);

    // reference: exhaustive DFS minimum over all move sequences
    function bruteForce(position, memo = new Map()) {
        const key = position.flat().join("");
        const seen = memo.get(key);
        if (seen !== undefined) return seen;

        const groups = enumerateGroups(position);
        if (groups.length === 0) {
            const r = remainingOf(position);
            memo.set(key, r);
            return r;
        }
        let best = Infinity;
        for (const group of groups) {
            const pos = clonePosition(position);
            removeGroup(pos, extractGroup(pos, group.rep));
            best = Math.min(best, bruteForce(pos, memo));
        }
        memo.set(key, best);
        return best;
    }

    // small dense boards (collapsed by construction) with guaranteed groups
    function smallBoard() {
        const cols = 4 + Math.floor(rnd() * 2);
        const rows = 3 + Math.floor(rnd() * 2);
        const position = Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
        for (let i = 0; i < cols; i++) {
            for (let j = 0; j < rows; j++) {
                position[i][j] = 1 + Math.floor(rnd() * 3);
            }
        }
        return position;
    }

    let solved = 0;
    for (let iter = 0; iter < 15; iter++) {
        const position = smallBoard();
        if (enumerateGroups(position).length === 0) continue;

        setIOBoard(position);
        eng.setBoard();
        eng.exactBegin(2_000_000);
        let result = -1;
        while (result === -1) result = eng.exactStep(200_000);
        if (result === -2) continue; // budget exceeded — no claim made, nothing to check

        const expected = bruteForce(position);
        check(result === expected, "exact solver wrong", { iter, result, expected });

        eng.exactMerge();
        const { roots } = collectResults();
        const bestRoot = Math.min(...roots.map((r) => r.best));
        check(bestRoot === result, "exact merge did not surface the optimum", { iter, bestRoot, result });
        for (const r of roots.filter((x) => x.exact)) {
            const childPos = clonePosition(position);
            removeGroup(childPos, extractGroup(childPos, fieldOf(r.rep)));
            const expectedMove = enumerateGroups(childPos).length === 0
                ? remainingOf(childPos) : bruteForce(childPos);
            check(r.best === expectedMove, "exact flag has wrong per-move value",
                { iter, r, expectedMove });
        }
        solved++;

        // per-move proofs: each root child solved exactly must match the brute
        // force of its child position, carry the flag, and stay replayable
        for (let k = 0; k < roots.length; k++) {
            const childPos = clonePosition(position);
            removeGroup(childPos, extractGroup(childPos, fieldOf(roots[k].rep)));
            const expectedChild = enumerateGroups(childPos).length === 0
                ? remainingOf(childPos) : bruteForce(childPos);

            eng.exactBeginChild(k, 2_000_000);
            let r = -1;
            while (r === -1) r = eng.exactStep(200_000);
            if (r === -2) continue;
            check(r === expectedChild, "child exact solver wrong", { iter, k, r, expectedChild });
            check(eng.exactMergeChild(k) === expectedChild, "child merge value wrong", { iter, k });
        }
        const proven = collectResults().roots;
        for (const r of proven.filter((x) => x.exact)) {
            check(replayLine(position, r.line) === r.best, "proven line does not replay", { iter, r });
        }
    }
    check(solved >= 10, "too few exact instances solved", { solved });
});

// --- 6: example games ---------------------------------------------------------

suite("example games: engine analyzes real start positions", () => {
    const examples = [
        "?position=544341454153245551352111315534254113553554342242333515335513533415541542111541422113121311534345113215252332331311244443442542241513343551454125&moves=65,54,21&times=533,929,374",
        "?position=325543113314113135211541443415522322133121452555454312541423142452333321342251314552432544244431224151231425333345115312311242234331554443232431&moves=34,19,29&times=529,648,453",
    ];

    for (const [idx, str] of examples.entries()) {
        const game = new Game(str);
        const position = game.getStartPosition();
        check(position.length === SIZE, "example failed to load", { idx });

        setIOBoard(position);
        eng.setBoard();
        for (const width of [8, 32, 128, 512]) {
            eng.beamBegin(width, 0);
            while (eng.beamStep(100000) === 0) { /* run */ }
        }

        const { roots, stats } = collectResults();
        const best = Math.min(...roots.map((r) => r.best));
        const bestRoot = roots.find((r) => r.best === best);
        check(replayLine(position, bestRoot.line) === best, "example best line broken", { idx });
        console.log(`      example ${idx + 1}: ${stats.remaining} cells, ${roots.length} moves, ` +
            `best final ${best} (${(stats.nodes / 1e6).toFixed(1)}M nodes)`);
    }
});

// --- benchmark ----------------------------------------------------------------

suite("benchmark", () => {
    const rnd = mulberry32(1);
    const position = randomPosition(rnd);
    setIOBoard(position);
    eng.setBoard();

    const t0 = performance.now();
    eng.beamBegin(512, 0);
    while (eng.beamStep(100000) === 0) { /* run */ }
    const dt = performance.now() - t0;
    const { stats } = collectResults();
    console.log(`      width 512 pass: ${(stats.nodes / 1e6).toFixed(2)}M nodes in ${dt.toFixed(0)} ms ` +
        `(${(stats.nodes / dt / 1000).toFixed(2)}M nodes/s)`);

    // quality snapshot: full widening schedule on 10 fresh boards
    let cleared = 0, totalFinal = 0;
    const t1 = performance.now();
    for (let b = 0; b < 10; b++) {
        setIOBoard(randomPosition(rnd));
        eng.setBoard();
        for (const width of [8, 32, 128, 512]) {
            eng.beamBegin(width, 0);
            while (eng.beamStep(100000) === 0) { /* run */ }
        }
        const { roots } = collectResults();
        const best = Math.min(...roots.map((r) => r.best));
        totalFinal += best;
        if (best === 0) cleared++;
    }
    const dt1 = performance.now() - t1;
    console.log(`      quality: ${cleared}/10 boards cleared, mean final ${(totalFinal / 10).toFixed(1)}, ` +
        `${(dt1 / 10).toFixed(0)} ms/board`);
});

console.log(failures === 0 ? "\nAll engine tests passed." : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
