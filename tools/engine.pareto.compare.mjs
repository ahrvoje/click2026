/**
 * Click2026 — proof-pareto-v2 paired comparison (development tool).
 *
 * Reads case-result journals written by engine.pareto.bench.mjs, pairs the
 * candidate with the baseline per case (median over valid repetitions), and
 * applies the release gate of docs/BENCHMARKS.md separately to Z and A, per
 * category: paired ratios with a one-unit offset, completion counts, median,
 * geometric mean, p90, p95, maximum, total work and the five worst ratios.
 *
 * Usage:
 *   node tools/engine.pareto.compare.mjs --baseline=<build> --candidate=<build>
 *       [--ceiling-case=1.10] [--ceiling-gm=1.05] [--json] file.jsonl [more.jsonl]
 *
 * Records are grouped by profile; only records with identical manifest hash,
 * counter schema and instrumentation version are paired.
 *
 * Copyright 2014-2026, Hrvoje Abraham ahrvoje@gmail.com
 * Released under the MIT license.
 */

import { readFile } from "node:fs/promises";
import { classifyJournal } from "./engine.pareto.latch.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) =>
    args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const baselineName = option("baseline", "baseline");
const candidateName = option("candidate", "candidate");
const ceilingCase = Number(option("ceiling-case", "1.10"));
const ceilingGm = Number(option("ceiling-gm", "1.05"));
const asJson = args.includes("--json");
const files = args.filter((arg) => !arg.startsWith("--"));
if (files.length === 0) {
    console.error("usage: --baseline=<build> --candidate=<build> file.jsonl [...]");
    process.exit(2);
}

const journal = [];
for (const file of files) {
    for (const line of (await readFile(file, "utf8")).split("\n")) {
        if (line.trim()) journal.push(JSON.parse(line));
    }
}
// An interrupted case counts as censored for its build; it is never dropped.
const classified = classifyJournal(journal);
const records = [...classified.results, ...classified.interrupted];
for (const record of classified.interrupted) {
    console.error(`interrupted: ${record.runId}#${record.orderIndex} ${record.case} (${record.environment?.build})`);
}

const median = (values) => {
    const sorted = values.slice().sort((a, b) => a - b);
    if (sorted.length === 0) return null;
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const quantile = (sorted, q) => sorted.length === 0 ? null :
    sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
const geomean = (values) => values.length === 0 ? null :
    Math.exp(values.reduce((sum, value) => sum + Math.log(value), 0) / values.length);
const fmtNumber = (n) => n === null || n === undefined ? "n/a" :
    n >= 1e9 ? (n / 1e9).toFixed(3) + "B" : n >= 1e6 ? (n / 1e6).toFixed(2) + "M" :
    n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(Math.round(n * 100) / 100);
const fmtRatio = (r) => r === null ? "n/a" : r.toFixed(4);

// case -> milestone -> {value, censored, invalid} per build, median over repetitions
function summarizeBuild(build, profile) {
    const coordinate = profile === "canonical-work" ? "cpuPositions" : "elapsedMs";
    const byCase = new Map();
    for (const record of records.filter((r) => r.environment.build === build &&
        r.environment.profile === profile)) {
        const entry = byCase.get(record.case) ?? {
            category: record.category, Z: [], A: [], zeroCapable: record.expected?.zeroCapable ?? null,
            invalid: 0, censored: 0, observations: 0,
        };
        entry.observations++;
        if (entry.zeroCapable === null && record.expected?.zeroCapable !== undefined) {
            entry.zeroCapable = record.expected.zeroCapable;
        }
        if (record.runOutcome === "invalid" || record.runOutcome === "error") {
            entry.invalid++;
        } else if (record.A?.status !== "observed") {
            entry.censored++;
        } else {
            entry.A.push(record.A[coordinate]);
            if (record.Z.status === "observed") entry.Z.push(record.Z[coordinate]);
            else if (record.expected?.zeroCapable === true) entry.censored++;
        }
        byCase.set(record.case, entry);
    }
    return byCase;
}

const profiles = [...new Set(records.map((r) => r.environment.profile))];
const identity = new Set(records.map((r) => `${r.counterSchema}|${r.instrumentationVersion}`));
if (identity.size > 1) {
    console.error("records mix counter schemas or instrumentation versions:");
    for (const id of identity) console.error("  " + id);
    process.exit(1);
}
// Every record of one case must describe the same board and reference value;
// the manifest hash may differ only because cases were appended later.
const boards = new Map();
const references = new Map();
for (const r of records) {
    const seen = boards.get(r.case);
    if (seen !== undefined && seen !== r.boardSha256) {
        console.error(`case ${r.case} has records for different boards`);
        process.exit(1);
    }
    boards.set(r.case, r.boardSha256);
    const reference = r.expected?.positionValue;
    if (reference === undefined || reference === null) continue; // interrupted starts carry none
    const known = references.get(r.case);
    if (known !== undefined && known !== reference) {
        console.error(`case ${r.case} has records for different reference values`);
        process.exit(1);
    }
    references.set(r.case, reference);
}
if (new Set(records.map((r) => r.manifest?.sha256)).size > 1) {
    console.error("note: records come from different manifest versions (cases were appended)");
}

const report = {};
for (const profile of profiles) {
    const base = summarizeBuild(baselineName, profile);
    const cand = summarizeBuild(candidateName, profile);
    const categories = [...new Set([...base.values()].map((entry) => entry.category))];
    report[profile] = {};
    for (const category of categories) {
        const cases = [...base.keys()].filter((id) => base.get(id).category === category && cand.has(id));
        const result = { cases: cases.length };
        for (const milestone of ["Z", "A"]) {
            const pairs = [];
            let baseCensored = 0, candCensored = 0, baseInvalid = 0, candInvalid = 0;
            let baseTotal = 0, candTotal = 0;
            for (const id of cases) {
                const b = base.get(id);
                const c = cand.get(id);
                baseInvalid += b.invalid;
                candInvalid += c.invalid;
                if (milestone === "Z" && b.zeroCapable === false) continue;
                const bv = median(b[milestone]);
                const cv = median(c[milestone]);
                if (bv === null) baseCensored++;
                if (cv === null) candCensored++;
                if (bv === null || cv === null) continue;
                baseTotal += bv;
                candTotal += cv;
                pairs.push({ id, baseline: bv, candidate: cv, ratio: (cv + 1) / (bv + 1) });
            }
            const ratios = pairs.map((pair) => pair.ratio).sort((a, b) => a - b);
            const worst = pairs.slice().sort((a, b) => b.ratio - a.ratio).slice(0, 5);
            const gm = geomean(ratios);
            const med = median(ratios);
            const summary = {
                paired: pairs.length,
                baselineCensored: baseCensored,
                candidateCensored: candCensored,
                baselineInvalid: baseInvalid,
                candidateInvalid: candInvalid,
                medianRatio: med,
                geomeanRatio: gm,
                p90: quantile(ratios, 0.9),
                p95: quantile(ratios, 0.95),
                max: ratios.at(-1) ?? null,
                min: ratios[0] ?? null,
                baselineTotal: baseTotal,
                candidateTotal: candTotal,
                worst,
                improved: pairs.filter((pair) => pair.ratio < 1).length,
                regressed: pairs.filter((pair) => pair.ratio > 1).length,
                // gate: every case within the per-case ceiling, GM within its ceiling,
                // no new censored or invalid results
                casesOverCeiling: pairs.filter((pair) => pair.ratio > ceilingCase).map((pair) => pair.id),
                gate: null,
                material: gm !== null && gm < 1 / ceilingGm,
            };
            summary.gate = pairs.length === 0 ? "n/a" :
                candInvalid > 0 ? "REJECT (invalid candidate result)" :
                candCensored > baseCensored ? "REJECT (new censored milestone)" :
                summary.casesOverCeiling.length > 0 ? `REJECT (${summary.casesOverCeiling.length} case(s) above ${ceilingCase})` :
                gm > ceilingGm ? `REJECT (GM ${fmtRatio(gm)} above ${ceilingGm})` :
                summary.material ? "PASS (material improvement)" : "PASS (non-regression)";
            result[milestone] = summary;
        }
        report[profile][category] = result;
    }
}

if (asJson) {
    console.log(JSON.stringify(report, null, 2));
} else {
    for (const [profile, categories] of Object.entries(report)) {
        console.log(`\n== ${profile}: ${candidateName} / ${baselineName} ==`);
        for (const [category, result] of Object.entries(categories)) {
            console.log(`-- ${category} (${result.cases} cases)`);
            for (const milestone of ["Z", "A"]) {
                const s = result[milestone];
                console.log(`   ${milestone}: paired ${s.paired}, censored base/cand ${s.baselineCensored}/${s.candidateCensored}` +
                    `, invalid base/cand ${s.baselineInvalid}/${s.candidateInvalid}` +
                    `, improved ${s.improved}, regressed ${s.regressed}`);
                console.log(`      median ${fmtRatio(s.medianRatio)}  GM ${fmtRatio(s.geomeanRatio)}  p90 ${fmtRatio(s.p90)}` +
                    `  p95 ${fmtRatio(s.p95)}  min ${fmtRatio(s.min)}  max ${fmtRatio(s.max)}` +
                    `  total ${fmtNumber(s.baselineTotal)} -> ${fmtNumber(s.candidateTotal)}` +
                    ` (${s.baselineTotal > 0 ? fmtRatio(s.candidateTotal / s.baselineTotal) : "n/a"})`);
                if (s.worst.length > 0) {
                    console.log(`      worst: ${s.worst.map((pair) =>
                        `${pair.id} ${fmtRatio(pair.ratio)} (${fmtNumber(pair.baseline)}->${fmtNumber(pair.candidate)})`).join("; ")}`);
                }
                console.log(`      gate: ${s.gate}`);
            }
        }
    }
}
