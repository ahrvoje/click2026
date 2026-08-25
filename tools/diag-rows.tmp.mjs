// Diagnostic: log per-row changes of merged snapshots for one build/case.
// usage: node diag-rows.mjs <buildRoot> <caseId> <seconds> [lanes]
import puppeteer from "puppeteer-core";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";

const [root, caseId, seconds, lanesArg] = process.argv.slice(2);
const lanes = Number(lanesArg ?? "1");
const port = 8600;
const MIME = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".json": "application/json" };
const server = createServer(async (req, res) => {
    try {
        const path = decodeURIComponent(new URL(req.url, `http://localhost:${port}`).pathname);
        if (path === "/bench.html") { res.writeHead(200, { "content-type": "text/html" }); res.end("<!doctype html><title>diag</title>"); return; }
        const body = await readFile(normalize(join(root, path)));
        res.writeHead(200, { "content-type": MIME[extname(path)] ?? "application/octet-stream", "cache-control": "no-store" });
        res.end(body);
    } catch { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(port, "127.0.0.1", r));
const manifest = JSON.parse(await readFile("c:/repos/click2026/docs/pareto/cases.json", "utf8"));
const entry = manifest.cases.find((c) => c.id === caseId);
const ui = await readFile(join(root, "src/scripts/engine-ui.js"), "utf8");
const version = ui.match(/ENGINE_ASSET_VERSION\s*=\s*"([^"]+)"/)[1];

const browser = await puppeteer.launch({ executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: "new", args: ["--no-sandbox", "--enable-unsafe-webgpu"] });
const page = await browser.newPage();
page.on("console", (m) => { if (m.type() === "error") console.log("console:", m.text()); });
page.on("pageerror", (e) => console.log("pageerror:", String(e)));
await page.exposeFunction("__log", (line) => console.log(line));
await page.goto(`http://127.0.0.1:${port}/bench.html`);
await page.evaluate(async (spec) => {
    const { EngineWorkerPool } = await import(`/src/scripts/engine/pool.js?build=${spec.version}`);
    const pool = new EngineWorkerPool(new URL(`/src/scripts/engine/worker.js?build=${spec.version}`, location.href),
        { laneCount: spec.lanes, cpuSearch: true, gpuAllowed: spec.lanes > 1, resourcePercent: 100, gpuResourcePercent: 100 });
    await new Promise((resolve) => { pool.onmessage = (e) => { if (e.data.type === "ready") resolve(); }; });
    pool.onmessage = (e) => { if (e.data.type === "error") window.__log("pool error: " + e.data.message); };
    let prev = new Map();
    let count = 0;
    let lastReport = 0;
    pool.onMergedResult = (m) => {
        count++;
        const changes = [];
        for (const mv of m.moves) {
            const key = `${mv.score}/${mv.lower}/${mv.exact ? 1 : 0}`;
            const p = prev.get(mv.cell);
            if (p !== key) changes.push(`${mv.cell}:${p ?? "-"}->${key}`);
            prev.set(mv.cell, key);
        }
        const s = m.stats;
        if (changes.length > 0 || m.elapsedMs - lastReport > 5000) {
            lastReport = m.elapsedMs;
            window.__log(`#${m.sequence} t=${(m.elapsedMs / 1000).toFixed(1)}s cpu=${(s.cpu.positions / 1e6).toFixed(1)}M exact=${((s.cpu.exactPositions ?? 0) / 1e6).toFixed(1)}M beam=${((s.cpu.beamPositions ?? 0) / 1e6).toFixed(1)}M play=${((s.cpu.playoutPositions ?? 0) / 1e6).toFixed(1)}M state=${s.state} allExact=${s.allMovesExact} ${changes.join(" ")}`);
        }
    };
    pool.postMessage({ type: "analyze", id: 1, board: Uint8Array.from(spec.board, Number), limits: { stopOnZero: false }, resourcePercent: 100 });
    await new Promise((resolve) => setTimeout(resolve, spec.seconds * 1000));
    window.__log(`merges ${count}`);
    pool.terminate();
}, { version, board: entry.board, lanes, seconds: Number(seconds) });
await browser.close();
server.close();
