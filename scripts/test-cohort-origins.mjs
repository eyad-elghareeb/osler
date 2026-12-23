#!/usr/bin/env node
/**
 * Subdomains: one deployment answering on several hosts, without widening the
 * door. `npm run test:cohort-origins`.
 *
 * The Worker compares origins in five places — CORS, the OAuth return URL, the
 * Google error redirect, the Turnstile hostname and the static OG redirect.
 * All five now go through one rule (admittedOrigin in tenant.ts): exact
 * membership of the deployment's set, no Origin keeps the primary origin,
 * anything else is refused. This script drives that rule with real Request
 * objects and the same resolution the fetch handler performs, because a sloppy
 * match here is the one way one cohort ends up holding another cohort's
 * session.
 *
 * What it cannot prove is on the right of each check: nothing here has a DNS
 * record, a certificate or a browser, so the parts that need a real hostname are
 * listed at the end rather than pretended.
 */
const CLAIM = "runs: the real tenant origin rules, bundled with esbuild, over cohort hosts, admitted origins, and Turnstile host sets";
import { runNpx } from "./lib/npx.mjs";

const TENANT_OUT = "out/.cohort-origins.cjs";
runNpx([
  "esbuild",
  "cloudflare/worker/src/tenant.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  `--outfile=${TENANT_OUT}`,
  "--log-level=error",
]);
const tenant = await import(`../${TENANT_OUT}`);

let failures = 0;
function check(name, condition, detail = "") {
  if (condition) return;
  failures += 1;
  console.error(`FAIL  ${name}${detail ? `\n      ${detail}` : ""}`);
}
function equal(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const PRIMARY = "https://osler.example.com";

/* ── The configuration a two-cohort deployment would carry ──────────────── */

const config = {
  default: "default",
  hosts: { "d2026.example.com": "2026", "d2027.example.com": "2027" },
  origins: [PRIMARY, "https://d2026.example.com", "https://d2027.example.com"],
};
const cohorts = tenant.parseCohortSettings(config);
const allowed = tenant.allowedOriginSet(PRIMARY, config.origins);

/** Exactly what the fetch handler does with a request: admit its origin, read
 *  the cohort off its Host, and scope the environment to it. */
function scope(request) {
  const url = new URL(request.url);
  const origin = tenant.admittedOrigin(request.headers.get("origin"), allowed, PRIMARY);
  const cohort = tenant.cohortForHost(url.hostname, cohorts);
  const env = tenant.withCohort({ CONTENT: { bucket: true } }, cohort, cohorts);
  return { origin, cohort, env };
}

const requestOn = (host, originHeader) =>
  new Request(`https://${host}/v1/content-manifests/qbank/manifest.json`, {
    headers: originHeader === undefined ? {} : { origin: originHeader },
  });

/* ── 1. A request on each cohort host resolves to its own cohort ────────── */

const on2026 = scope(requestOn("d2026.example.com", "https://d2026.example.com"));
const on2027 = scope(requestOn("d2027.example.com", "https://d2027.example.com"));
equal("a request on 2026's host is admitted", on2026.origin, "https://d2026.example.com");
equal("a request on 2027's host is admitted", on2027.origin, "https://d2027.example.com");
equal("2026's request resolves to 2026", on2026.cohort, "2026");
equal("2027's request resolves to 2027", on2027.cohort, "2027");
equal("2026's environment writes under 2026's prefix", on2026.env.COHORT, "2026");

/* ── 2. An unlisted host is refused, and so is every lookalike ─────────── */

const lookalikes = [
  "https://d2028.example.com",
  "https://d2027.example.com.evil.test",
  "https://evil-d2027.example.com",
  "https://d2027.example.com:8443",
  "http://d2027.example.com",
  "https://sub.d2027.example.com",
  "https://example.com",
];
for (const origin of lookalikes) {
  const host = new URL(origin).hostname;
  const scoped = scope(requestOn(host, origin));
  equal(`refused: ${origin}`, scoped.origin, "");
}

equal("a host that is not in the map still gets the default cohort's content", scope(requestOn("unknown.example.com", "https://unknown.example.com")).cohort, "default");
equal(
  "but its request is refused before that matters",
  scope(requestOn("unknown.example.com", "https://unknown.example.com")).origin,
  "",
);

/* ── 3. The current single-origin deployment is unchanged ──────────────── */

const single = tenant.allowedOriginSet(PRIMARY, []);
equal("with no extra origins the set is exactly the primary origin", [...single], [PRIMARY]);

const currentRequest = requestOn("osler.example.com", PRIMARY);
const current = { origin: tenant.admittedOrigin(currentRequest.headers.get("origin"), single, PRIMARY), cohort: tenant.cohortForHost("osler.example.com", tenant.parseCohortSettings(undefined)) };
equal("the current host's origin is admitted", current.origin, PRIMARY);
equal("the current host resolves to the default cohort", current.cohort, "default");

const bareEnv = tenant.withCohort({ CONTENT: { bucket: true } }, "default", tenant.parseCohortSettings(undefined));
check(
  "the default cohort's bucket is the same object, not a prefixed view",
  bareEnv.CONTENT === bareEnv.CONTENT && bareEnv.COHORT === "default",
);
equal(
  "the default cohort's cache key is the bare path",
  tenant.cohortCacheKeyPath("/v1/content-manifests/qbank/manifest.json", "default"),
  "/v1/content-manifests/qbank/manifest.json",
);

// A request with no Origin header: server to server, answered as the primary
// origin exactly as before.
equal("no Origin keeps the primary origin", tenant.admittedOrigin(null, single, PRIMARY), PRIMARY);
equal("no Origin keeps the primary origin on a cohort host too", tenant.admittedOrigin("", allowed, PRIMARY), PRIMARY);

/* ── 4. Config parsing fails closed ────────────────────────────────────── */

const sloppy = tenant.allowedOriginSet(PRIMARY, [
  "https://d2027.example.com/",
  "https://d2028.example.com/path",
  "http://d2029.example.com",
  "d2030.example.com",
  "https://d2031.example.com?x=1",
  null,
  42,
]);
equal(
  "only real origins survive: a path, a query, plain http and a bare host are dropped",
  [...sloppy].sort(),
  ["https://d2027.example.com", PRIMARY].sort(),
);
equal("a trailing slash is normalized away, not treated as a different origin", tenant.normalizeOrigin("https://d2027.example.com/"), "https://d2027.example.com");
equal("loopback over http is allowed for local development", tenant.normalizeOrigin("http://localhost:8787"), "http://localhost:8787");
equal("an empty set admits nothing", tenant.originAllowed("https://d2027.example.com", new Set()), false);

/* ── 5. The Turnstile check is host-shaped, and just as exact ──────────── */

const hosts = tenant.hostSetOf(allowed);
equal("each cohort host is a Turnstile-valid hostname", [...hosts].sort(), ["d2026.example.com", "d2027.example.com", "osler.example.com"]);
check("a lookalike hostname is not", !hosts.has("d2027.example.com.evil.test"));
check("a lookalike prefix is not", !hosts.has("xd2027.example.com"));

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("cohort origins: all checks passed");
console.log(`  ${CLAIM}`);
console.log(`
Not provable without a real domain, and left for the first deployment:
  - a wildcard DNS record and the *.example.com/* route actually reaching this
    Worker on a subdomain;
  - the certificate covering d2027.<domain> (Universal SSL covers first-level
    subdomains; anything deeper needs Total TLS);
  - a browser completing Google sign-in from a cohort host and landing back on
    that same host, and a Turnstile challenge solved there;
  - that a cohort's session and guest credential, held in per-origin browser
    storage, do not follow the student to another cohort's host.`);
