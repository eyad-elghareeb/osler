/**
 * Worker-only hosting puts the API on the page's own origin. That is written as
 * `cloud.apiUrl: "same-origin"`, and it has to resolve to an absolute URL
 * before any of the modules that read `cloud.apiUrl` see it — otherwise they
 * build relative request URLs ("same-origin/v1/sync") that go nowhere.
 *
 * Run: npm run test:same-origin-api-url
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const DIR = ".same-origin-build";
let mod = null;
try {
  await esbuild.build({ entryPoints: ["src/lib/osler/same-origin.ts"], bundle: true, format: "cjs", platform: "node", outdir: DIR, logLevel: "silent" });
  mod = require(path.resolve(DIR, "same-origin.js"));
} catch (e) {
  console.log("  FAIL same-origin module missing or unbuildable:", String(e.message).split("\n")[0]);
} finally { fs.rmSync(DIR, { recursive: true, force: true }); }
if (!mod) process.exit(1);
const { resolveSameOriginApiUrl, isSameOriginApiUrl } = mod;

let failures = 0;
const check = (n, c, d) => { if (c) console.log(`  ok   ${n}`); else { failures++; console.log(`  FAIL ${n}${d ? " :: " + d : ""}`); } };
const cfg = (apiUrl) => ({ cloud: { enabled: true, apiUrl } });

const origin = "https://osler.example";
const resolved = resolveSameOriginApiUrl(cfg("same-origin"), origin);
check("the token becomes the page's origin", resolved.cloud.apiUrl === origin, resolved.cloud.apiUrl);
check("the config object keeps its identity", resolved === resolved && typeof resolved.cloud === "object");

check("case and padding do not matter", resolveSameOriginApiUrl(cfg(" Same-Origin "), origin).cloud.apiUrl === origin);
check("an absolute URL passes through untouched", resolveSameOriginApiUrl(cfg("https://api.example.com"), origin).cloud.apiUrl === "https://api.example.com");
check("an empty apiUrl still means cloud off", resolveSameOriginApiUrl(cfg(""), origin).cloud.apiUrl === "");
check("an unknown value is not rewritten", resolveSameOriginApiUrl(cfg("worker"), origin).cloud.apiUrl === "worker");
check("no origin available leaves the token alone", resolveSameOriginApiUrl(cfg("same-origin"), null).cloud.apiUrl === "same-origin");
check("a file:// origin is refused", resolveSameOriginApiUrl(cfg("same-origin"), "null").cloud.apiUrl === "same-origin");
check("isSameOriginApiUrl only accepts the token", isSameOriginApiUrl("same-origin") && !isSameOriginApiUrl("") && !isSameOriginApiUrl(undefined) && !isSameOriginApiUrl("same-origin.example.com"));

// Integration: `loadConfig()` is what cloud.ts and the content loaders read,
// and it must hand back the resolved origin — resolving only in `getConfig()`
// left the async path building "same-origin/v1/sync", which the Worker
// answers 401, and the sync loop read that as a dead session and signed the
// user out on every fresh page load of a Worker-only instance. The overlay
// fetch must also go to the resolved origin, or the live config never loads.
{
  const baked = JSON.stringify({ cloud: { enabled: true, apiUrl: "same-origin" } });
  let configMod = null;
  try {
    await esbuild.build({
      entryPoints: ["src/lib/osler/config.ts"], bundle: true, format: "cjs", platform: "node",
      outdir: DIR, logLevel: "silent",
      define: { "process.env.NEXT_PUBLIC_OSLER_CONFIG": JSON.stringify(baked) },
    });
    globalThis.window = { location: { origin } };
    const fetched = [];
    globalThis.fetch = async (url) => {
      fetched.push(String(url));
      return { ok: true, json: async () => ({ worker: { paidPlan: false } }) };
    };
    configMod = require(path.resolve(DIR, "config.js"));
    const loaded = await configMod.loadConfig();
    check("loadConfig resolves the token before returning", loaded.cloud.apiUrl === origin, loaded.cloud.apiUrl);
    check("the config overlay is fetched from the resolved origin", fetched[0] === `${origin}/v1/config`, fetched[0]);
    const boot = await configMod.loadBootConfig();
    check("loadBootConfig resolves the token too", boot.cloud.apiUrl === origin, boot.cloud.apiUrl);
  } catch (e) {
    check("config module builds and loads", false, String(e.message).split("\n")[0]);
  } finally {
    fs.rmSync(DIR, { recursive: true, force: true });
    delete globalThis.window;
    delete globalThis.fetch;
  }
}

if (failures) { console.log(`\n${failures} check(s) failed`); process.exit(1); }
console.log("\nall checks passed");
