#!/usr/bin/env node
/**
 * Email delivery: the provider is a choice, and unset is today's path.
 * `npm run test:email-provider`.
 *
 * Cloudflare Email Sending has been in this Worker since before the option
 * existed: a `send_email` binding named EMAIL_SEND plus EMAIL_FROM took
 * precedence over the relay and over Resend. What this adds is a way for an
 * operator to say which provider to use, without editing wrangler and
 * redeploying — and the guarantee that an instance which says nothing takes
 * exactly the path it took before the option existed.
 *
 * 1. **Unset is the old precedence, name for name.** Cloudflare binding, then
 *    the relay (service binding, then URL + token), then Resend.
 * 2. **A typo is "unset", not a provider.** The same rule invite mode and the
 *    cohort map follow: a value nobody meant must not change delivery.
 * 3. **A selection is honoured, and only that provider.** Selecting Cloudflare
 *    with only Resend configured is a misconfiguration to report, not a reason
 *    to send from a different address. With NO selection, every configured
 *    provider is a candidate and a transient failure falls through.
 * 4. **The binding call is the documented shape.** to, from, subject, text,
 *    html — and the same confirmation template the relay sends, byte for byte.
 * 5. **A provider error keeps its code.** E_RECIPIENT_PLAN_RESTRICTED and
 *    friends are the only part an operator can act on.
 * 6. **Every send in the Worker goes through the resolved choice.**
 * 7. **The templates carry no spam triggers in their content.** No hidden
 *    preheader text, the HTML and text parts say the same thing line for
 *    line (the test mail's text part used to omit its link, the exam mail's
 *    omitted the exam and the review), the plain link's text is the URL
 *    itself, and every message says why the address received it — the part
 *    of the Gmail-From / workers.dev-link mismatch the template controls.
 */
import { readFileSync } from "node:fs";
import { runNpx } from "./lib/npx.mjs";
import { readWorkerSources } from "./worker-sources.mjs";

const EMAIL_OUT = "out/.email-provider.cjs";

runNpx([
  "esbuild",
  "cloudflare/worker/src/email.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  `--outfile=${EMAIL_OUT}`,
  "--log-level=error",
]);

const email = await import(`../${EMAIL_OUT}`);

let failures = 0;
function check(name, condition, detail = "") {
  if (condition) return;
  failures += 1;
  console.error(`FAIL  ${name}${detail ? `\n      ${detail}` : ""}`);
}
function equal(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const CF = { EMAIL_SEND: { send: async () => ({ messageId: "cf-1" }) }, EMAIL_FROM: "no-reply@school.edu" };
const BINDING = { EMAIL: { fetch: async () => new Response("{}", { status: 200 }) }, EMAIL_WORKER_TOKEN: "tok", EMAIL_FROM: "no-reply@school.edu" };
const RELAY = { EMAIL_WORKER_URL: "https://relay.example.workers.dev", EMAIL_WORKER_TOKEN: "t" };
const RESEND = { RESEND_API_KEY: "rk", EMAIL_FROM: "no-reply@school.edu" };

/* ── 1. Unset: the precedence this Worker has always used ───────────────── */

equal("nothing configured resolves to nothing", email.resolveEmailProvider({}), null);
equal("a Cloudflare binding wins when nothing is selected", email.resolveEmailProvider({ ...CF, ...RELAY }), "cloudflare");
equal("the service binding beats the relay URL", email.resolveEmailProvider({ ...BINDING, ...RELAY }), "binding");
equal("the relay is used when it is all there is", email.resolveEmailProvider({ ...RELAY, ...RESEND }), "relay");
equal("Resend is the last resort", email.resolveEmailProvider({ ...RESEND }), "resend");
equal("the reported name matches the old answers", [
  email.emailProviderName({ ...CF }),
  email.emailProviderName({ ...BINDING }),
  email.emailProviderName({ ...RELAY }),
  email.emailProviderName({ ...RESEND }),
], ["cloudflare", "binding", "relay", "resend"]);
equal("an explicit null is the same as unset", email.resolveEmailProvider({ ...CF, EMAIL_PROVIDER: null }), "cloudflare");

/* ── 2. A typo is not a provider ────────────────────────────────────────── */

equal("an unknown provider falls back to the precedence", email.resolveEmailProvider({ ...RELAY, EMAIL_PROVIDER: "cloudflar" }), "relay");
equal("an empty string falls back to the precedence", email.resolveEmailProvider({ ...RESEND, EMAIL_PROVIDER: "" }), "resend");

/* ── 3. A selection is honoured, and only that provider ─────────────────── */

equal("selecting Cloudflare beats a configured relay", email.resolveEmailProvider({ ...CF, ...RELAY, EMAIL_PROVIDER: "cloudflare" }), "cloudflare");
equal("selecting the relay beats a configured Cloudflare binding", email.resolveEmailProvider({ ...CF, ...RELAY, EMAIL_PROVIDER: "relay" }), "relay");
equal("selecting Resend beats both", email.resolveEmailProvider({ ...CF, ...RELAY, ...RESEND, EMAIL_PROVIDER: "resend" }), "resend");
equal("selecting an unconfigured provider resolves to nothing", email.resolveEmailProvider({ ...RESEND, EMAIL_PROVIDER: "cloudflare" }), null);
equal("...and the instance is not ready to send", email.emailProviderReady({ ...RESEND, EMAIL_PROVIDER: "cloudflare" }), false);
equal("selection is case-insensitive", email.resolveEmailProvider({ ...CF, EMAIL_PROVIDER: "Cloudflare" }), "cloudflare");

/* ── 4 and 5. The send itself, against a stub binding ───────────────────── */

const calls = [];
const stubBinding = {
  EMAIL_SEND: { send: async (message) => { calls.push(message); return { messageId: "msg-42" }; } },
  EMAIL_FROM: "no-reply@school.edu",
  EMAIL_PROVIDER: "cloudflare",
};

const template = email.verifyEmail("https://app.example.com/?verify=abc123");
const res = await email.sendEmail(stubBinding, null, { to: "student@school.edu", subject: "Verify your Osler email address", text: template.text, html: template.html });
equal("the binding send reports success", res.status, 200);
equal("it returns the provider's message id", (await res.json()).id, "msg-42");
equal("exactly one binding call", calls.length, 1);
equal("the binding call is the documented shape", Object.keys(calls[0]).sort(), ["from", "html", "subject", "text", "to"]);
equal("it sends from EMAIL_FROM", calls[0].from, "no-reply@school.edu");
equal("it sends to the recipient", calls[0].to, "student@school.edu");
equal("the confirmation template is the relay's template, byte for byte", calls[0].html, template.html);
check("the template carries the confirmation link", calls[0].html.includes("https://app.example.com/?verify=abc123"));
check("the template says what it is for", calls[0].text.includes("Confirm your email address"));

const failingBinding = {
  EMAIL_SEND: { send: async () => { const e = new Error("recipient is not a verified destination"); e.code = "E_RECIPIENT_PLAN_RESTRICTED"; throw e; } },
  EMAIL_FROM: "no-reply@school.edu",
  EMAIL_PROVIDER: "cloudflare",
};
const failed = await email.sendEmail(failingBinding, null, { to: "stranger@example.com", subject: "s", text: "t", html: "h" });
equal("a provider failure is a 500", failed.status, 500);
const failedBody = await failed.json();
equal("the provider's code survives", failedBody.code, "E_RECIPIENT_PLAN_RESTRICTED");
check("the message carries the code too", String(failedBody.error).includes("E_RECIPIENT_PLAN_RESTRICTED"), failedBody.error);

/* A selected provider that is not configured must not fall through. */
let fetched = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { fetched += 1; return new Response("{}", { status: 200 }); };
try {
  const unconfigured = await email.sendEmail({ ...RESEND, EMAIL_PROVIDER: "cloudflare" }, null, { to: "a@b.co", subject: "s", text: "t", html: "h" });
  equal("an unconfigured selection fails as a service error", unconfigured.status, 503);
  equal("it says why, in a code", (await unconfigured.json()).code, "email_provider_unconfigured");
  equal("and it does not quietly send through another provider", fetched, 0);
} finally {
  globalThis.fetch = realFetch;
}

/* ── Batch: the same selection ──────────────────────────────────────────── */

const batchCalls = [];
const batchBinding = {
  EMAIL_SEND: { send: async (m) => { batchCalls.push(m.to); return { messageId: `m-${batchCalls.length}` }; } },
  EMAIL_FROM: "no-reply@school.edu",
  EMAIL_PROVIDER: "cloudflare",
};
await email.sendEmailBatch(batchBinding, null, [
  { to: "a@school.edu", subject: "s", text: "t", html: "h" },
  { to: "b@school.edu", subject: "s", text: "t", html: "h" },
  { to: "c@school.edu", subject: "s", text: "t", html: "h" },
]);
equal("a batch sends one binding call per message", batchCalls, ["a@school.edu", "b@school.edu", "c@school.edu"]);

let batchFetched = 0;
globalThis.fetch = async () => { batchFetched += 1; return new Response("{}", { status: 200 }); };
try {
  await email.sendEmailBatch({ ...RESEND, EMAIL_PROVIDER: "cloudflare" }, null, [{ to: "a@school.edu", subject: "s", text: "t", html: "h" }]);
  equal("a batch with an unconfigured selection sends nothing", batchFetched, 0);
} finally {
  globalThis.fetch = realFetch;
}

/* ── 5b. Auto mode: fallback candidates, honest readiness ───────────────── */

equal("auto mode lists every configured provider in precedence order",
  email.resolveEmailProviders({ ...CF, ...RELAY, ...RESEND }), ["cloudflare", "relay", "resend"]);
equal("a selection lists only itself",
  email.resolveEmailProviders({ ...CF, ...RELAY, EMAIL_PROVIDER: "relay" }), ["relay"]);
equal("a binding without the shared token is not a provider",
  email.resolveEmailProvider({ EMAIL: { fetch: async () => new Response("{}") }, ...RESEND }), "resend");
equal("nothing configured reports none, not resend", email.emailProviderName({}), "none");
equal("a malformed From is not configured",
  email.resolveEmailProvider({ RESEND_API_KEY: "k", EMAIL_FROM: "not an address" }), null);
equal("a display-name From parses for the native binding",
  email.resolveEmailProvider({ ...CF, EMAIL_FROM: "Osler <no-reply@school.edu>" }), "cloudflare");
equal("a non-https relay URL is not configured",
  email.resolveEmailProvider({ EMAIL_WORKER_URL: "http://relay.example.com", EMAIL_WORKER_TOKEN: "t" }), null);
equal("a relay URL with userinfo is not configured",
  email.resolveEmailProvider({ EMAIL_WORKER_URL: "https://user:pass@relay.example.com", EMAIL_WORKER_TOKEN: "t" }), null);

/* ── 6. Every send in the Worker goes through the resolved choice ───────── */

const worker = readWorkerSources();
const sendSites = worker.match(/sendEmail\(env,/g) ?? [];
equal("no send bypasses the resolved provider", sendSites.length, 0);
check("the worker resolves the selection from the cached config", worker.includes("EMAIL_PROVIDER: emailProviderChoice()"));
check("the queue consumer resolves it too", worker.includes("{ ...emailEnv(env), EMAIL_QUEUE_BYPASS: true }"));
check("the queue consumer refreshes the selection first", worker.includes("await refreshWorkerPlan(env);\n    try {\n      const result = await sendEmailBatch("));
check("exam release mail resolves the selection too", worker.includes("emailEnv(ctx.env)"));

const plan = readFileSync("cloudflare/worker/src/worker-plan.ts", "utf8");
check("the selection is parsed from worker.email", plan.includes("parseEmailProvider(cfg?.worker?.email)"));
check("the config read carries the email section", plan.includes("email?: unknown"));
for (const value of ["cloudflare", "binding", "relay", "resend"]) {
  check(`the parser accepts ${value}`, plan.includes(`name === "${value}"`));
}

/* ── 7. Template content: nothing hidden, both parts agree ─────────────── */

const ORIGIN = "https://osler-trial.example.workers.dev";
const templates = {
  "password reset": { mail: email.passwordResetEmail(`${ORIGIN}/?reset=tok123&next=home`, "45 minutes"), link: `${ORIGIN}/?reset=tok123&next=home` },
  "sign-in code": { mail: email.loginCodeEmail("482913", "7 minutes"), link: null },
  "address changed": { mail: email.addressChangedEmail("new@school.edu"), link: null },
  "verify address": { mail: email.verifyEmail(`${ORIGIN}/?verify=abc123`, "45 minutes"), link: `${ORIGIN}/?verify=abc123` },
  "test email": { mail: email.testEmail(`${ORIGIN}/`), link: ORIGIN },
  "exam results": { mail: email.examResultsReleasedEmail(ORIGIN, "Anatomy <final> & review"), link: `${ORIGIN}/exams/` },
  "exam results, no title": { mail: email.examResultsReleasedEmail(ORIGIN, ""), link: `${ORIGIN}/exams/` },
};

const decode = (value) => value
  .replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">")
  .replaceAll("&middot;", "·").replaceAll("&amp;", "&");
const visibleText = (html) => decode(html.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
const HIDDEN = [/display\s*:\s*none/i, /visibility\s*:\s*hidden/i, /opacity\s*:\s*0(?![\d.])/i, /mso-hide/i, /font-size\s*:\s*[01]px/i, /max-height\s*:\s*0/i, /color\s*:\s*#(?:fff|ffffff)\b[^"]*background/i];

for (const [name, { mail, link }] of Object.entries(templates)) {
  for (const pattern of HIDDEN) {
    check(`${name}: no hidden text (${pattern})`, !pattern.test(mail.html), mail.html.match(pattern)?.[0]);
  }
  check(`${name}: no marketing slogan`, !mail.html.includes("Study smarter") && !mail.text.includes("Study smarter"));
  check(`${name}: says why the address received it, in both parts`,
    mail.text.includes("You are receiving this email because") && visibleText(mail.html).includes("You are receiving this email because"));
  // Every line of the text part is visible in the HTML part: neither part
  // hides content the other does not carry.
  const visible = visibleText(mail.html);
  for (const line of mail.text.split("\n").map((l) => l.trim()).filter(Boolean)) {
    if (line === "- Osler") continue;
    check(`${name}: text line is visible in the HTML part`, visible.includes(line), line);
  }
  const anchors = [...mail.html.matchAll(/<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g)]
    .map(([, href, label]) => ({ href: decode(href), label: decode(label) }));
  if (link) {
    check(`${name}: the text part carries the link`, mail.text.includes(link));
    check(`${name}: every link points at the same URL`, anchors.length > 0 && anchors.every((a) => a.href === link), JSON.stringify(anchors));
    check(`${name}: the plain link's text is the URL itself`, anchors.some((a) => a.label === a.href), JSON.stringify(anchors));
    check(`${name}: no displayed URL points somewhere else`,
      anchors.every((a) => !/^https?:\/\//.test(a.label) || a.label === a.href), JSON.stringify(anchors));
  } else {
    equal(`${name}: carries no link at all`, anchors.length, 0);
  }
}

/* The regressions this section exists for, named directly. */
const codeMail = templates["sign-in code"].mail;
equal("the sign-in code appears once in the HTML part, not in a hidden preheader",
  codeMail.html.split("482913").length - 1, 1);
equal("the sign-in code appears once in the text part", codeMail.text.split("482913").length - 1, 1);
check("the test email's text part carries the instance link", templates["test email"].mail.text.includes(ORIGIN));
const examMail = templates["exam results"].mail;
check("the exam text part names the exam", examMail.text.includes("Anatomy <final> & review"));
check("the exam text part mentions the review and where results live",
  examMail.text.includes("per-question review") && examMail.text.includes("Exams → My results"));
check("the exam title is escaped in the HTML part", !examMail.html.includes("Anatomy <final>"));
for (const name of ["password reset", "verify address"]) {
  const { mail } = templates[name];
  check(`${name}: the expiry label is the caller's, in both parts`,
    mail.text.includes("45 minutes") && visibleText(mail.html).includes("45 minutes") && !mail.text.includes("30 minutes"));
}
check("the sign-in expiry label is the caller's, in both parts",
  codeMail.text.includes("7 minutes") && visibleText(codeMail.html).includes("7 minutes"));

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("email provider: all checks passed");
