#!/usr/bin/env node
/**
 * Requiring an email address: the option, and the doors it has to reach.
 * `npm run test:email-required`.
 *
 * The setting is only worth having if every way in consults it, and a way in
 * that quietly does not is the whole failure: an operator turns the option on,
 * the form asks for an address, and the guest path still hands out an identity
 * without one. So this checks two things — the rule itself, and that the
 * handler uses it at the places where it matters.
 *
 * 1. **Off by default, and literal.** A missing key, a string, a number or a
 *    typo leaves the instance exactly as it is today. Only `true` turns it on,
 *    in either mode.
 * 2. **The refusal is a sentence with a code.** Not a 500 and not a silent
 *    skip: a person signing up is told what is missing.
 * 3. **A guest credential cannot exist without an address.** It is an identity
 *    with no email and no account, so requiring an address closes the
 *    anonymous tier; `allowGuests` cannot override it.
 * 4. **The dry run says so before it happens.** An operator meets the
 *    consequence on the preview screen, not when a student cannot read a pack.
 * 5. **The register handler refuses before it spends anything.** Before
 *    Turnstile and before an invite use is claimed: a refusal must not burn a
 *    single-use code.
 * 6. **A Google token with no address is refused, not crashed on.** `validEmail`
 *    accepts an absent value, so the gate has to say what it means.
 */
import { readFileSync } from "node:fs";
import { runNpx } from "./lib/npx.mjs";

const ACCESS_OUT = "out/.email-required-access.cjs";

runNpx([
  "esbuild",
  "cloudflare/worker/src/access.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  `--outfile=${ACCESS_OUT}`,
  "--log-level=error",
]);

const access = await import(`../${ACCESS_OUT}`);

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

const { parseAccessSettings, emailRequirementRefusal, guestsOpen, accessPreview, ACCESS_OPEN } = access;

/* ── 1. Off by default, and only the literal `true` ─────────────────────── */

equal("no config leaves the requirement off", parseAccessSettings(undefined).emailRequired, false);
equal("an empty worker.access leaves it off", parseAccessSettings({}).emailRequired, false);
equal("the open defaults leave it off", ACCESS_OPEN.emailRequired, false);
equal("the literal true turns it on", parseAccessSettings({ requireEmail: true }).emailRequired, true);
equal("the string \"true\" does not", parseAccessSettings({ requireEmail: "true" }).emailRequired, false);
equal("the number 1 does not", parseAccessSettings({ requireEmail: 1 }).emailRequired, false);
equal("a truthy object does not", parseAccessSettings({ requireEmail: {} }).emailRequired, false);
equal("a misspelling does not", parseAccessSettings({ requireEmail: true, requireEMail: true }).emailRequired, true);
equal("requireEmail is read in open mode too", parseAccessSettings({ mode: "open", requireEmail: true }).emailRequired, true);
equal("requireEmail is read in invite mode", parseAccessSettings({ mode: "invite", requireEmail: true }).emailRequired, true);
equal("invite mode alone does not require an address", parseAccessSettings({ mode: "invite" }).emailRequired, false);
equal(
  "turning it on does not disturb the other keys",
  parseAccessSettings({ mode: "invite", allowGuests: true, requestsOpen: false, requireEmail: true }),
  { mode: "invite", guestsAllowed: true, requestsOpen: false, emailRequired: true, guestRenewalDays: null },
);

/* ── 2. The refusal ─────────────────────────────────────────────────────── */

const off = parseAccessSettings({});
const on = parseAccessSettings({ requireEmail: true });

equal("off: no address is fine, which is today's behaviour", emailRequirementRefusal(off, null), null);
equal("off: an address is fine", emailRequirementRefusal(off, "a@b.co"), null);

const refused = emailRequirementRefusal(on, null);
equal("on: no address is refused with a code", refused?.code, "email_required");
check("on: the refusal is a sentence a person can act on", typeof refused?.error === "string" && refused.error.includes("email address"), JSON.stringify(refused));
equal("on: an empty string is refused", emailRequirementRefusal(on, "")?.code, "email_required");
equal("on: whitespace is refused", emailRequirementRefusal(on, "   ")?.code, "email_required");
equal("on: an address passes", emailRequirementRefusal(on, "a@b.co"), null);
equal("on: an address with surrounding spaces passes", emailRequirementRefusal(on, " a@b.co "), null);

/* ── 3. Guests ──────────────────────────────────────────────────────────── */

equal("open: guests are open", guestsOpen(ACCESS_OPEN), true);
equal("invite without allowGuests: guests are closed", guestsOpen(parseAccessSettings({ mode: "invite" })), false);
equal("invite with allowGuests: guests are open", guestsOpen(parseAccessSettings({ mode: "invite", allowGuests: true })), true);
equal("open with requireEmail: guests are closed", guestsOpen(parseAccessSettings({ requireEmail: true })), false);
equal(
  "allowGuests cannot override requireEmail",
  guestsOpen(parseAccessSettings({ mode: "invite", allowGuests: true, requireEmail: true })),
  false,
);

/* ── 4. The dry run states the consequence ──────────────────────────────── */

const counts = { activeInvites: 3, pendingRequests: 0, registeredUsers: 10 };
equal("default: no warnings", accessPreview({ settings: ACCESS_OPEN, ...counts }).warnings, []);
equal(
  "requireEmail warns that guests are closed",
  accessPreview({ settings: parseAccessSettings({ requireEmail: true }), ...counts }).warnings,
  ["guests_closed_email_required"],
);
equal(
  "invite mode that already closed guests and requires an address warns once, not twice",
  accessPreview({ settings: parseAccessSettings({ mode: "invite", requireEmail: true }), ...counts }).warnings,
  ["guests_closed"],
);
equal(
  "invite mode with no usable invite still warns about that too",
  accessPreview({ settings: parseAccessSettings({ mode: "invite", requireEmail: true }), ...counts, activeInvites: 0 }).warnings,
  ["no_usable_invites", "guests_closed"],
);

/* ── 5–6. The handler actually consults it ──────────────────────────────── */

const worker = readFileSync("cloudflare/worker/src/index.ts", "utf8");

/** The register handler, measured from its route to the next one rather than
 *  by a character count: a fixed window is what let a structural guard in this
 *  repo pass while the code it watched had moved out of range. */
function between(startMarker, endMarker, label) {
  const start = worker.indexOf(startMarker);
  check(`${label}: the start marker exists`, start >= 0, startMarker);
  const end = start >= 0 ? worker.indexOf(endMarker, start) : -1;
  check(`${label}: the end marker follows it`, end > start, endMarker);
  return start >= 0 && end > start ? worker.slice(start, end) : "";
}

const register = between('url.pathname === "/v1/auth/register"', "// ── Login ──", "register handler");
check("register: the requirement is consulted", register.includes("emailRequirementRefusal("));
check("register: it is consulted with the submitted address", register.includes("emailRequirementRefusal(await loadAccessSettings(env), email)"));
{
  const refusalAt = register.indexOf("emailRequirementRefusal(");
  const turnstileAt = register.indexOf('verifyTurnstile(body.turnstileToken, env, "osler-auth")');
  const claimAt = register.indexOf("claimInviteUse(");
  const insertAt = register.indexOf("INSERT INTO users");
  check("register: the refusal runs before Turnstile", refusalAt >= 0 && turnstileAt > refusalAt, `refusal ${refusalAt}, turnstile ${turnstileAt}`);
  check("register: the refusal runs before an invite use is claimed", refusalAt >= 0 && claimAt > refusalAt, `refusal ${refusalAt}, claim ${claimAt}`);
  check("register: the refusal runs before the account is written", refusalAt >= 0 && insertAt > refusalAt, `refusal ${refusalAt}, insert ${insertAt}`);
}

const guestToken = between("url.pathname === \"/v1/guest/token\"", "url.pathname === \"/v1/guest/verify\"", "guest token route");
check("guest token: minting consults guestsOpen", guestToken.includes("guestsOpen("));
check("guest token: it no longer gates on guestsAllowed alone", !guestToken.includes("!accessSettings().guestsAllowed"));
check("guest token: a refusal caused by the requirement says so", guestToken.includes("EMAIL_REQUIRED_GUEST_MESSAGE"));

const guestVerify = between("url.pathname === \"/v1/guest/verify\"", "url.pathname === \"/v1/media/token\"", "guest verify route");
check("guest verify: minting consults guestsOpen", guestVerify.includes("guestsOpen("));
check("guest verify: it no longer gates on guestsAllowed alone", !guestVerify.includes("if (!accessSettings().guestsAllowed)"));
check("guest verify: a refusal caused by the requirement says so", guestVerify.includes("EMAIL_REQUIRED_GUEST_MESSAGE"));

{
  // The ID-token gate: `validEmail` treats a missing value as valid, so the
  // gate has to require a real string or the callback dereferences undefined.
  const gateAt = worker.indexOf("claims.email_verified");
  const gateLine = gateAt >= 0 ? worker.slice(worker.lastIndexOf("\n", gateAt), worker.indexOf("\n", gateAt)) : "";
  check("google: the ID-token gate exists", gateAt >= 0);
  check("google: the gate requires a non-empty address", gateLine.includes("typeof claims.email !== \"string\"") && gateLine.includes("claims.email.trim()"), gateLine.trim());
}

/* ── The page that documents this must describe what the code does ──────── */

const docs = readFileSync("docs/invite-only-mode.md", "utf8");
for (const phrase of ["requireEmail", "email_required", "guests_closed_email_required", "Invites."]) {
  check(`docs/invite-only-mode.md mentions ${phrase}`, docs.includes(phrase));
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("email required: all checks passed");
