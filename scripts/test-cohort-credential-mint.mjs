#!/usr/bin/env node
/**
 * Credentials: a mint on one cohort's host cannot produce a credential for
 * another cohort. `npm run test:cohort-mint`.
 *
 * Both guest credentials and media tokens are signed claims that carry the
 * cohort of the host that minted them, and the content gate accepts them on
 * that claim alone — it never looks at the account behind them, because a
 * guest has no account. So the mint is the last place the rule can be applied:
 * if a student signed in to 2026 can mint a media token on 2027's host, the
 * token says 2027 and the gate believes it.
 *
 * 1. **Staff keep the cross-cohort view.** An admin or content admin minting
 *    anywhere is not a leak; it is how they read every cohort.
 * 2. **A guest credential belongs to the cohort it was minted for.** Renewing
 *    it on another cohort's host is refused, not re-stamped.
 * 3. **A student's session is their cohort.** Minting on another cohort's host
 *    is refused; on the default host every student is admitted, exactly as the
 *    content gate admits them.
 * 4. **A credential minted before cohorts existed is the default cohort.** It
 *    keeps working on the default host and nowhere else.
 * 5. **Both mint routes ask.** The rule is not a function nobody calls, and the
 *    guest route can see the session it has to ask about.
 */
const CLAIM = "runs: the real tenant mint rule, bundled with esbuild, over staff, student, guest, and legacy credential cases";
import { readFileSync } from "node:fs";
import { runNpx } from "./lib/npx.mjs";

const TENANT_OUT = "out/.cohort-mint-tenant.cjs";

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
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(name, a === e, `expected ${e}, got ${a}`);
}

const { mayMintForCohort } = tenant;

const guest = (cohort, current) => mayMintForCohort({ staff: false, kind: "guest", cohort, current });
const student = (cohort, current) => mayMintForCohort({ staff: false, kind: "session", cohort, current });
const staff = (current) => mayMintForCohort({ staff: true, kind: "session", cohort: "2026", current });

/* ── 1. Staff ───────────────────────────────────────────────────────────── */

equal("an admin mints on any cohort's host", staff("2027"), true);
equal("an admin mints on the default host", staff("default"), true);

/* ── 2. Guest credentials ───────────────────────────────────────────────── */

equal("a guest credential renews on its own host", guest("2027", "2027"), true);
equal("a guest credential is refused on another cohort's host", guest("2026", "2027"), false);
equal("a guest credential minted before cohorts works on the default host", guest(null, "default"), true);
equal("a guest credential minted before cohorts is refused on a cohort host", guest(null, "2027"), false);
equal("a guest credential on an unmapped host is the default cohort", guest("default", ""), true);

/* ── 3. Student sessions ────────────────────────────────────────────────── */

equal("a student mints on their own cohort's host", student("2027", "2027"), true);
equal("a student is refused on another cohort's host", student("2026", "2027"), false);
equal("a student with no cohort is refused on a cohort host", student(null, "2027"), false);
equal("a student mints on the default host, as the gate admits them", student("2026", "default"), true);

/* ── 5. Both mint routes ask ────────────────────────────────────────────── */

const worker = readFileSync("cloudflare/worker/src/index.ts", "utf8");

function route(startMarker, endMarker, label) {
  const start = worker.indexOf(startMarker);
  check(`${label}: the route exists`, start >= 0, startMarker);
  const end = start >= 0 ? worker.indexOf(endMarker, start) : -1;
  check(`${label}: the next route follows it`, end > start, endMarker);
  return start >= 0 && end > start ? worker.slice(start, end) : "";
}

const guestRoute = route('url.pathname === "/v1/guest/token"', 'url.pathname === "/v1/guest/verify"', "guest token");
check("guest token: asks whether this identity may mint here", guestRoute.includes("mayMintForCohort("));
check("guest token: the check is before the credential is minted", guestRoute.indexOf("mayMintForCohort(") < guestRoute.indexOf("mintGuestToken("));
check("guest token: it asks about the renewed credential's cohort", guestRoute.includes("renewing.cohort"));
check("guest token: it asks about the session's cohort", guestRoute.includes("mintSession!.user.cohort_id"));
check("guest token: the session is hoisted so the check can see it", /let mintSession: SessionRow \| null = null;/.test(guestRoute));
check("guest token: a refusal is a sentence, not a crash", guestRoute.includes("COHORT_CREDENTIAL_REFUSED"));

const mediaRoute = route('url.pathname === "/v1/media/token"', 'url.pathname === "/v1/guest/presence"', "media token");
check("media token: asks whether this identity may mint here", mediaRoute.includes("mayMintForCohort("));
check("media token: the check is before the token is minted", mediaRoute.indexOf("mayMintForCohort(") < mediaRoute.indexOf("mintMediaToken("));
check("media token: it asks about the guest credential's cohort", mediaRoute.includes("mediaGuest.cohort"));
check("media token: it asks about the session's cohort", mediaRoute.includes("mediaSession!.user.cohort_id"));
check("media token: a refusal is a sentence, not a crash", mediaRoute.includes("COHORT_CREDENTIAL_REFUSED"));

/* ── The page that documents this must describe what the code does ──────── */

const docs = readFileSync("docs/cohort-tenancy.md", "utf8");
check("docs/cohort-tenancy.md says a credential belongs to the cohort that minted it", docs.includes("A credential belongs to the cohort that minted it"));

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("cohort credential mint: all checks passed");
console.log(`  ${CLAIM}`);
