#!/usr/bin/env node
/**
 * Cohorts: the wall between two batches in one deployment. `npm run test:cohort-tenancy`.
 *
 * This is the part of the cohort slice that decides whether one cohort can see
 * another's content, and it is checked here because a mistake in it is a leak
 * rather than a mess. Five properties, each one a way the wall could fail:
 *
 * 1. **A host resolves to a cohort, or to the instance default.** An unmapped
 *    host must fall back, never fail and never land in an arbitrary cohort.
 * 2. **The default cohort's keys are untouched.** Every existing instance runs
 *    as the default cohort, so its storage keys, cache keys and credentials
 *    have to stay byte-for-byte what they were; only a named cohort adds a
 *    prefix.
 * 3. **Two cohorts cannot share a storage key.** The bucket wrapper is the only
 *    thing standing between a handler writing `content-files/qbank/x.json` and
 *    the other cohort's copy of it.
 * 4. **A credential belongs to the cohort that minted it.** A guest credential
 *    from 2027 must not open 2026, and one minted before cohorts existed must
 *    still open the default cohort (or every guest on a live instance would be
 *    logged out by the upgrade).
 * 5. **The cache key carries the cohort.** Cache keys are built on a fixed
 *    internal origin, so the request host is not in them: without this, one
 *    cohort's cached manifest answers the other's request.
 */
const CLAIM = "runs: the real tenant and credential modules, bundled with esbuild, over host resolution, bucket keys, cache keys, and credential cohort claims";
import { readFileSync } from "node:fs";
import { runNpx } from "./lib/npx.mjs";

const TENANT_OUT = "out/.cohort-tenant.cjs";
const CREDENTIAL_OUT = "out/.cohort-credential.cjs";

runNpx([
  "esbuild",
  "cloudflare/worker/src/tenant.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  `--outfile=${TENANT_OUT}`,
  "--log-level=error",
]);
runNpx([
  "esbuild",
  "cloudflare/worker/src/guest-credential.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  `--outfile=${CREDENTIAL_OUT}`,
  "--log-level=error",
]);

const tenant = await import(`../${TENANT_OUT}`);
const credentials = await import(`../${CREDENTIAL_OUT}`);

let failures = 0;
function check(name, condition, detail = "") {
  if (condition) return;
  failures += 1;
  console.error(`FAIL  ${name}${detail ? `\n      ${detail}` : ""}`);
}
function equal(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

/* ── 1. Host resolution ─────────────────────────────────────────────────── */

const configured = tenant.parseCohortSettings({
  default: "default",
  hosts: { "D2027.Example.com": "2027", "2027.example.com.": "2027", "bad host": "2028", "d2028.example.com": "2028" },
});

equal("a mapped host resolves to its cohort", tenant.cohortForHost("d2027.example.com", configured), "2027");
equal("host matching ignores case and a trailing dot", tenant.cohortForHost("D2027.EXAMPLE.COM.", configured), "2027");
equal("an unmapped host is the default cohort", tenant.cohortForHost("osler.example.com", configured), "default");
equal("an empty host is the default cohort", tenant.cohortForHost("", configured), "default");
check("a malformed host key is dropped, not trusted", !("bad host" in configured.hosts), JSON.stringify(configured.hosts));
equal("the cohort list is the default plus every mapped id", configured.ids, ["default", "2027", "2028"]);

equal("no config means one cohort", tenant.parseCohortSettings(undefined).ids, ["default"]);
equal("a non-object config means one cohort", tenant.parseCohortSettings("2027").ids, ["default"]);
equal(
  "an invalid cohort id is dropped rather than written into a key",
  tenant.parseCohortSettings({ hosts: { "d2027.example.com": "2027/../x" } }).ids,
  ["default"],
);

/* ── 2. Prefixes, and the default cohort's freedom from them ────────────── */

equal("the default cohort has no prefix", tenant.tenantPrefix("default", configured), "");
equal("a named cohort has its own prefix", tenant.tenantPrefix("2027", configured), "tenants/2027/");
equal("an unknown cohort falls back to the default prefix", tenant.tenantPrefix("2099", configured), "tenants/2099/");

/* ── 3. Storage: one bucket, two cohorts, no shared key ─────────────────── */

function fakeBucket() {
  const objects = new Map();
  const calls = [];
  const bucket = {
    objects,
    calls,
    async put(key, body) { calls.push(["put", key]); objects.set(key, body); return { key }; },
    async get(key) { calls.push(["get", key]); const body = objects.get(key); return body === undefined ? null : { key, text: async () => body }; },
    async head(key) { calls.push(["head", key]); return objects.has(key) ? { key } : null; },
    async delete(key) { calls.push(["delete", key]); for (const k of [].concat(key)) objects.delete(k); },
    async list(options = {}) {
      calls.push(["list", options.prefix ?? ""]);
      const prefix = options.prefix ?? "";
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      return { objects: keys.map((k) => ({ key: k })), truncated: false, delimitedPrefixes: [] };
    },
  };
  return bucket;
}

const root = fakeBucket();
const cohortA = tenant.withCohort({ CONTENT: root }, "2026", configured);
const cohortB = tenant.withCohort({ CONTENT: root }, "2027", configured);
const plain = tenant.withCohort({ CONTENT: root }, "default", configured);

await cohortA.CONTENT.put("content-files/qbank/cardio/questions.json", "A");
await cohortB.CONTENT.put("content-files/qbank/cardio/questions.json", "B");

equal("the same logical key lands in two physical keys", [...root.objects.keys()].sort(), [
  "tenants/2026/content-files/qbank/cardio/questions.json",
  "tenants/2027/content-files/qbank/cardio/questions.json",
]);
equal("cohort A reads its own copy", await (await cohortA.CONTENT.get("content-files/qbank/cardio/questions.json")).text(), "A");
equal("cohort B reads its own copy", await (await cohortB.CONTENT.get("content-files/qbank/cardio/questions.json")).text(), "B");

await plain.CONTENT.put("content-files/qbank/cardio/questions.json", "default");
equal("the default cohort writes the bare key it always wrote", root.objects.has("content-files/qbank/cardio/questions.json"), true);

const listed = await cohortB.CONTENT.list({ prefix: "content-files/" });
equal("a listing is scoped to the cohort and comes back unprefixed", listed.objects.map((o) => o.key), ["content-files/qbank/cardio/questions.json"]);
equal("the default cohort's listing is not narrowed", (await plain.CONTENT.list({ prefix: "content-files/" })).objects.length, 1);

await cohortA.CONTENT.put("_osler.config.json", "{}");
check(
  "the instance config is never prefixed",
  root.objects.has("_osler.config.json") && !root.objects.has("tenants/2026/_osler.config.json"),
  [...root.objects.keys()].join(", "),
);

/* ── 4. Credentials ─────────────────────────────────────────────────────── */

equal("no claim means the default cohort", tenant.cohortClaimMatches(null, "default"), true);
equal("no claim does not open a named cohort", tenant.cohortClaimMatches(null, "2027"), false);
equal("a claim opens its own cohort", tenant.cohortClaimMatches("2027", "2027"), true);
equal("a claim does not open another cohort", tenant.cohortClaimMatches("2027", "2026"), false);
equal("a claim does not open the instance-wide cohort either", tenant.cohortClaimMatches("2027", "default"), false);

equal("a student reads the default cohort's content", tenant.studentCohortAllowed("classA", "default"), true);
equal("a student of one cohort reads that cohort", tenant.studentCohortAllowed("2027", "2027"), true);
equal("a student of one cohort does not read another's", tenant.studentCohortAllowed("2026", "2027"), false);

const secret = { JWT_SECRET: "test-secret-for-cohorts" };
const mintedForA = await credentials.mintGuestToken(secret, undefined, "aid-a", "2026");
const mintedForDefault = await credentials.mintGuestToken(secret, undefined, "aid-d");
const mintedMedia = await credentials.mintMediaToken(secret, undefined, "aid-a", "2027");

const verifiedA = await credentials.verifyGuestToken(secret, mintedForA.token);
equal("a guest credential carries the cohort it was minted for", verifiedA.cohort, "2026");
equal("a credential minted before cohorts carries no cohort", (await credentials.verifyGuestToken(secret, mintedForDefault.token)).cohort, null);
equal("a media token carries its cohort too", (await credentials.verifyMediaToken(secret, mintedMedia.token)).cohort, "2027");
check(
  "a 2026 credential does not pass a 2027 gate",
  !tenant.cohortClaimMatches(verifiedA.cohort, "2027"),
  `claim ${verifiedA.cohort}`,
);
equal("a 2026 credential passes its own gate", tenant.cohortClaimMatches(verifiedA.cohort, "2026"), true);

const [payload, signature] = mintedForA.token.split(".");
const tampered = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), coh: "2027" })).toString("base64url");
equal("a rewritten cohort claim fails the signature", await credentials.verifyGuestToken(secret, `${tampered}.${signature}`), null);

/* ── 5. Cache keys ──────────────────────────────────────────────────────── */

equal("the default cohort's cache key is unchanged", tenant.cohortCacheKeyPath("/v1/content-manifests/qbank/manifest.json", "default"), "/v1/content-manifests/qbank/manifest.json");
equal("a named cohort's cache key is in its own namespace", tenant.cohortCacheKeyPath("/v1/content-manifests/qbank/manifest.json", "2027"), "/c/2027/v1/content-manifests/qbank/manifest.json");
equal(
  "a versioned key keeps its version marker inside the namespace",
  tenant.cohortCacheKeyPath("/v1/content/qbank/x.json?v=42", "2027"),
  "/c/2027/v1/content/qbank/x.json?v=42",
);
check(
  "two cohorts never share a cache key",
  tenant.cohortCacheKeyPath("/v1/content-version", "2026") !== tenant.cohortCacheKeyPath("/v1/content-version", "2027"),
);

/* ── The page that documents this must describe what the code does ──────── */

const docs = readFileSync("docs/cohort-tenancy.md", "utf8");
for (const phrase of ["tenants/<cohort>/", "worker.cohorts", "search_unavailable"]) {
  check(`docs/cohort-tenancy.md mentions ${phrase}`, docs.includes(phrase));
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("cohort tenancy: all checks passed");
console.log(`  ${CLAIM}`);
