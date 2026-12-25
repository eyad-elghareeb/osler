/**
 * Shared harness for the UI suite - `npm run test:ui`.
 *
 * The suite drives the real app in real Chrome against a stubbed Worker, the
 * same split `scripts/e2e/run.mjs` uses: the Worker's own behaviour has about
 * a thousand vitest tests in cloudflare/worker, and what those cannot see is
 * the browser half. This module owns the parts every spec would otherwise
 * re-implement - booting the server, launching Chrome, seeding a session,
 * answering the Worker, and collecting the console errors a screen throws.
 *
 * Nothing here touches a deployed instance. The stub answers every /v1 call
 * in-process, so the run needs no credentials and no production data.
 */
import { spawn } from "node:child_process";
import { createReadStream, existsSync as exists, readFileSync, statSync as stat, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { CONFIG_FOR_TESTS, installStub, makeWorld } from "./world.mjs";

export const CHROME = process.env.CHROME_PATH || "/usr/bin/google-chrome";
export const PORT = Number(process.env.E2E_PORT || 3100);
export const BASE = process.env.E2E_BASE_URL || `http://localhost:${PORT}`;

/**
 * Which server the suite drives.
 *
 * `dev` boots `next dev`, which compiles each route on first request - the
 * right trade while writing a flow, the wrong one on CI, where every flow pays
 * a compile and the first pays for the whole graph. `prod` builds once
 * (`next build`, a static export) and serves `out/` from a tiny static server,
 * so every route is already compiled when the run starts.
 */
export const SERVER_MODE = process.env.E2E_SERVER === "prod" ? "prod" : "dev";

/** Where `useOslerSession` keeps a cloud session; every signed-in spec seeds it. */
export const SESSION_KEY = "osler-cloud-session-v1";
export const ONBOARDING_KEY = "osler-onboarding-complete";

/** The config the app reads instead of the repo's cloud-off file. */
export const CONFIG = {
  cloud: {
    enabled: true,
    apiUrl: "same-origin",
    syncQbank: true,
    syncFlashcards: true,
    syncContent: true,
    turnstileSiteKey: "",
  },
  site: { name: "Osler" },
};

/** Chrome flags the box needs: it and `next dev` share 2GB. */
const CHROME_ARGS = ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--no-zygote"];

/** Console noise that is the machine or the dev overlay, never the app. */
const IGNORED_CONSOLE = /favicon|ResizeObserver|Download the React DevTools|net::ERR_CONNECTION_|Failed to load resource: net::ERR_/i;

export function chromeAvailable() {
  return existsSync(CHROME);
}

export async function serverAnswers(path = "/login/") {
  try {
    const res = await fetch(`${BASE}${path}`, { signal: AbortSignal.timeout(5_000) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Boot `next dev` unless a server is already answering.
 *
 * A server left behind by an earlier run makes a stale build look green, so an
 * occupied port is an error unless the caller asked for it with --no-server
 * (or E2E_BASE_URL). Same rule as the two harnesses beside this one.
 */
/** `next build` once, into the suite's own build directory. */
// The build directory for a prod-mode run. One value, because the server has to
// serve exactly what the build wrote: with `output: "export"` a custom distDir
// *is* the export destination, so a build into `.next-e2e` writes the export
// there and not into `out/`. Reading the environment in one place and serving
// from it in another is how prod mode came to serve an empty directory.
const BUILD_DIST_DIR = process.env.OSLER_DIST_DIR || ".next-e2e";

/**
 * The app reads its configuration AT BUILD TIME.
 *
 * `osler.config.json` used to be fetched at runtime, and the stub answered that
 * request; dbc073ef baked it into the bundle instead and stripped the file from
 * the export. So the stub was intercepting a request the app never made, the
 * export carried the repo's own config (cloud disabled), no session restored,
 * every route redirected to /login - and the route flows passed anyway because
 * nothing compared the URL they landed on with the route they asked for.
 *
 * The test world's config is therefore written into the file the build reads,
 * and the repo's own file is restored in a `finally` whatever happens. It is
 * not an env-var override in next.config.ts: an app change for a test
 * convenience is the wrong trade.
 */
const CONFIG_FILE = "public/osler.config.json";

async function withTestConfig(fn) {
  const original = readFileSync(CONFIG_FILE, "utf8");
  try {
    const repo = JSON.parse(original);
    const merged = {
      ...repo,
      cloud: { ...(repo.cloud || {}), ...CONFIG_FOR_TESTS.cloud, apiUrl: BASE },
    };
    writeFileSync(CONFIG_FILE, `${JSON.stringify(merged, null, 2)}\n`);
    // AWAITED: a `finally` around a returned promise restores the file before
    // the build has read it, which would put the repo's config back into the
    // very build this exists to configure.
    return await fn();
  } finally {
    // Restored before the promise settles, so a failed build cannot leave the
    // repo holding a test config.
    writeFileSync(CONFIG_FILE, original);
  }
}

function buildProduction() {
  return withTestConfig(() => new Promise((resolve, reject) => {
    const started = Date.now();
    // `npm run build`, not `next build`. The app's build pipeline generates
    // inputs that `next build` alone does not: `scripts/build-sw.js --prod`
    // writes `public/sw.js` (gitignored), and the export is only what
    // production serves when those exist. Calling `next build` directly built a
    // tree with no service worker, so every route failed registration with "A
    // bad HTTP response code (404) was received when fetching the script" and
    // 59 of 69 flows failed on an environment that does not exist in
    // production. A suite that runs a different build from production is
    // testing a different program.
    const child = spawn(npmCmd, ["run", "build"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        OSLER_DIST_DIR: BUILD_DIST_DIR,
        NEXT_PUBLIC_SITE_URL: BASE,
        NODE_OPTIONS: process.env.NODE_OPTIONS || "--max-old-space-size=2048",
      },
    });
    let log = "";
    child.stdout.on("data", (d) => { log += String(d); });
    child.stderr.on("data", (d) => { log += String(d); });
    child.on("exit", (code) => {
      if (code === 0) resolve(Date.now() - started);
      else reject(new Error(`the production build failed (${code}):\n${log.slice(-1200)}`));
    });
  }));
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".md": "text/markdown; charset=utf-8",
  ".pdf": "application/pdf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json",
};

// Every path the static server could not find, in the order it was asked for.
// A 404 here means the export lacks something the app fetches, and the URL is
// the only useful thing to say about it.
const missedPaths = [];
export function servedMisses() {
  return [...missedPaths];
}

/** The Content-Security-Policy blocks from the export's _headers, by path.
 *  The suite must run under the policy production serves: without it the
 *  EmbedPDF reader's WASM compiled here and was refused on every deployed
 *  instance (no 'wasm-unsafe-eval'), silently falling back to the old
 *  pdf.js reader — green suite, broken default. */
function cspByPath(root) {
  const map = new Map();
  try {
    let current = null;
    for (const line of readFileSync(join(root, "_headers"), "utf8").split("\n")) {
      if (!line.trim() || line.trim().startsWith("#")) continue;
      if (!/^\s/.test(line)) { current = line.trim(); continue; }
      const m = line.trim().match(/^Content-Security-Policy:\s*(.+)$/i);
      if (m && current && !map.has(current)) map.set(current, m[1]);
    }
  } catch { /* an export without _headers serves no policy, as before */ }
  return map;
}

/** Serve the static export the way a static host does: /path/ -> index.html. */
function startStaticServer(root) {
  const csp = cspByPath(root);
  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", BASE);
    const path = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
    let file = join(root, path);
    try {
      if (exists(file) && stat(file).isDirectory()) file = join(file, "index.html");
      // A missing file answers 404, not the 404 page with a 200. Serving the
      // page for a missing asset made every absent script report as "The script
      // has an unsupported MIME type ('text/html')" - a true symptom with no
      // address, because the URL never appeared in the message. The path is
      // logged for the same reason: a 404 in this suite means the export is
      // missing something the app asked for, and that is the thing to name.
      if (!exists(file)) {
        if (!missedPaths.includes(url.pathname)) missedPaths.push(url.pathname);
        console.error(`[e2e] 404 ${url.pathname} (no ${file} in the export)`);
        const page = join(root, "404.html");
        if (exists(page)) {
          res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
          createReadStream(page).pipe(res);
        } else {
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("not found");
        }
        return;
      }
      const policy = csp.get(url.pathname) || csp.get("/*");
      res.writeHead(200, {
        "content-type": MIME[extname(file)] || "application/octet-stream",
        ...(policy ? { "content-security-policy": policy } : {}),
      });
      createReadStream(file).pipe(res);
    } catch {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("error");
    }
  });
  return new Promise((resolve) => server.listen(PORT, () => resolve(server)));
}

export async function ensureServer({ reuse = false } = {}) {
  if (await serverAnswers()) {
    if (!reuse) {
      throw new Error(`something is already answering on ${BASE}. Stop it, or pass --no-server to use it deliberately.`);
    }
    return { base: BASE, stop: async () => {} };
  }
  if (reuse) {
    // A dev server that is mid-compile does not answer within the probe's 5s,
    // and spawning a second one on the same port only hides that. Wait for the
    // one the caller said is there.
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 5_000));
      if (await serverAnswers()) return { base: BASE, stop: async () => {} };
    }
    throw new Error(`--no-server was passed but nothing answers on ${BASE}`);
  }
  if (SERVER_MODE === "prod") {
    // `next build` rewrites tsconfig.json to include the generated types, which
    // leaves a dirty tree for whoever runs the suite. Snapshot it and put it
    // back when the server stops, so a run cannot leave the repo modified.
    const tsconfigBefore = exists("tsconfig.json") ? readFileSync("tsconfig.json", "utf8") : null;
    const restoreTsconfig = () => {
      if (tsconfigBefore === null) return;
      try {
        if (readFileSync("tsconfig.json", "utf8") !== tsconfigBefore) writeFileSync("tsconfig.json", tsconfigBefore);
      } catch {}
    };
    let buildMs;
    try {
      buildMs = await buildProduction();
    } catch (e) {
      restoreTsconfig();
      throw e;
    }
    // With `output: "export"`, a custom distDir *is* the export destination:
    // Next writes the export to `distDir`, not to `out/` (next/dist/build/
    // index.js: `hasCustomExportOutput(config) ? config.distDir : "out"`, and
    // next/dist/export/utils.js: "In this mode, a custom distDir names the
    // export destination"). Serving a hardcoded "out" therefore served an empty
    // directory, and the failure surfaced as "the static export did not
    // answer" - which sends the next person to look at the server instead of
    // at the path. Serve what the build actually wrote, and if it is not there,
    // say which path was empty rather than that nothing answered.
    const exportDir = BUILD_DIST_DIR;
    const exportIndex = join(exportDir, "index.html");
    if (!exists(exportIndex)) {
      restoreTsconfig();
      throw new Error(
        `the production build left nothing to serve: no ${exportIndex} (looked in ${resolve(exportDir)}, distDir=${BUILD_DIST_DIR}, built in ${buildMs}ms). ` +
          `A custom distDir is the export destination when output: "export", so the build writes where distDir points; an empty directory here means it wrote somewhere else or emitted nothing.`,
      );
    }
    const staticServer = await startStaticServer(exportDir);
    if (!(await serverAnswers())) {
      staticServer.close();
      restoreTsconfig();
      throw new Error(`the static export at ${resolve(exportDir)} did not answer on ${BASE} (built in ${buildMs}ms)`);
    }
    return {
      base: BASE,
      mode: "prod",
      buildMs,
      stop: async () => {
        await new Promise((r) => staticServer.close(r));
        restoreTsconfig();
      },
    };
  }
  const child = spawn(npxCmd, ["next", "dev", "-p", String(PORT)], {
    stdio: ["ignore", "pipe", "pipe"],
    detached: false,
    // The box this suite is developed on has 2GB, shared with Chrome. Left
    // alone, next's heap grows past 1.5GB as routes compile and the OOM killer
    // takes the server mid-run. A cap turns that into GC pressure the server
    // survives, and the suite reports a dead server as UNVERIFIED either way.
    env: { ...process.env, NODE_OPTIONS: process.env.NODE_OPTIONS || "--max-old-space-size=1280", OSLER_DIST_DIR: BUILD_DIST_DIR },
  });
  let log = "";
  child.stdout.on("data", (d) => { log += String(d); });
  child.stderr.on("data", (d) => { log += String(d); });
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (await serverAnswers()) {
      return {
        base: BASE,
        stop: async () => {
          child.kill("SIGTERM");
        },
      };
    }
    if (child.exitCode !== null) throw new Error(`next dev exited (${child.exitCode}):\n${log.slice(-800)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  child.kill("SIGTERM");
  throw new Error(`next dev did not answer on ${BASE} within 180s:\n${log.slice(-800)}`);
}

export async function launchBrowser() {
  if (!chromeAvailable()) throw new Error(`no Chrome at ${CHROME}. Set CHROME_PATH to a Chrome binary.`);
  return chromium.launch({ executablePath: CHROME, args: CHROME_ARGS });
}

/**
 * Warm a route so the browser does not pay the dev compile inside its own
 * navigation timeout. The trailing slash matters: a bare path answers 308 and
 * compiles nothing.
 */
export async function warmRoute(route, { timeout = 150_000 } = {}) {
  const target = url(route);
  const started = Date.now();
  // `next dev` streams the HTML shell before it finishes compiling the route,
  // so one fast response is not proof the route is warm. Warm means a request
  // that both finishes quickly and comes back with a body.
  while (Date.now() - started < timeout) {
    const t0 = Date.now();
    try {
      const res = await fetch(target, { signal: AbortSignal.timeout(120_000) });
      const body = await res.text();
      const took = Date.now() - t0;
      if (took < 3_000 && body.length > 200) return Date.now() - started;
    } catch {}
    await new Promise((r) => setTimeout(r, 1_000));
  }
  return Date.now() - started;
}

/**
 * A signed-in (or signed-out) browser session with the Worker stubbed.
 *
 * `world` carries the stub's mutable state, so a spec can assert that a save
 * reached the API and what it carried - the point of driving the real UI is
 * that a screen which looks saved and did not POST is the bug.
 */
/**
 * `npm` and `npx` are `.cmd` shims on Windows, and spawn does not resolve them
 * without a shell - so the harness could not run at all on a Windows checkout,
 * which is why the line-ending failures there were the first thing anybody saw.
 * Resolving the command per platform keeps `shell: false` on POSIX.
 */
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
const npxCmd = process.platform === "win32" ? "npx.cmd" : "npx";

export async function openSession(browser, {
  role = "admin",
  signedOut = false,
  viewport = { width: 1280, height: 900 },
  world = makeWorld(),
  overrides = {},
  seedSession = true,
  tours = "seen",
} = {}) {
  // Service workers bypass Playwright's route interception, so a PWA-served
  // fetch reaches the static server instead of the stub - which is exactly how
  // "[e2e] 404 /v1/sync (no .next-e2e/v1/sync in the export)" happened while
  // the stub looked complete. Blocking them keeps every /v1 call inside the
  // stub, where a missing route is visible.
  const context = await browser.newContext({ viewport, serviceWorkers: "block" });
  const session = signedOut ? null : world.sessionFor(role);
  if (session && seedSession) {
    await context.addInitScript(([key, value]) => {
      sessionStorage.setItem(key, JSON.stringify(value));
    }, [SESSION_KEY, session]);
  }
  // A seeded session means a returning user, so the client state a returning
  // user has is seeded too. `/login` renders `OnboardingWizard` instead of
  // `LoginScreen` unless `osler-onboarding-complete` is in localStorage
  // (app/login/page.tsx, onboarding-wizard.tsx:30), so without this every auth
  // flow stood on the wizard and waited 90s for a `#username` field that the
  // page had no intention of rendering. The suite was testing a first-time
  // visitor while asserting as a returning one.
  await context.addInitScript(([onboardingKey]) => {
    try {
      if (localStorage.getItem(onboardingKey) === null) localStorage.setItem(onboardingKey, "1");
    } catch {}
  }, [ONBOARDING_KEY]);
  // The first-visit walkthroughs are marked per tour, and a fresh profile is a
  // first visit: the quiz screen's guide paints a dimming layer over the page
  // ("QUIZ GUIDE 1 of 14") that intercepts the first click. That is why the
  // Tracker tab never opened, the flag control was never found and the
  // explanation panel's column read 36px - three "layout defects" that were one
  // overlay. A returning student has these set, so the flows seed them; a flow
  // that wants to test the guide can clear them itself.
  if (tours === "seen") {
    await context.addInitScript(([prefix, ids]) => {
      try {
        for (const tour of ids) {
          if (localStorage.getItem(`${prefix}${tour}`) === null) localStorage.setItem(`${prefix}${tour}`, "1");
        }
      } catch {}
    }, ["osler-walkthrough-v2-", ["dashboard", "qbank-hub", "qbank-session", "library", "osce", "flashcards"]]);
  }
  // The realtime socket is not what any of these flows test, and the stub has
  // no ws server behind it. Left alone, a mint that succeeds opens a socket
  // that cannot connect, the module lands in "backoff", and `evaluate()`
  // cancels the pending timer and reconnects immediately whenever state or
  // connectivity flips - one missing endpoint becomes a request storm. A
  // socket that never opens keeps the module settled at "connecting" with one
  // ticket mint per page load.
  await context.addInitScript(() => {
    class NeverOpens {
      constructor() {
        this.readyState = 0; // CONNECTING, forever
      }
      close() {
        this.readyState = 3;
      }
      send() {}
      addEventListener() {}
      removeEventListener() {}
    }
    // Scoped, not wholesale. Replacing the class outright also stubbed every
    // other socket address the app might open, so the harness could hide a real
    // socket behaviour it was never meant to touch - the same family of mistake
    // as a stub matching the wrong route: the fixture reaching further than the
    // thing it is testing. Only /v1/realtime gets the double.
    const Real = window.WebSocket;
    function ScopedWebSocket(url, protocols) {
      if (String(url).includes("/v1/realtime")) return new NeverOpens();
      return protocols === undefined ? new Real(url) : new Real(url, protocols);
    }
    ScopedWebSocket.prototype = Real.prototype;
    for (const key of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"]) ScopedWebSocket[key] = Real[key];
    // @ts-ignore - a test double, not the DOM type.
    window.WebSocket = ScopedWebSocket;
  });
  // Every write to the session key, with a stack. A sign-out that clears the
  // bearer and something that puts it back are the same symptom from outside;
  // this is the difference, and it costs one wrapped setItem per context.
  await context.addInitScript(([key]) => {
    window.__sessionWrites = [];
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      if (k === key) {
        const stack = String(new Error().stack || "").split("\n").slice(1, 6).join(" <- ");
        window.__sessionWrites.push({ at: Date.now(), len: String(v ?? "").length, stack });
      }
      return set.call(this, k, v);
    };
  }, [SESSION_KEY]);

  await installStub(context, { world, role, overrides });
  const errors = [];
  const badResponses = [];
  const page = await context.newPage();
  page.on("response", (r) => {
    if (r.status() >= 400) badResponses.push(`${r.status()} ${r.url().replace(BASE, "")}`);
  });
  page.on("pageerror", (e) => errors.push(String(e.message || e).slice(0, 300)));
  page.on("console", async (m) => {
    if (m.type() !== "error") return;
    let text = m.text();
    // A console.error("%o", err) prints as "%o" in text(); the object is in the
    // args. Serialise them so a failing route names its own error instead of
    // reporting a format string.
    if (/%[osd]/.test(text)) {
      const parts = await Promise.all(m.args().map((a) => a.evaluate((v) => {
        try {
          if (v instanceof Error) return `${v.name}: ${v.message}`;
          if (typeof v === "object" && v !== null) return JSON.stringify(v).slice(0, 200);
          return String(v);
        } catch {
          return "[unserialisable]";
        }
      }).catch(() => "[unreadable]")));
      text = parts.join(" ");
    }
    if (IGNORED_CONSOLE.test(text)) return;
    errors.push(text.slice(0, 300));
  });
  return {
    context,
    page,
    world,
    session,
    errors,
    /** Console/page errors, minus the noise the dev overlay and the box add. */
    hardErrors: () => errors.filter((e) => !IGNORED_CONSOLE.test(e)),
    /** Requests the app made that came back 4xx/5xx - what a console error rarely names. */
    badResponses: () => [...new Set(badResponses)],
    async close() {
      await context.close();
    },
  };
}

export function url(route) {
  // The trailing slash belongs to the PATH, before any query or hash:
  // appending it to the whole route turned "/qbank/?examLaunch=1" into
  // "?examLaunch=1/", a value the app never matches, so the floating spec
  // sat on the QBank hub waiting for a session that was never launched.
  const suffixAt = route.search(/[?#]/);
  const path = suffixAt === -1 ? route : route.slice(0, suffixAt);
  const suffix = suffixAt === -1 ? "" : route.slice(suffixAt);
  return `${BASE}${path}${path.endsWith("/") ? "" : "/"}${suffix}`;
}

/** Navigate and wait for the route to render something. */
export async function visit(page, route, { timeout = 120_000 } = {}) {
  const res = await page.goto(url(route), { waitUntil: "domcontentloaded", timeout });
  // Hydration and the first data fetch land after DOMContentLoaded; networkidle
  // is the closest signal that the screen has stopped assembling itself.
  await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});
  return res ? res.status() : 0;
}

/**
 * The primary button with this accessible name, tolerant of whitespace and of
 * the Arabic label the app ships beside every English one.
 */
export function button(page, name, { exact = false } = {}) {
  const pattern = exact ? new RegExp(`^\\s*${escapeRe(name)}\\s*$`, "i") : new RegExp(escapeRe(name), "i");
  return page.getByRole("button", { name: pattern }).first();
}

export function link(page, name) {
  return page.getByRole("link", { name: new RegExp(escapeRe(name), "i") }).first();
}

export function escapeRe(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Body text, whitespace-collapsed, for substring assertions. */
export async function bodyText(page) {
  return (await page.locator("body").innerText()).replace(/\s+/g, " ");
}

export async function waitForText(page, pattern, { timeout = 30_000 } = {}) {
  const re = pattern instanceof RegExp ? pattern : new RegExp(escapeRe(pattern), "i");
  const deadline = Date.now() + timeout;
  let last = "";
  while (Date.now() < deadline) {
    last = await bodyText(page).catch(() => "");
    if (re.test(last)) return last;
    await page.waitForTimeout(250);
  }
  throw new Error(`text never appeared: ${re}\n  screen: ${last.slice(0, 300)}`);
}

/** Screenshot into /tmp (workspace box) and return the path. */
export async function shot(page, name, { fullPage = false } = {}) {
  const path = `/tmp/e2e-ui-${name.replace(/[^a-z0-9_-]+/gi, "-")}.png`;
  await page.screenshot({ path, fullPage }).catch(() => {});
  return path;
}

/**
 * The same screen in both themes and at phone width, as files.
 *
 * A configuration screen that misstates what it costs is worse than no screen,
 * because it looks like it is telling the truth - and a description of such a
 * screen is not evidence. This captures the three states a person would judge
 * it in, sets the theme through the app's own storage key rather than by
 * faking a class, and returns the paths so the flow can report them.
 */
export async function captureStates(page, label, { before } = {}) {
  const out = {};
  const setTheme = async (choice) => {
    await page.evaluate(([key, value]) => {
      try {
        localStorage.setItem(key, value);
      } catch {}
    }, ["osler-theme", choice]);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(900);
    // A state a flow had to force does not survive the reload, so the caller
    // re-establishes it here - otherwise the capture shows a panel that has
    // forgotten the very thing the flow was asserting.
    if (before) await before(page);
  };
  await setTheme("light");
  out.light = await shot(page, `${label}-light`, { fullPage: true });
  await setTheme("dark");
  out.dark = await shot(page, `${label}-dark`, { fullPage: true });
  const previousViewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(900);
  out.phone = await shot(page, `${label}-phone`, { fullPage: true });
  if (previousViewport) await page.setViewportSize(previousViewport);
  return out;
}

/**
 * Assert no console/page errors landed. `allow` drops the ones a spec has a
 * reason to expect (a route the stub answers 404 on purpose, say).
 */
export function assertNoErrors(session, { allow = [] } = {}) {
  const hard = session.hardErrors().filter((e) => !allow.some((re) => re.test(e)));
  if (hard.length) throw new Error(`console errors: ${hard.slice(0, 3).join(" | ")}`);
}
