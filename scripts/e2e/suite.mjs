#!/usr/bin/env node
/**
 * The UI suite - `npm run test:ui`.
 *
 * `scripts/e2e/run.mjs` proves three named journeys. This runs every screen and
 * every control the app has, grouped into specs that each own one surface:
 *
 *   node scripts/e2e/suite.mjs                 # every spec, booting its own server
 *   node scripts/e2e/suite.mjs --list          # what exists
 *   node scripts/e2e/suite.mjs --only qbank    # one surface
 *   node scripts/e2e/suite.mjs --dump /qbank   # print a screen's controls
 *   E2E_BASE_URL=http://localhost:3100 node scripts/e2e/suite.mjs --no-server
 *
 * A flow is a named function that drives the real app in Chrome and throws
 * when the screen does not do what a student or an admin would see it do. A
 * flow that the machine could not run (the dev server went away under a 2GB
 * box) is reported UNVERIFIED, not failed: the same distinction
 * `scripts/e2e/routes.mjs` makes, and `--strict` turns it into a failure for
 * CI.
 *
 * Coverage is enforced, not claimed: `npm run test:ui:coverage` fails when a
 * route under src/app has no flow that covers it.
 */
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  BASE,
  SERVER_MODE,
  assertNoErrors,
  bodyText,
  button,
  chromeAvailable,
  ensureServer,
  launchBrowser,
  link,
  openSession,
  shot,
  url,
  visit,
  waitForText,
  warmRoute,
  servedMisses,
} from "./lib/harness.mjs";
import { apiMisses, callBursts, makeWorld } from "./lib/world.mjs";
import { dialogOrigins, resetDialogOrigins } from "./lib/dialogs.mjs";
// Loaded dynamically, not statically: a spec that throws at import time - a
// missing import, a typo in a fixture constant - would otherwise crash the
// runner before any flow ran, and the job would come back green with "0 of 0".
// A run that executes nothing must never look like a run that passed.
let specs = [];
let optInSpecs = [];
try {
  ({ specs, optInSpecs } = await import("./specs/index.mjs"));
} catch (e) {
  const detail = String(e && (e.stack || e.message) || e);
  console.error(`\nFAIL  the spec registry did not load, so NO FLOW RAN: ${detail.split("\n").slice(0, 6).join(" | ")}`);
  console.error("      A spec file that throws at import time fails the run; it does not report 0 of 0.");
  process.exit(1);
}

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : null;
};

const only = value("--only");
const onlyParts = only ? only.split(",").map((o) => o.trim()).filter(Boolean) : null;
const dump = value("--dump");
const routeFilter = value("--routes")?.split(",").map((r) => r.trim()).filter(Boolean);
const noServer = flag("--no-server") || Boolean(process.env.E2E_BASE_URL);
const strict = flag("--strict");
const reportPath = value("--report") || "/tmp/e2e-ui-report.json";
/**
 * Where a failing flow's screenshots and measurements go.
 *
 * The job log prints console arguments as "%o", so a failure's evidence exists
 * only if it is written to a file, and CI uploads the report's directory. A
 * layout defect cannot be argued about in prose: the artifact carries the
 * pixels and the computed widths at two viewports, which is the difference
 * between "the panel looks wrong" and "the column is 36px at 1280 and 36px at
 * 820".
 */
const shotDir = process.env.E2E_SHOT_DIR || "/tmp/e2e-ui-shots";
mkdirSync(shotDir, { recursive: true });
const slug = (label) => label.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase().slice(0, 80);
const logPath = value("--log");
/**
 * How many flows run at once.
 *
 * The isolation is what makes this safe: every flow gets its own browser
 * context and its own `world`, so cookies, storage, session and the stub's
 * recorded calls are per-flow by construction rather than by discipline.
 * What is shared is the server, which is read-only - a static export in prod
 * mode - so N flows only compete for CPU.
 *
 * Prod mode therefore defaults to 4. Dev mode stays at 1 on purpose: `next
 * dev` compiles a route on first request, one compiler serves every request,
 * and four browsers waiting on the same compile is slower than one, not
 * faster. `--concurrency N` or `E2E_CONCURRENCY` overrides either way.
 */
const concurrencyFlag = value("--concurrency") || process.env.E2E_CONCURRENCY;
const concurrency = concurrencyFlag
  ? Math.max(1, Math.min(16, Number(concurrencyFlag) || 1))
  : SERVER_MODE === "prod"
    ? 4
    : 1;
/**
 * Progress goes to a file as well as stdout: a detached run's stdout can be
 * lost, and a suite that cannot say which flow it is on is unusable on a box
 * where a flow takes a minute.
 */
const say = (line) => {
  console.log(line);
  if (logPath) appendFileSync(logPath, `${line}\n`);
};

/** A flow that needs the dev server alive; when it dies the rest are unverified. */
class ServerGone extends Error {}

function matches(name) {
  if (!onlyParts) return true;
  const haystack = name.toLowerCase();
  return onlyParts.some((part) => haystack.includes(part.toLowerCase()));
}

// An opt-in spec (the visual sweep) runs only when --only names it. Without
// this it would either run on every push - minutes of wall-clock on the suite's
// critical path - or sit in the registry as dead code.
const runnable = onlyParts ? [...specs, ...optInSpecs] : specs;

const selected = runnable
  .map((spec) => ({
    ...spec,
    flows: spec.flows.filter((f) => matches(`${spec.name} ${f.name}`) && (!routeFilter || spec.name !== "routes" || (f.covers || []).some((c) => routeFilter.includes(c)))),
  }))
  .filter((spec) => spec.flows.length);

if (flag("--list")) {
  for (const spec of selected) {
    console.log(`${spec.name}  (${spec.role || "admin"})`);
    for (const flow of spec.flows) console.log(`  ${flow.name}  covers ${(flow.covers || []).join(", ") || "(no routes: this spec photographs, it does not test)"}`);
  }
  process.exit(0);
}

if (!chromeAvailable()) {
  console.log("ui: no Chrome. Set CHROME_PATH to a Chrome binary.");
  process.exit(0);
}

const ctx = {
  assertNoErrors,
  bodyText,
  button,
  link,
  shot,
  url,
  visit,
  waitForText,
  warmRoute,
  /** Throw a flow's own failure with the screen's text attached. */
  async fail(page, message) {
    const text = await bodyText(page).catch(() => "");
    throw new Error(`${message}\n  screen: ${text.slice(0, 400)}`);
  },
};

let server = null;
let browser = null;

/** Every flow this run means to execute, in order. */
if (!specs.length) {
  say("\nFAIL  the spec registry loaded but contains no specs, so NO FLOW RAN");
  process.exit(1);
}
for (const spec of specs) {
  if (!Array.isArray(spec.flows) || spec.flows.length === 0) {
    say(`\nFAIL  spec "${spec.name}" has no flows - a spec that contributes nothing to the run is a silent gap`);
    process.exit(1);
  }
}

const planned = [];
for (const spec of selected) {
  for (const flow of spec.flows) planned.push({ spec, flow, label: `${spec.name} › ${flow.name}` });
}

/** Index-aligned with `planned`; a hole means the flow never finished. */
const results = [];
const running = new Set();
let gone = false;
let complete = false;
let stopReason = null;
const startedAt = new Date().toISOString();

const count = (status) => results.filter((r) => r && r.status === status).length;

/**
 * The report, as it stands right now.
 *
 * `running` and `notRun` are the fields that make a cancelled run readable: a
 * timeout used to destroy the only evidence of why the run was needed, because
 * the file was written once at the end and the end never came. Now the file
 * says which flows passed, which failed, which were in flight and which never
 * started.
 */
function snapshot() {
  const done = results.filter(Boolean);
  return {
    base: BASE,
    mode: SERVER_MODE,
    startedAt,
    updatedAt: new Date().toISOString(),
    complete,
    stopReason,
    concurrency,
    planned: planned.length,
    total: done.length,
    passed: count("ok"),
    failed: count("FAIL"),
    unverified: count("UNVERIFIED"),
    running: [...running],
    dialogOrigins: [...dialogOrigins],
    apiMisses: [...apiMisses],
    bursts: callBursts(),
    notRun: planned.filter((p, i) => !results[i] && !running.has(p.label)).map((p) => p.label),
    // Paths the static server answered 404. One missing asset fails every flow
    // that loads it with "unsupported MIME type", which names the symptom and
    // not the cause; this is the cause.
    missed: servedMisses(),
    results: done,
  };
}

/**
 * Write the report atomically. The temp file plus rename means a process
 * killed mid-write leaves the previous complete report rather than half a JSON
 * document, which is the same failure as no report at all.
 */
function flush() {
  const body = JSON.stringify(snapshot(), null, 2);
  mkdirSync(dirname(reportPath), { recursive: true });
  const tmp = `${reportPath}.tmp`;
  writeFileSync(tmp, body);
  renameSync(tmp, reportPath);
}

resetDialogOrigins();

// The plan reaches disk before anything can hang: a run cancelled during the
// build still says what it was going to do.
flush();
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    stopReason = `the run was stopped (${sig})`;
    flush();
    process.exit(130);
  });
}

async function serverAlive() {
  // A dev server mid-compile can take a minute to answer, and a 4s probe would
  // read that as dead and retire the rest of the run. Three long tries is the
  // difference between "the machine is busy" and "the server is gone".
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(`${BASE}/login/`, { signal: AbortSignal.timeout(20_000) });
      if (res.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 2_000));
  }
  return false;
}

const retire = (index, label, ms, detail) => {
  results[index] = { label, status: "UNVERIFIED", ms, detail };
};

/**
 * The failing screen at both viewports, with the computed widths of anything
 * that looks like a panel, a column, a rail, a sheet or a sidebar.
 *
 * A screenshot alone says "this looks wrong". The rects say which element and
 * by how much, which is what a fix needs and what a reader can check.
 */
async function captureFailure(page, label) {
  const base = slug(label);
  const shots = [];
  for (const [tag, size] of [["desktop", { width: 1280, height: 900 }], ["ipad", { width: 820, height: 1180 }]]) {
    await page.setViewportSize(size).catch(() => {});
    await page.waitForTimeout(400);
    const path = `${shotDir}/${base}-${tag}.png`;
    await page.screenshot({ path }).catch(() => {});
    const rects = await page
      .evaluate(() => {
        const wanted = /panel|sidebar|rail|column|split|sheet|tracker|dialog|sheet/i;
        return [...document.querySelectorAll("div,section,aside,[role],[data-testid]")]
          .filter((el) => wanted.test(`${el.className || ""} ${el.getAttribute?.("role") || ""} ${el.getAttribute?.("data-testid") || ""}`))
          .map((el) => {
            const r = el.getBoundingClientRect();
            return {
              tag: el.tagName.toLowerCase(),
              role: el.getAttribute?.("role") || null,
              id: el.id || null,
              cls: String(el.className || "").slice(0, 90),
              w: Math.round(r.width),
              h: Math.round(r.height),
              x: Math.round(r.x),
              y: Math.round(r.y),
            };
          })
          .filter((r) => r.w > 0 && r.h > 0)
          .slice(0, 14);
      })
      .catch(() => []);
    shots.push({ tag, path, rects });
  }
  const url = page.url();
  writeFileSync(`${shotDir}/${base}.json`, JSON.stringify({ label, url, shots }, null, 2));
  return shots.map((s) => s.path);
}

async function runFlow(index) {
  const { spec, flow, label } = planned[index];
  if (logPath) appendFileSync(logPath, `> ${label}\n`);
  if (gone) return retire(index, label, 0, "the server stopped answering before this flow started");
  if (!(await serverAlive())) {
    gone = true;
    say(`  UNVERIFIED  ${label}  dev server stopped answering`);
    return retire(index, label, 0, "the server stopped answering before this flow started");
  }
  // Each flow gets a fresh world so one flow's saves cannot make another green.
  const world = flow.world ? flow.world(makeWorld()) : makeWorld();
  let session = null;
  const started = Date.now();
  running.add(label);
  flush();
  try {
    session = await openSession(browser, {
      role: flow.role || spec.role || "admin",
      signedOut: Boolean(flow.signedOut),
      viewport: flow.viewport || spec.viewport,
      world,
      overrides: flow.overrides || {},
      // Default is a returning student, whose walkthroughs are done. A flow
      // that tests the guide itself says `tours: "unseen"`.
      tours: flow.tours || "seen",
    });
    if (flow.route) await warmRoute(flow.route, { timeout: 180_000 });
    const detail = await flow.run({ ...ctx, ...session, world, base: BASE });
    const ms = Date.now() - started;
    results[index] = { label, status: "ok", ms, detail: detail || "" };
    say(`  ok    ${label}  (${ms}ms)  ${detail || ""}`);
  } catch (e) {
    const ms = Date.now() - started;
    const message = String(e?.message || e);
    // A flow can say "there was nothing to measure" itself. That is not a pass
    // and not a failure of the app: a flow that can only fail when the app is
    // idle is a false red, and one that quietly passes is worse.
    if (e && e.unverified) {
      results[index] = { label, status: "UNVERIFIED", ms, detail: message.split("\n")[0], message };
      say(`  UNVERIFIED  ${label}  (${ms}ms)  ${message.split("\n")[0]}`);
      return;
    }
    const machine = /ERR_CONNECTION_REFUSED|ERR_EMPTY_RESPONSE|Target page, context or browser has been closed|Timeout .*exceeded/i.test(message) && !(await serverAlive());
    if (machine) {
      gone = true;
      retire(index, label, ms, "the server stopped answering");
      say(`  UNVERIFIED  ${label}  (${ms}ms)  dev server stopped answering`);
    } else {
      results[index] = { label, status: "FAIL", ms, detail: message.split("\n")[0], message };
      say(`  FAIL  ${label}  (${ms}ms)  ${message.split("\n")[0]}`);
      if (session) {
        const png = await shot(session.page, label);
        const evidence = await captureFailure(session.page, label).catch(() => []);
        say(`        screen shot: ${png}`);
        if (evidence.length) say(`        layout evidence: ${evidence.join(", ")}`);
        const text = await bodyText(session.page).catch(() => "");
        say(`        screen: ${text.slice(0, 300)}`);
      }
    }
  } finally {
    await session?.close().catch(() => {});
    running.delete(label);
    flush();
  }
}

try {
  server = await ensureServer({ reuse: noServer });
  if (!noServer) say(`server mode: ${SERVER_MODE}${server.buildMs ? ` (built in ${Math.round(server.buildMs / 1000)}s)` : ""}`);
  if (dump) {
    browser = await launchBrowser();
    const world = makeWorld();
    const session = await openSession(browser, { role: "admin", world });
    try {
      await warmRoute(dump, { timeout: 180_000 });
      const status = await visit(session.page, dump, { timeout: 180_000 });
      await session.page.waitForTimeout(1_500);
      const inventory = await session.page.evaluate(() => {
        const text = (el) => (el.innerText || el.getAttribute("aria-label") || el.getAttribute("title") || "").replace(/\s+/g, " ").trim().slice(0, 80);
        const vis = (el) => {
          const b = el.getBoundingClientRect();
          const s = getComputedStyle(el);
          return b.width > 0 && b.height > 0 && s.visibility !== "hidden" && s.display !== "none";
        };
        return {
          headings: [...document.querySelectorAll("h1,h2,h3,[role=heading]")].filter(vis).map(text),
          buttons: [...document.querySelectorAll("button,[role=button]")].filter(vis).map((b) => ({ name: text(b), disabled: b.disabled })),
          links: [...document.querySelectorAll("a[href]")].filter(vis).map((a) => ({ name: text(a), href: a.getAttribute("href") })),
          inputs: [...document.querySelectorAll("input,textarea,select,[contenteditable=true]")].filter(vis).map((i) => ({
            tag: i.tagName.toLowerCase(),
            type: i.type || undefined,
            id: i.id || undefined,
            placeholder: i.getAttribute("placeholder") || undefined,
            aria: i.getAttribute("aria-label") || undefined,
          })),
          text: document.body.innerText.replace(/\s+/g, " ").slice(0, 1_200),
        };
      });
      console.log(JSON.stringify({ route: dump, status, ...inventory }, null, 1));
    } finally {
      await session.close();
    }
    await browser.close();
    complete = true;
    stopReason = "--dump: an inventory run, no flows executed";
    flush();
    process.exit(0);
  }

  browser = await launchBrowser();
  // A long run on a small box accumulates compiled routes in the server's
  // heap until it dies. Restarting it every N flows bounds that; the compile
  // cache on disk makes the restart cheap. 0 means never, and a concurrent run
  // never restarts the server under the flows that are still using it.
  const restartEvery = concurrency > 1 ? 0 : Number(process.env.E2E_RESTART_EVERY || 0);
  let sinceStart = 0;

  // The pool. `next` is the only shared counter, and the increment is
  // synchronous, so no two workers take the same flow.
  let next = 0;
  const worker = async () => {
    while (next < planned.length) {
      const index = next++;
      await runFlow(index);
      sinceStart += 1;
      if (!noServer && restartEvery && sinceStart >= restartEvery) {
        await server?.stop?.();
        await new Promise((r) => setTimeout(r, 1_500));
        server = await ensureServer();
        sinceStart = 0;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, planned.length) }, worker));
} finally {
  await browser?.close().catch(() => {});
  await server?.stop?.();
}

complete = true;
flush();
const total = results.filter(Boolean).length;
say(`\n${total}/${planned.length} flows: ${count("ok")} passed, ${count("FAIL")} failed, ${count("UNVERIFIED")} unverified${concurrency > 1 ? ` (${concurrency} at a time)` : ""}. Report: ${reportPath}`);
// The dialog origins are a report, not an assertion: a flow that asserts its
// own dialog is already checked. This line prints what was actually read - the
// count and the origins - rather than a zero it cannot substantiate. A run that
// opened no dialog says so, which is different from "no dialog resolved to the
// centre" and used to read the same.
if (!dialogOrigins.length) {
  say("dialogs: none observed in this run, so no origin was read");
} else {
  const tally = {};
  for (const d of dialogOrigins) {
    const key = d.origin === null || d.origin === undefined ? "no attribute" : String(d.origin);
    tally[key] = (tally[key] || 0) + 1;
  }
  const parts = Object.entries(tally).map(([k, v]) => `${k}=${v}`);
  const bad = dialogOrigins.filter((d) => d.origin === "centre" || d.origin === "absent" || d.origin === "unreadable" || d.origin === null);
  say(`dialogs: ${dialogOrigins.length} observed (${parts.join(", ")})${bad.length ? ` - needs attention: ${bad.map((d) => `${d.label} [${d.origin === null ? "no attribute" : d.origin}]`).join(", ")}` : ""}`);
}
// A /v1 request the stub had no route for is a hole in the harness, not a bug
// in the app, and it must not be shippable green: the screen rendered, the list
// was empty, and nothing said the API was never there.
const missedApi = [...new Set(apiMisses)];
if (missedApi.length) {
  say(`\nFAIL  ${missedApi.length} /v1 route(s) had no stub: ${missedApi.slice(0, 12).join(", ")}${missedApi.length > 12 ? ", ..." : ""}`);
  say("      Add them to scripts/e2e/lib/world.mjs from the type the client declares.");
  process.exit(1);
}
// THE FLOOR. A run that executes nothing, or fewer flows than it planned, is
// not a pass - it is a run that stopped, and a green "0 of 0" is
// indistinguishable from a suite that passed everything. A spec that throws at
// import time used to produce exactly that.
const executed = results.filter(Boolean).length;
const unfinished = planned.filter((p, i) => !results[i]).map((p) => p.label);
if (executed === 0) {
  say(`\nFAIL  NO FLOW RAN: 0 of ${planned.length} planned flow(s) executed.`);
  if (unfinished.length) say(`      Never ran: ${unfinished.slice(0, 5).join(", ")}${unfinished.length > 5 ? ", ..." : ""}`);
  process.exit(1);
}
if (unfinished.length) {
  say(`\nFAIL  ${unfinished.length} of ${planned.length} planned flow(s) never ran: ${unfinished.slice(0, 8).join(", ")}${unfinished.length > 8 ? ", ..." : ""}`);
  say(`      Executed ${executed}. A partial run is not a pass.`);
  process.exit(1);
}
if (count("FAIL") || (strict && count("UNVERIFIED"))) process.exit(1);
