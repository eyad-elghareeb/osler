#!/usr/bin/env node
/**
 * Which PDF reader runs: `npm run test:pdf-remote`.
 *
 * The Worker path is an optimisation, and an optimisation that breaks an import
 * is worse than no optimisation. Every "we are not sure" answer here has to be
 * a fallback to the browser reader, never a half-parsed pack.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const DIR = ".pdf-remote-build";
let mod = null;
try {
  await esbuild.build({ entryPoints: ["src/lib/osler/pdf-import/remote-extract.ts"], bundle: true, format: "cjs", platform: "node", outdir: DIR, logLevel: "silent" });
  mod = require(path.resolve(DIR, "remote-extract.js"));
} catch (e) {
  console.log("  FAIL module missing or unbuildable:", String(e.message).split("\n")[0]);
} finally { fs.rmSync(DIR, { recursive: true, force: true }); }
if (!mod) process.exit(1);
const { extractPdfTextRemote, parseRemoteResult, shouldTryRemote } = mod;

let failures = 0;
const check = (n, c, d) => { if (c) console.log(`  ok   ${n}`); else { failures++; console.log(`  FAIL ${n}${d ? " :: " + d : ""}`); } };
const bytes = new Uint8Array(1000).fill(0x41);
const okBody = { pageCount: 2, pages: ["page one", "page two"], truncated: false };

check("tries the Worker on a normal file", shouldTryRemote({ cloudEnabled: true, flag: undefined, byteLength: 1000, maxBytes: 20_000_000 }).ok);
check("does not try without a cloud", shouldTryRemote({ cloudEnabled: false, flag: undefined, byteLength: 1000, maxBytes: 20_000_000 }).reason === "no-cloud");
check("obeys an explicit off", shouldTryRemote({ cloudEnabled: true, flag: false, byteLength: 1000, maxBytes: 20_000_000 }).reason === "disabled");
check("does not upload a file the endpoint would refuse", shouldTryRemote({ cloudEnabled: true, flag: undefined, byteLength: 40_000_000, maxBytes: 20_000_000 }).reason === "too-large");
check("an empty file is not sent", shouldTryRemote({ cloudEnabled: true, flag: undefined, byteLength: 0, maxBytes: 20_000_000 }).reason === "empty");

check("accepts a well-formed answer", parseRemoteResult(okBody).ok);
check("refuses a body with no pages", parseRemoteResult({ pageCount: 0, pages: [] }).reason === "refused");
check("refuses a body whose pages are all blank", parseRemoteResult({ pageCount: 1, pages: ["   "] }).reason === "refused");
check("refuses a body that is not the expected shape", parseRemoteResult({ text: "hi" }).reason === "refused");
check("refuses a null body", parseRemoteResult(null).reason === "refused");

const fake = (impl) => async (url, init) => impl(url, init);

let seen = null;
const good = await extractPdfTextRemote({
  bytes, cloudEnabled: true, maxBytes: 20_000_000, maxPages: 12, endpoint: "https://api.example", token: "t",
  fetchImpl: fake(async (url, init) => { seen = { url, init }; return new Response(JSON.stringify(okBody), { status: 200 }); }),
});
check("returns the Worker's pages", good.ok && good.result.pages.length === 2);
check("sends the page cap", seen.url === "https://api.example/v1/pdf/text?maxPages=12", seen.url);
check("sends the bearer", seen.init.headers.authorization === "Bearer t");
check("sends the pdf content type", seen.init.headers["content-type"] === "application/pdf");

const refused = await extractPdfTextRemote({
  bytes, cloudEnabled: true, maxBytes: 20_000_000, endpoint: "https://api.example",
  fetchImpl: fake(async () => new Response("{}", { status: 422 })),
});
check("a refusal is a fallback, not an error", refused.ok === false && refused.reason === "refused");

const down = await extractPdfTextRemote({
  bytes, cloudEnabled: true, maxBytes: 20_000_000, endpoint: "https://api.example",
  fetchImpl: fake(async () => { throw new Error("offline"); }),
});
check("a network failure is a fallback", down.ok === false && down.reason === "network");

const notJson = await extractPdfTextRemote({
  bytes, cloudEnabled: true, maxBytes: 20_000_000, endpoint: "https://api.example",
  fetchImpl: fake(async () => new Response("<html>", { status: 200 })),
});
check("a 200 that is not JSON is a fallback", notJson.ok === false);

if (failures) { console.log(`\n${failures} check(s) failed`); process.exit(1); }
console.log("\nall checks passed");
