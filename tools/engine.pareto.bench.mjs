/**
 * Click2026 — proof-pareto-v2 benchmark harness (development tool).
 *
 * Measures the two release objectives of docs/BENCHMARKS.md directly from the
 * pool's pre-limiter merged results: the first replayable proven zero (Z) and
 * the first all-moves-exact snapshot (A). One case is one uninterrupted cold
 * analysis (fresh pool, empty caches, stopOnZero off) in headless Chrome.
 *
 * Profiles:
 *   canonical-work       one CPU lane, GPU off, 100% — coordinate: cpuPositions
 *   production-latency   pinned lanes (default 16) + GPU, 100% — coordinate: ms
 *
 * Builds: every --build=<name>=<dir> is served on its own port; cases run
 * interleaved across builds (B-A, then A-B per repetition) so drift cannot
 * favor one build. The default build is the repository itself.
 *
 * Usage:
 *   node tools/engine.pareto.bench.mjs --profile=canonical-work
 *       [--build=baseline=C:/path/to/copy] [--build=candidate=.]
 *       [--cases=critical|initial|all|id,id] [--count=100] [--start=1]
 *       [--repetitions=1] [--timeout=900000] [--lanes=16] [--gpu=1]
 *       [--run-id=...] [--pair-id=...] [--label=...] [--out=file.jsonl]
 *       [--manifest=docs/pareto/cases.json] [--freeze] [--port=8300]
 *
 * --freeze writes reference exact values for cases without one from the
 * first build's completed all-moves proof (the reference commit run only).
 *
 * Copyright 2014-2026, Hrvoje Abraham ahrvoje@gmail.com
 * Released under the MIT license.
 */

import puppeteer from "puppeteer-core";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, fsyncSync, openSync, writeSync, closeSync, mkdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, extname, isAbsolute, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const option = (name, fallback) =>
    args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const flag = (name) => args.includes(`--${name}`);

const profile = option("profile", "");
if (!["canonical-work", "production-latency"].includes(profile)) {
    console.error("usage: --profile=canonical-work|production-latency (see file header)");
    process.exit(2);
}
const canonical = profile === "canonical-work";
const lanes = canonical ? 1 : Math.max(1, Math.min(16, Number(option("lanes", "16"))));
const gpuEnabled = canonical ? false : option("gpu", "1") !== "0";
const casesOption = option("cases", "all");
const count = Number(option("count", "100"));
const startIndex = Number(option("start", "1"));
const seedBase = Number(option("seed-base", "1000"));
const repetitions = Math.max(1, Number(option("repetitions", "1")));
const timeoutMs = Number(option("timeout", "900000"));
const runId = option("run-id", new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, ""));
const pairId = option("pair-id", runId);
const label = option("label", "");
const manifestPath = resolve(repoRoot, option("manifest", "docs/pareto/cases.json"));
const outPath = resolve(repoRoot, option("out", `docs/pareto/runs/${runId}.jsonl`));
const basePort = Number(option("port", "8300"));
const freeze = flag("freeze");
const builds = args.filter((arg) => arg.startsWith("--build=")).map((arg) => {
    const spec = arg.slice(8);
    const eq = spec.indexOf("=");
    const name = eq < 0 ? spec : spec.slice(0, eq);
    const dir = eq < 0 ? repoRoot : spec.slice(eq + 1);
    return { name, root: normalize(isAbsolute(dir) ? dir : resolve(repoRoot, dir)) };
});
if (builds.length === 0) builds.push({ name: "candidate", root: repoRoot });

// --- corpus ------------------------------------------------------------------

// Twin of boardDigits() in engine.initial.bench.mjs: the fixed corpus.
function mulberry32(seed) {
    return () => {
        seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function boardDigits(seed) {
    const rnd = mulberry32(seed);
    let digits = "";
    for (let cell = 0; cell < 144; cell++) digits += 1 + Math.floor(rnd() * 5);
    return digits;
}

const { SIZE, enumerateGroups } = await import("../src/scripts/board.js");
const positionOf = (digits) => Array.from({ length: SIZE }, (_, col) =>
    Array.from({ length: SIZE }, (_, row) => Number(digits[col * SIZE + row])));
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const boardBytesOf = (digits) => Uint8Array.from(digits, Number);
const legalRootsOf = (digits) => enumerateGroups(positionOf(digits))
    .map((group) => group.rep[0] * SIZE + group.rep[1]);
const identityOf = (entry) => ({
    id: entry.id, category: entry.category, seed: entry.seed ?? null, board: entry.board,
    boardSha256: entry.boardSha256, legalRoots: entry.legalRoots,
});

// --- manifest (append-only case identity, frozen reference values) -----------

const manifest = existsSync(manifestPath)
    ? JSON.parse(await readFile(manifestPath, "utf8"))
    : { schema: 1, counterSchema: "engine-positions-v2",
        hashCovers: ["id", "category", "seed", "board", "boardSha256", "legalRoots"],
        terminalBoards: "excluded: every case has at least one legal root", cases: [] };
const knownCases = new Map(manifest.cases.map((entry) => [entry.id, entry]));
const initialCases = [];
for (let index = startIndex; index <= count; index++) {
    const seed = seedBase + index;
    const id = `initial-${seed}`;
    if (!knownCases.has(id)) {
        const board = boardDigits(seed);
        knownCases.set(id, { id, category: "initial", seed, board,
            boardSha256: sha256(boardBytesOf(board)), legalRoots: legalRootsOf(board),
            reference: null });
    }
    initialCases.push(id);
}
const criticalCases = manifest.cases.filter((entry) => entry.category === "critical")
    .map((entry) => entry.id);
const selected = casesOption === "all" ? [...criticalCases, ...initialCases] :
    casesOption === "critical" ? criticalCases :
    casesOption === "initial" ? initialCases : casesOption.split(",");
for (const id of selected) {
    if (!knownCases.has(id)) throw new Error(`unknown case ${id}`);
}
async function saveManifest() {
    // append-only: existing entries keep their position, new ones follow
    const ordered = manifest.cases.slice();
    for (const entry of knownCases.values()) {
        if (!manifest.cases.includes(entry)) ordered.push(entry);
    }
    manifest.cases = ordered;
    mkdirSync(dirname(manifestPath), { recursive: true });
    await writeFile(manifestPath, JSON.stringify(manifest, null, 1) + "\n");
}
await saveManifest();
// identity of the whole case set; records also carry their own boardSha256
const manifestSha256 = sha256(JSON.stringify([...knownCases.values()].map(identityOf)));

// --- builds: static servers, identity ---------------------------------------

const MIME = {
    ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript",
    ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json",
};
const BENCH_PAGE = "<!doctype html><meta charset=utf-8><title>pareto bench</title>";
function serve(root, port) {
    const server = createServer(async (req, res) => {
        try {
            const path = decodeURIComponent(new URL(req.url, `http://localhost:${port}`).pathname);
            if (path === "/bench.html") {
                res.writeHead(200, { "content-type": "text/html" });
                res.end(BENCH_PAGE);
                return;
            }
            const file = normalize(join(root, path));
            if (!file.startsWith(normalize(root))) throw new Error("outside root");
            const body = await readFile(file);
            res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream",
                "cache-control": "no-store" });
            res.end(body);
        } catch {
            res.writeHead(404);
            res.end("not found");
        }
    });
    return new Promise((resolveServer, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => resolveServer(server));
    });
}

function git(root, ...gitArgs) {
    try {
        return execFileSync("git", ["-C", root, ...gitArgs],
            { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
        return null;
    }
}

const ENGINE_FILES = ["src/scripts/engine/worker.js", "src/scripts/engine/pool.js",
    "src/scripts/engine/schedule.js", "src/scripts/engine/gpu.js", "src/scripts/board.js"];
const WASM_FILES = {
    "primary-simd": "src/scripts/engine/engine.wasm",
    "primary-scalar": "src/scripts/engine/engine-scalar.wasm",
    "lane-simd": "src/scripts/engine/engine-lane.wasm",
    "lane-scalar": "src/scripts/engine/engine-lane-scalar.wasm",
};
for (const [index, build] of builds.entries()) {
    build.port = basePort + index;
    build.server = await serve(build.root, build.port);
    build.origin = `http://127.0.0.1:${build.port}`;
    const ui = await readFile(join(build.root, "src/scripts/engine-ui.js"), "utf8");
    build.assetVersion = ui.match(/ENGINE_ASSET_VERSION\s*=\s*"([^"]+)"/)?.[1] ?? "";
    const hash = createHash("sha256");
    for (const file of ENGINE_FILES) hash.update(await readFile(join(build.root, file)));
    build.wasm = {};
    for (const [variant, file] of Object.entries(WASM_FILES)) {
        const bytes = await readFile(join(build.root, file));
        hash.update(bytes);
        build.wasm[variant] = sha256(bytes);
    }
    build.sourceSha256 = hash.digest("hex");
    build.commit = git(build.root, "rev-parse", "HEAD");
    build.workingTreeDirty = build.commit === null ? null :
        git(build.root, "status", "--porcelain", "--", "asm", "src", "tools") !== "";
    if (build.commit === null) {
        // a plain copy of a working tree: identify it by the copied HEAD file
        const head = join(build.root, "HEAD-COMMIT");
        build.commit = existsSync(head)
            ? (await readFile(head, "utf8")).split(/\r?\n/)[0].trim() : "unknown";
        build.workingTreeDirty = true;
    }
}

// --- browser -----------------------------------------------------------------

const CANDIDATES = [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];
const executablePath = CANDIDATES.find(existsSync);
if (!executablePath) {
    console.error("no Chrome/Edge found");
    process.exit(1);
}
const browserFlags = ["--enable-unsafe-webgpu", "--enable-features=Vulkan", "--no-sandbox"];
const browser = await puppeteer.launch({
    executablePath,
    headless: "new",
    protocolTimeout: timeoutMs + 120_000,
    args: browserFlags.slice(), // puppeteer edits its args array in place
});
const browserVersion = await browser.version();
let gpuDriver = null;
try {
    gpuDriver = execFileSync("powershell", ["-NoProfile", "-Command",
        "Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name + ' ' + $_.DriverVersion }"],
    { encoding: "utf8" }).trim().split(/\r?\n/).join("; ");
} catch { /* not Windows or no PowerShell */ }

// --- in-page measurement --------------------------------------------------------
// Runs inside the served page: builds a pinned pool, subscribes to merged
// results before the UI limiter, evaluates the Z and A predicates with the
// independent JS rules and reports one measurement object through the
// exposed `__paretoDone` callback. It returns as soon as the analysis has
// been posted, so a wedged page can never block the harness: Node keeps its
// own watchdog and can still read `__paretoSnapshot()`.

async function startInPage(spec) {
    const { EngineWorkerPool } = await import(`/src/scripts/engine/pool.js?build=${spec.assetVersion}`);
    const { SIZE, clonePosition, extractGroup, removeGroup } = await import("/src/scripts/board.js");
    const { createMilestoneLatch } = await import("/tools/engine.pareto.latch.mjs");
    const position = Array.from({ length: SIZE }, (_, col) =>
        Array.from({ length: SIZE }, (_, row) => Number(spec.board[col * SIZE + row])));
    const replay = (line) => {
        const copy = clonePosition(position);
        for (const cell of line) {
            const group = extractGroup(copy, [Math.floor(cell / SIZE), cell % SIZE]);
            if (group.length < 2) return -1;
            removeGroup(copy, group);
        }
        return copy.flat().reduce((sum, value) => sum + (value !== 0), 0);
    };

    const workerURL = new URL(`/src/scripts/engine/worker.js?build=${spec.assetVersion}`, location.href);
    const pool = new EngineWorkerPool(workerURL, {
        laneCount: spec.lanes, cpuSearch: true, gpuAllowed: spec.gpu,
        resourcePercent: 100, gpuResourcePercent: 100,
    });
    const latch = createMilestoneLatch({ legalRoots: spec.legalRoots, replay });
    const result = {
        gpuState: null, gpuProfile: null, gpuAdapter: null, actualLanes: pool.laneCount,
        runOutcome: "completed", failureKind: null, wasmSimd: null,
    };
    const snapshot = () => {
        const { Z, A, latest, workerGeneration, laneRestartCount, staleSnapshots, mergeCount,
            stopReason, valuesByRoot } = latch.state;
        return { ...result, Z, A, latest, workerGeneration, laneRestartCount, staleSnapshots,
            mergeCount, stopReason, valuesByRoot };
    };
    window.__paretoSnapshot = snapshot;
    let reported = false;
    const finish = () => {
        if (reported) return;
        reported = true;
        clearTimeout(timer);
        pool.terminate();
        window.__paretoDone(snapshot());
    };
    const fail = (kind) => {
        if (latch.state.done) return;
        latch.state.done = true;
        result.runOutcome = "invalid";
        result.failureKind = kind;
        finish();
    };
    const timer = setTimeout(() => {
        if (latch.state.done) return;
        latch.state.done = true;
        result.runOutcome = "timeout";
        finish();
    }, spec.timeoutMs);
    const ready = await new Promise((resolveReady, reject) => {
        pool.onerror = (event) => reject(new Error(event?.message ?? "worker error"));
        pool.onmessage = (event) => {
            if (event.data.type === "ready") resolveReady(event.data);
            else if (event.data.type === "error") reject(new Error(event.data.message));
        };
    }).catch((error) => {
        clearTimeout(timer);
        pool.terminate();
        throw error;
    });
    result.gpuState = ready.gpu;
    pool.onmessage = (event) => {
        if (event.data.type === "error") fail(`pool-error: ${event.data.message}`);
    };
    pool.onerror = (event) => fail(`lane-error: ${event?.message ?? event}`);
    pool.onMergedResult = (m) => {
        if (result.gpuProfile === null && m.stats.gpuStats?.profile) {
            result.gpuProfile = m.stats.gpuStats.profile;
            result.gpuAdapter = m.stats.gpuStats.adapter;
        }
        const event = latch.observe(m);
        if (event === "fail") {
            result.runOutcome = "invalid";
            result.failureKind = latch.state.failureKind;
            finish();
        } else if (event === "all-exact") {
            result.wasmSimd = m.stats.cpu?.simd ?? null;
            finish();
        }
    };
    pool.postMessage({ type: "analyze", id: 1, board: Uint8Array.from(spec.board, Number),
        limits: { stopOnZero: false, maxTimeMs: 0, maxPositions: 0 }, resourcePercent: 100 });
    return { gpuState: ready.gpu, actualLanes: pool.laneCount };
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const withTimeout = (promise, ms, message) => Promise.race([promise,
    sleep(ms).then(() => { throw new Error(message); })]);

// One cold measurement: a fresh page, a fresh pool, the in-page latch, and a
// Node-side watchdog that outlives any wedged page or protocol call.
async function measureCase(page, build, entry) {
    let reportDone;
    const reported = new Promise((resolveDone) => { reportDone = resolveDone; });
    await page.exposeFunction("__paretoDone", (measured) => reportDone(measured));
    await page.goto(`${build.origin}/bench.html`, { waitUntil: "load", timeout: 60_000 });
    await withTimeout(page.evaluate(startInPage, {
        assetVersion: build.assetVersion, board: entry.board,
        legalRoots: entry.legalRoots, lanes, gpu: gpuEnabled, timeoutMs,
    }), 120_000, "analysis did not start within 120 s");
    try {
        return await withTimeout(reported, timeoutMs + 30_000, "watchdog");
    } catch {
        // the page never reported: read whatever it still knows and give up on it
        const partial = await withTimeout(page.evaluate(() => window.__paretoSnapshot?.() ?? null),
            10_000, "snapshot").catch(() => null);
        return { ...(partial ?? {}), runOutcome: "error", failureKind: "harness-watchdog",
            Z: partial?.Z ?? null, A: partial?.A ?? null, latest: partial?.latest ?? null,
            laneRestartCount: partial?.laneRestartCount ?? 0, mergeCount: partial?.mergeCount ?? 0,
            staleSnapshots: partial?.staleSnapshots ?? 0, valuesByRoot: null,
            actualLanes: partial?.actualLanes ?? lanes, gpuState: partial?.gpuState ?? null };
    }
}

// --- journal -----------------------------------------------------------------

mkdirSync(dirname(outPath), { recursive: true });
const journal = openSync(outPath, "a");
function appendRecord(record) {
    writeSync(journal, JSON.stringify(record) + "\n");
    fsyncSync(journal);
}

const environment = (build, measured) => ({
    profile,
    browser: browserVersion,
    os: `${os.platform()} ${os.release()}`,
    cpu: os.cpus()[0]?.model ?? null,
    gpu: measured?.gpuAdapter ?? null,
    gpuDriver,
    gpuProfile: measured?.gpuProfile ?? null,
    gpuState: measured?.gpuState ?? null,
    browserFlags,
    requestedLanes: lanes,
    actualLanes: measured?.actualLanes ?? lanes,
    cpuEnabled: true,
    gpuEnabled,
    cpuResourcePercent: 100,
    gpuResourcePercent: gpuEnabled ? 100 : 0,
    cache: "cold",
    build: build.name,
});

const identityRecord = (entry, build, repetition, orderIndex, startedAt) => ({
    schema: "proof-pareto-v2",
    counterSchema: manifest.counterSchema,
    instrumentationVersion: "proof-edge-v1",
    runId, pairId, repetition, orderIndex, startedAt, label,
    case: entry.id, category: entry.category, seed: entry.seed ?? null,
    manifest: { schema: manifest.schema, sha256: manifestSha256 },
    commit: build.commit,
    assetVersion: build.assetVersion,
    workingTreeDirty: build.workingTreeDirty,
    sourceSha256: build.sourceSha256,
    boardSha256: entry.boardSha256,
    limits: { elapsedMs: timeoutMs, cpuPositions: null, totalPositions: null },
});

const fmt = (n) => n === null || n === undefined ? "—" :
    n >= 1e9 ? (n / 1e9).toFixed(2) + "B" : n >= 1e6 ? (n / 1e6).toFixed(1) + "M" :
    n >= 1e3 ? (n / 1e3).toFixed(0) + "k" : String(Math.round(n));

// --- run ---------------------------------------------------------------------

let orderIndex = 0;
const results = [];
try {
    for (const id of selected) {
        const entry = knownCases.get(id);
        for (let repetition = 1; repetition <= repetitions; repetition++) {
            const order = repetition % 2 === 1 ? builds : builds.slice().reverse();
            for (const build of order) {
                orderIndex++;
                const startedAt = new Date().toISOString();
                const start = identityRecord(entry, build, repetition, orderIndex, startedAt);
                appendRecord({ recordType: "case-start", ...start, environment: environment(build, null) });
                const page = await withTimeout(browser.newPage(), 60_000, "newPage");
                const pageErrors = [];
                page.on("pageerror", (caught) => pageErrors.push(String(caught)));
                page.on("console", (message) => {
                    if (message.type() === "error" && !/favicon/.test(message.text())) {
                        pageErrors.push(message.text());
                    }
                });
                const wall = performance.now();
                let measured;
                try {
                    measured = await measureCase(page, build, entry);
                } catch (caught) {
                    measured = { runOutcome: "error", failureKind: String(caught?.message ?? caught),
                        Z: null, A: null, latest: null, laneRestartCount: 0, mergeCount: 0,
                        staleSnapshots: 0, valuesByRoot: null, actualLanes: lanes, gpuState: null };
                }
                await withTimeout(page.close(), 30_000, "close").catch(() => {});

                const reference = entry.reference;
                if (measured.runOutcome === "completed") {
                    if (reference) {
                        const changed = Object.entries(reference.valuesByRoot).some(([cell, value]) =>
                            measured.valuesByRoot[cell]?.score !== value);
                        if (changed) {
                            measured.runOutcome = "invalid";
                            measured.failureKind = "changed-exact-value";
                        }
                    } else if (freeze && build === builds[0]) {
                        entry.reference = {
                            commit: build.commit, sourceSha256: build.sourceSha256,
                            wasm: build.wasm, profile, runId,
                            valuesByRoot: Object.fromEntries(Object.entries(measured.valuesByRoot)
                                .map(([cell, value]) => [cell, value.score])),
                            positionValue: Math.min(...Object.values(measured.valuesByRoot)
                                .map((value) => value.score)),
                            zeroCapable: Object.values(measured.valuesByRoot)
                                .some((value) => value.score === 0),
                        };
                        await saveManifest();
                    }
                }
                if (canonical && measured.laneRestartCount > 0 && measured.runOutcome === "completed") {
                    measured.runOutcome = "invalid";
                    measured.failureKind = "lane-restart";
                }
                const ref = entry.reference;
                const zeroCapable = ref ? ref.zeroCapable :
                    measured.valuesByRoot ? Object.values(measured.valuesByRoot).some((v) => v.score === 0) : null;
                const zStatus = measured.Z ? "observed" :
                    zeroCapable === false ? "not-applicable" : "censored";
                const lanesWasm = build.wasm;
                const variant = measured.wasmSimd === null ? null :
                    `primary-${measured.wasmSimd ? "simd" : "scalar"}`;
                const record = {
                    recordType: "case-result",
                    ...start,
                    wasm: {
                        loadedVariant: variant,
                        loadedSha256: variant ? lanesWasm[variant] : null,
                        satelliteSha256: lanes > 1 ? lanesWasm[variant?.replace("primary", "lane") ?? "lane-simd"] : null,
                    },
                    workerGeneration: measured.workerGeneration ?? null,
                    analysisId: 1,
                    environment: environment(build, measured),
                    expected: {
                        legalRootCount: entry.legalRoots.length,
                        positionValue: ref?.positionValue ?? null,
                        zeroCapable,
                    },
                    Z: {
                        status: zStatus,
                        sequence: measured.Z?.sequence ?? null,
                        rootCell: measured.Z?.rootCell ?? null,
                        line: measured.Z?.line ?? null,
                        elapsedMs: measured.Z?.elapsedMs ?? null,
                        cpuPositions: measured.Z?.cpuPositions ?? null,
                        gpuPositions: measured.Z?.gpuPositions ?? null,
                        totalPositions: measured.Z?.totalPositions ?? null,
                        beamPositions: measured.Z?.beamPositions ?? null,
                        exactPositions: measured.Z?.exactPositions ?? null,
                        playoutPositions: measured.Z?.playoutPositions ?? null,
                    },
                    A: {
                        status: measured.A ? "observed" : "censored",
                        sequence: measured.A?.sequence ?? null,
                        elapsedMs: measured.A?.elapsedMs ?? null,
                        cpuPositions: measured.A?.cpuPositions ?? null,
                        gpuPositions: measured.A?.gpuPositions ?? null,
                        totalPositions: measured.A?.totalPositions ?? null,
                        beamPositions: measured.A?.beamPositions ?? null,
                        exactPositions: measured.A?.exactPositions ?? null,
                        playoutPositions: measured.A?.playoutPositions ?? null,
                    },
                    latest: measured.latest,
                    valuesByRoot: measured.valuesByRoot,
                    runOutcome: measured.runOutcome,
                    failureKind: measured.failureKind,
                    stopReason: measured.stopReason ?? null,
                    replayValid: measured.runOutcome === "completed",
                    laneRestartCount: measured.laneRestartCount,
                    mergeCount: measured.mergeCount,
                    staleSnapshots: measured.staleSnapshots,
                    wallMs: Math.round(performance.now() - wall),
                    pageErrors: pageErrors.slice(0, 10),
                };
                // a zero-capable case may not observe Z after A
                if (record.Z.status === "observed" && record.A.status === "observed" &&
                    (record.Z.elapsedMs > record.A.elapsedMs ||
                        record.Z.cpuPositions > record.A.cpuPositions ||
                        record.Z.totalPositions > record.A.totalPositions)) {
                    record.runOutcome = "invalid";
                    record.failureKind = "milestone-order";
                }
                appendRecord(record);
                results.push(record);
                const z = record.Z.status === "observed"
                    ? (canonical ? fmt(record.Z.cpuPositions) : `${Math.round(record.Z.elapsedMs)}ms`)
                    : record.Z.status;
                const a = record.A.status === "observed"
                    ? (canonical ? fmt(record.A.cpuPositions) : `${Math.round(record.A.elapsedMs)}ms`)
                    : `${record.A.status}@${timeoutMs}`;
                console.log(`${String(orderIndex).padStart(4)}  ${id.padEnd(20)} ${build.name.padEnd(10)} ` +
                    `${record.runOutcome.padEnd(9)} Z ${z.padStart(9)}  A ${a.padStart(9)}  ` +
                    `merges ${String(record.mergeCount).padStart(5)}  wall ${(record.wallMs / 1000).toFixed(1)}s` +
                    (record.failureKind ? `  ${record.failureKind}` : ""));
            }
        }
    }
} finally {
    closeSync(journal);
    await browser.close();
    for (const build of builds) build.server.close();
}

// --- summary -----------------------------------------------------------------

for (const build of builds) {
    const own = results.filter((record) => record.environment.build === build.name);
    const completed = own.filter((record) => record.runOutcome === "completed");
    const coordinate = (milestone) => (record) =>
        canonical ? record[milestone].cpuPositions : record[milestone].elapsedMs;
    const median = (values) => {
        const sorted = values.slice().sort((a, b) => a - b);
        return sorted.length === 0 ? null : sorted[Math.floor(sorted.length / 2)];
    };
    const zValues = completed.filter((record) => record.Z.status === "observed").map(coordinate("Z"));
    const aValues = completed.map(coordinate("A"));
    console.log(`\n${build.name}: ${completed.length}/${own.length} completed A` +
        `, ${zValues.length} observed Z; median Z ${fmt(median(zValues))}, median A ${fmt(median(aValues))}` +
        `, total A ${fmt(aValues.reduce((sum, value) => sum + value, 0))}` +
        ` (${canonical ? "cpuPositions" : "ms"})`);
    for (const record of own.filter((record) => record.runOutcome !== "completed")) {
        console.log(`  ${record.case}: ${record.runOutcome} ${record.failureKind ?? ""}`);
    }
}
console.log(`journal: ${outPath}`);
// keep-alive sockets of the build servers can hold the event loop open
process.exit(0);
