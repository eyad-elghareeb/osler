#!/usr/bin/env node
// Lighthouse against a served static export.
//
// Why this exists: Lighthouse needs a served artifact, not a dev server and not
// a public URL. `npm run build` produces `out/`, `scripts/perf/serve-out.mjs`
// serves it, and this script measures a small set of routes against it. The CI
// job in .github/workflows/lighthouse.yml runs exactly these three steps on
// every push, so the numbers are a trend rather than a one-off snapshot.
//
// Reporting only. Nothing here fails a build on a score: a performance budget
// that turns a branch red is a budget people switch off. The only non-zero exit
// is the harness itself being unable to measure (no server, no Chrome, zero
// successful runs), which is a broken job and should be visible as one.
//
//   node scripts/perf/serve-out.mjs --root out --port 3000 &
//   node scripts/perf/lighthouse.mjs --base http://127.0.0.1:3000 --runs 3
//
// Reads:  LCP, CLS, TBT, INP (when the Lighthouse version reports it), total
//         bytes, and the largest requests per route.
// Writes: perf-out/lighthouse/<route>.json (per-run + median) and summary.json,
//         plus a markdown table on stdout and in $GITHUB_STEP_SUMMARY.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const args = process.argv.slice(2);
function flag(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const BASE = flag("base", "http://127.0.0.1:3000").replace(/\/$/, "");
const RUNS = Math.max(1, Number(flag("runs", "3")));
const OUT = path.resolve(REPO, flag("out", "perf-out"));
const PRESET = flag("preset", "mobile");
const LH_BIN = process.env.LIGHTHOUSE_BIN || "lighthouse";

// The routes that carry the most weight for a student, plus one admin screen.
// Every route is measured cold (fresh context, no storage), which is what a
// student on a fresh tab gets.
const DEFAULT_ROUTES = ["/", "/qbank/", "/learn/", "/admin/"];
const ROUTES = flag("routes", "")
  ? flag("routes", "").split(",").map((r) => r.trim()).filter(Boolean)
  : DEFAULT_ROUTES;

const CHROME_FLAGS = [
  "--headless=new",
  "--no-sandbox",
  "--disable-dev-shm-usage",
  "--disable-gpu",
  "--disable-extensions",
  "--force-device-scale-factor=1",
  "--window-size=412,823",
].join(" ");

const slug = (route) => (route === "/" ? "home" : route.replace(/^\/|\/$/g, "").replace(/\//g, "-"));
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};
const kb = (bytes) => Math.round(bytes / 1024);

function runOnce(url, outputPath) {
  const res = spawnSync(
    LH_BIN,
    [
      url,
      "--quiet",
      "--output=json",
      `--output-path=${outputPath}`,
      "--only-categories=performance",
      // Lighthouse 13 renamed the mobile preset away: mobile is the default
      // form factor, and `--preset` only accepts perf/experimental/desktop.
      ...(PRESET === "desktop" ? ["--preset=desktop"] : ["--form-factor=mobile"]),
      `--chrome-flags=${CHROME_FLAGS}`,
      "--max-wait-for-load=45000",
      "--throttling-method=simulate",
    ],
    { encoding: "utf8", timeout: 180_000 },
  );
  if (res.status !== 0 || !fs.existsSync(outputPath)) {
    return { error: (res.stderr || res.stdout || `exit ${res.status}`).trim().split("\n").slice(-3).join(" ") };
  }
  return { lhr: JSON.parse(fs.readFileSync(outputPath, "utf8")) };
}

function extract(lhr) {
  const audit = (id) => lhr.audits?.[id];
  const num = (id) => {
    const value = audit(id)?.numericValue;
    return typeof value === "number" ? Math.round(value) : null;
  };
  // Lighthouse has carried INP under different ids across versions, and not at
  // all before 11. Report it when it is there and say so when it is not.
  const inp = num("interaction-to-next-paint") ?? num("experimental-interaction-to-next-paint");

  const requests = (audit("network-requests")?.details?.items ?? [])
    .map((item) => ({
      url: String(item.url || ""),
      type: item.resourceType || "",
      transferKb: kb(item.transferSize || 0),
      resourceKb: kb(item.resourceSize || 0),
    }))
    .sort((a, b) => b.transferKb - a.transferKb)
    .slice(0, 5);

  const lcpElement = audit("largest-contentful-paint-element")?.details?.items?.[0]?.items?.[0]?.node?.snippet ?? null;

  return {
    performance: Math.round((lhr.categories?.performance?.score ?? 0) * 100),
    lcpMs: num("largest-contentful-paint"),
    cls: audit("cumulative-layout-shift")?.numericValue != null ? Number(audit("cumulative-layout-shift").numericValue.toFixed(3)) : null,
    tbtMs: num("total-blocking-time"),
    inpMs: inp,
    totalBytes: num("total-byte-weight"),
    scriptMs: num("bootup-time"),
    lcpElement,
    largestRequests: requests,
  };
}

fs.mkdirSync(path.join(OUT, "lighthouse"), { recursive: true });
const tmp = path.join(OUT, "raw");
fs.mkdirSync(tmp, { recursive: true });

const summary = [];
let measured = 0;
let attempted = 0;

for (const route of ROUTES) {
  const url = `${BASE}${route}`;
  const runs = [];
  for (let i = 1; i <= RUNS; i += 1) {
    attempted += 1;
    const result = runOnce(url, path.join(tmp, `${slug(route)}-${i}.json`));
    if (result.error) {
      console.error(`  ${route} run ${i}: ${result.error}`);
      continue;
    }
    runs.push(extract(result.lhr));
    measured += 1;
  }

  if (runs.length === 0) {
    summary.push({ route, runs: 0, error: "no successful run" });
    continue;
  }

  const pick = (key) => {
    const values = runs.map((r) => r[key]).filter((v) => typeof v === "number");
    return values.length ? median(values) : null;
  };
  const med = {
    route,
    runs: runs.length,
    performance: pick("performance"),
    lcpMs: pick("lcpMs"),
    lcpMinMs: Math.min(...runs.map((r) => r.lcpMs ?? Infinity)),
    lcpMaxMs: Math.max(...runs.map((r) => r.lcpMs ?? -Infinity)),
    cls: pick("cls"),
    tbtMs: pick("tbtMs"),
    inpMs: pick("inpMs"),
    totalKb: pick("totalBytes") != null ? kb(pick("totalBytes")) : null,
    scriptMs: pick("scriptMs"),
    lcpElement: runs[0].lcpElement,
    largestRequests: runs[0].largestRequests,
  };
  summary.push(med);
  fs.writeFileSync(path.join(OUT, "lighthouse", `${slug(route)}.json`), JSON.stringify({ median: med, runs }, null, 2));
}

const stamp = new Date().toISOString();
fs.writeFileSync(path.join(OUT, "lighthouse", "summary.json"), JSON.stringify({ base: BASE, preset: PRESET, runs: RUNS, measured, attempted, at: stamp, routes: summary }, null, 2));

// ---- report -------------------------------------------------------------
const cell = (v, suffix = "") => (v == null ? "—" : `${v}${suffix}`);
const lines = [];
lines.push(`# Lighthouse — ${PRESET} preset, ${RUNS} run${RUNS === 1 ? "" : "s"} per route, median`);
lines.push("");
lines.push(`Measured ${measured}/${attempted} runs against \`${BASE}\` at ${stamp}. Reporting only: no score threshold fails this job.`);
lines.push("");
lines.push("| route | perf | LCP (ms) | LCP range | CLS | TBT (ms) | INP (ms) | total (KB) |");
lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
for (const row of summary) {
  if (row.error) {
    lines.push(`| \`${row.route}\` | — | — | — | — | — | — | — |`);
    continue;
  }
  lines.push(
    `| \`${row.route}\` | ${cell(row.performance)} | ${cell(row.lcpMs)} | ${cell(row.lcpMinMs)}–${cell(row.lcpMaxMs)} | ${cell(row.cls)} | ${cell(row.tbtMs)} | ${cell(row.inpMs)} | ${cell(row.totalKb)} |`,
  );
}
lines.push("");
lines.push("## Largest requests (first run of each route)");
for (const row of summary) {
  if (row.error) continue;
  lines.push("");
  lines.push(`\`${row.route}\` — LCP element: \`${String(row.lcpElement || "n/a").slice(0, 120)}\``);
  for (const request of row.largestRequests) {
    const short = request.url.replace(BASE, "").slice(0, 96);
    lines.push(`- ${request.transferKb} KB ${request.type} \`${short}\``);
  }
}
lines.push("");

const report = lines.join("\n");
console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
}

if (measured === 0) {
  console.error("lighthouse: no run produced a report — is the server up and Chrome installed?");
  process.exit(1);
}
