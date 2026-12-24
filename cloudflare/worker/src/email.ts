// Designed, email-client-safe HTML templates for Osler's transactional emails.
// Rendered as table-based layouts with inline CSS only (Outlook/Gmail safe),
// delivered through one of four interchangeable providers. No images, no
// tracking pixels — text + brand colors only, so every template renders
// offline and unblocks nothing.
//
// Provider precedence (sendEmail / sendEmailBatch):
//   0. EMAIL_SEND + EMAIL_FROM — native Cloudflare Email Sending (paid,
//      transactional). No external key; sender domain must be onboarded.
//   1. EMAIL + EMAIL_WORKER_TOKEN — service binding to the same-account
//      relay Worker (the relay requires the shared token on every path, so a
//      binding without one is not a configured provider at all).
//   2. EMAIL_WORKER_URL + EMAIL_WORKER_TOKEN — the Gmail SMTP relay worker
//      (cloudflare/email-worker): mail goes out from a plain Gmail account
//      via SMTP, no custom domain or DNS records needed.
//   3. RESEND_API_KEY + EMAIL_FROM — the Resend API (branded domain sending).
//
// With no provider explicitly selected, every fully configured provider is a
// candidate in that order: a transient failure (network, timeout, 429, 5xx,
// or a credential the provider rejected) falls through to the next one, so
// configuring two providers is real redundancy instead of dead config. An
// explicit selection is still honoured alone — see resolveEmailProviders.
// Every provider fetch carries a timeout and, where the provider can dedupe
// (Resend's Idempotency-Key, the relay's idempotency cache), one retry.

export interface EmailEnv {
  /** Native Cloudflare Email Sending binding (paid, transactional). Highest
   *  precedence: no external API key or relay Worker required. The `from`
   *  address must use a domain onboarded to Email Sending. */
  EMAIL_SEND?: { send(message: { to: string; from: string; subject: string; text: string; html: string }): Promise<{ messageId: string }> };
  /** Optional Queue producer. When bound and enabled in config, batch sends
   *  are enqueued and delivered by the consumer instead of inline. */
  EMAIL_QUEUE?: Queue<{ kind: "email"; message: EmailMessage }>;
  /** Set by the queue consumer so a delivered job does not re-enqueue itself. */
  EMAIL_QUEUE_BYPASS?: boolean;
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  /** Gmail relay worker (cloudflare/email-worker) base URL. */
  EMAIL_WORKER_URL?: string;
  /** Shared bearer token the relay worker validates (its EMAIL_TOKEN). */
  EMAIL_WORKER_TOKEN?: string;
  /** Optional service binding to the relay worker (same-account deploys).
   *  Requests travel over Cloudflare's private network — never the public
   *  internet — and the binding cannot be created by another account. */
  EMAIL?: Fetcher;
  /** The provider an operator selected in the instance config
   *  (`worker.email.provider`), or absent/null for "whatever is configured".
   *  Absent is the default and reproduces the precedence this module has always
   *  used, so an instance that never sets it takes exactly the same path. */
  EMAIL_PROVIDER?: EmailProvider | string | null;
}

/** The four interchangeable delivery providers. */
export type EmailProvider = "cloudflare" | "binding" | "relay" | "resend";

/** Trim a config value; whitespace-only counts as unset. Secrets pasted into
 *  wrangler with a stray newline used to fail auth forever with no hint. */
function clean(value: string | undefined): string | undefined {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed || undefined;
}

/** Parse EMAIL_FROM into the bare address. Accepts "addr" and the display
 *  form "Name <addr>" (Resend accepts both; the Cloudflare binding wants the
 *  bare address, and a display name there broke every native send). Returns
 *  null for anything else, so a malformed From is "not configured" up front
 *  instead of a provider 4xx on every message. */
function fromAddress(env: EmailEnv): string | null {
  const raw = clean(env.EMAIL_FROM);
  if (!raw) return null;
  const match = /^(?:[^<>\r\n]+<)?([^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)>?$/.exec(raw);
  if (!match) return null;
  if (raw.includes("<") !== raw.endsWith(">")) return null;
  return match[1];
}

/** The relay base URL, validated: https only (http allowed for a loopback
 *  relay in local development), no userinfo, query or fragment — the bearer
 *  token rides on every request to this origin, so it must be exactly the
 *  operator's relay and nothing a redirect or a pasted URL can reroute. */
function relayBaseUrl(env: EmailEnv): string | null {
  const raw = clean(env.EMAIL_WORKER_URL);
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** Every provider that is fully configured, in precedence order. A provider
 *  counts only when everything it needs is present and well-formed: the
 *  relay binding needs the shared token the relay checks, Resend and the
 *  native binding need a parseable From, the relay URL must be a clean
 *  https origin. Half-configured providers are skipped, not attempted. */
function configuredProviders(env: EmailEnv): EmailProvider[] {
  const providers: EmailProvider[] = [];
  if (env.EMAIL_SEND && fromAddress(env)) providers.push("cloudflare");
  if (env.EMAIL && clean(env.EMAIL_WORKER_TOKEN)) providers.push("binding");
  if (relayBaseUrl(env) && clean(env.EMAIL_WORKER_TOKEN)) providers.push("relay");
  if (clean(env.RESEND_API_KEY) && fromAddress(env)) providers.push("resend");
  return providers;
}

/** The providers a send may try, in order.
 *
 *  With a selection, it is that provider and only that provider — a chosen
 *  provider that is not configured is a misconfiguration to report, not a
 *  reason to quietly send from a different address. With no selection (or a
 *  value that is not one of the four), it is every configured provider in
 *  precedence order, so a transient failure can fall through to the next. */
export function resolveEmailProviders(env: EmailEnv): EmailProvider[] {
  const chosen = typeof env.EMAIL_PROVIDER === "string" ? env.EMAIL_PROVIDER.trim().toLowerCase() : "";
  const configured = configuredProviders(env);
  if (chosen === "cloudflare" || chosen === "binding" || chosen === "relay" || chosen === "resend") {
    return configured.includes(chosen) ? [chosen] : [];
  }
  return configured;
}

/** Which provider would carry a message first, or null when none can. */
export function resolveEmailProvider(env: EmailEnv): EmailProvider | null {
  return resolveEmailProviders(env)[0] ?? null;
}

/** What a send is told when the selected provider is not configured. Read by a
 *  person, so it names the provider and says what to set, not which variable
 *  the code looked for. */
export const EMAIL_PROVIDER_UNCONFIGURED =
  "The email provider selected in this instance's config is not configured on the Worker. Set the provider's own settings, or unset worker.email.provider to use whatever is configured.";

/** True when at least one delivery provider is fully configured. The auth
 *  endpoints gate their email branches on this instead of poking at
 *  individual provider vars. Selection-aware: a selected-but-unconfigured
 *  provider is not ready even when another provider could send. */
export function emailProviderReady(env: EmailEnv): boolean {
  return resolveEmailProvider(env) !== null;
}

export function emailProviderName(env: EmailEnv): EmailProvider | "none" {
  // The health endpoint and the test-email screen report what would carry a
  // message. Nothing configured used to answer "resend", which sent operators
  // debugging a provider they never set up; "none" says what is true.
  return resolveEmailProvider(env) ?? "none";
}

export interface RenderedEmail {
  html: string;
  text: string;
}

const BRAND_NAVY = "#1E2A52";
const BODY_BG = "#F2F4F8";
const TEXT = "#1F2937";
const MUTED = "#4B5563";
const FAINT = "#6B7280";
const CODE = "#9CA3AF";
const DIVIDER = "#E5E7EB";
const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

interface ShellOptions {
  preheader: string;
  heading: string;
  bodyHtml: string;
  /** Omitted by the code mail, which has nothing to click. */
  buttonLabel?: string;
  buttonUrl?: string;
  /** A one-time code, rendered large enough to read off a phone screen. */
  code?: string;
  noteHtml: string;
}

function renderShell({ preheader, heading, bodyHtml, buttonLabel, buttonUrl, code, noteHtml }: ShellOptions): string {
  return `<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:0;background:${BODY_BG};font-family:${FONT};">
  <span style="display:none!important;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;">${preheader}</span>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${BODY_BG};">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;">
          <tr>
            <td style="background:${BRAND_NAVY};border-radius:16px 16px 0 0;padding:28px 32px 24px;">
              <span style="font-size:22px;font-weight:700;color:#FFFFFF;letter-spacing:0.5px;">Osler</span>
              <span style="font-size:11px;color:${CODE};margin-left:10px;letter-spacing:1.5px;text-transform:uppercase;">Medical study companion</span>
            </td>
          </tr>
          <tr>
            <td style="background:#FFFFFF;padding:32px 32px 8px;">
              <h1 style="margin:0 0 12px;font-size:22px;line-height:1.3;color:${TEXT};font-weight:700;">${heading}</h1>
              ${bodyHtml}
              ${code
                ? `<div style="margin:0 0 24px;padding:18px 12px;border-radius:10px;background:${BODY_BG};border:1px solid ${DIVIDER};text-align:center;"><span style="font-family:'SF Mono',SFMono-Regular,Menlo,Consolas,monospace;font-size:34px;font-weight:700;letter-spacing:10px;color:${TEXT};">${code}</span></div>`
                : buttonLabel && buttonUrl
                ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">
                <tr>
                  <td style="border-radius:8px;background:${BRAND_NAVY};">
                    <a href="${buttonUrl}" style="display:inline-block;padding:13px 32px;font-size:15px;font-weight:600;color:#FFFFFF;text-decoration:none;border-radius:8px;">${buttonLabel}</a>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 24px;font-size:13px;line-height:1.6;color:${FAINT};">If the button does not work, copy and paste this link into your browser:<br/><a href="${buttonUrl}" style="color:${BRAND_NAVY};word-break:break-all;">${buttonUrl}</a></p>`
                : ""}
              <hr style="border:none;border-top:1px solid ${DIVIDER};margin:0 0 20px;"/>
              ${noteHtml}
            </td>
          </tr>
          <tr>
            <td style="background:#FFFFFF;border-radius:0 0 16px 16px;padding:4px 32px 28px;">
              <p style="margin:0;font-size:12px;line-height:1.6;color:${CODE};">Osler &middot; Study smarter, not harder</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export function passwordResetEmail(link: string, expiresInLabel = "30 minutes"): RenderedEmail {
  const html = renderShell({
    preheader: "Reset your Osler password — the link expires in 30 minutes.",
    heading: "Reset your password",
    bodyHtml: `<p style="margin:0 0 24px;font-size:15px;line-height:1.6;color:${MUTED};">We received a request to reset the password for your Osler account. Use the button below to choose a new password.</p>`,
    buttonLabel: "Reset password",
    buttonUrl: link,
    noteHtml: `<p style="margin:0;font-size:13px;line-height:1.6;color:${FAINT};">This link expires in <strong style="color:${TEXT};">${expiresInLabel}</strong> and can only be used once. If you did not request a password reset, you can safely ignore this email — your password will not be changed.</p>`,
  });
  const text = [
    "Reset your Osler password",
    "",
    "We received a request to reset the password for your Osler account. Use the link below within 30 minutes to choose a new password:",
    "",
    link,
    "",
    "This link can only be used once. If you did not request a password reset, you can safely ignore this email — your password will not be changed.",
    "",
    "- Osler",
  ].join("\n");
  return { html, text };
}

/**
 * The sign-in code.
 *
 * Deliberately no link: the point of a code is that the tab which needs the
 * session is the one doing the typing, and a link would sign in whichever
 * device opened the mail. It also keeps a bearer out of a URL entirely.
 */
export function loginCodeEmail(code: string, expiresInLabel = "10 minutes"): RenderedEmail {
  const html = renderShell({
    preheader: `Your Osler sign-in code: ${code}`,
    heading: "Your sign-in code",
    bodyHtml: `<p style="margin:0 0 8px;font-size:15px;line-height:1.6;color:${MUTED};">Type this code into the Osler tab you are signing in on:</p>`,
    code,
    noteHtml: `<p style="margin:0;font-size:13px;line-height:1.6;color:${FAINT};">The code works once and expires in <strong style="color:${TEXT};">${expiresInLabel}</strong>. If you did not try to sign in, you can ignore this email — the code is useless without access to this inbox, and your password still works.</p>`,
  });
  const text = [
    "Your Osler sign-in code",
    "",
    code,
    "",
    `Type it into the Osler tab you are signing in on. It works once and expires in ${expiresInLabel}.`,
    "",
    "If you did not try to sign in, you can ignore this email — the code is useless without access to this inbox, and your password still works.",
    "",
    "- Osler",
  ].join("\n");
  return { html, text };
}

/**
 * Sent to the OLD address after the address on an account changes.
 *
 * This is the only warning the previous owner gets. If the change was not
 * theirs, the new address is not one they can reset from, so the mail tells
 * them who to contact instead of pointing at a form they can no longer use.
 */
export function addressChangedEmail(newAddress: string): RenderedEmail {
  const shown = newAddress || "a new address";
  const html = renderShell({
    preheader: "The email address on your Osler account was changed.",
    heading: "Your email address was changed",
    bodyHtml: `<p style="margin:0 0 24px;font-size:15px;line-height:1.6;color:${MUTED};">The email address on your Osler account was changed to <strong style="color:${TEXT};">${escapeHtml(shown)}</strong>, and every other device signed in to the account was signed out.</p>`,
    noteHtml: `<p style="margin:0;font-size:13px;line-height:1.6;color:${FAINT};">If you made this change, there is nothing to do. If you did not, someone else had access to your account: contact whoever runs your Osler instance straight away so they can restore the address and reset the password.</p>`,
  });
  const text = [
    "Your Osler email address was changed",
    "",
    `The email address on your account was changed to ${shown}, and every other device signed in to the account was signed out.`,
    "",
    "If you made this change, there is nothing to do. If you did not, someone else had access to your account: contact whoever runs your Osler instance straight away so they can restore the address and reset the password.",
    "",
    "- Osler",
  ].join("\n");
  return { html, text };
}

export function verifyEmail(link: string, expiresInLabel = "30 minutes"): RenderedEmail {
  const html = renderShell({
    preheader: "Confirm your email address for your Osler account.",
    heading: "Confirm your email address",
    bodyHtml: `<p style="margin:0 0 24px;font-size:15px;line-height:1.6;color:${MUTED};">You created an Osler account with this email address. Confirm it below so you can receive exam results and account notifications.</p>`,
    buttonLabel: "Confirm email",
    buttonUrl: link,
    noteHtml: `<p style="margin:0;font-size:13px;line-height:1.6;color:${FAINT};">This link expires in <strong style="color:${TEXT};">${expiresInLabel}</strong> and can only be used once. If you did not create an Osler account, you can safely ignore this email.</p>`,
  });
  const text = [
    "Confirm your email address",
    "",
    "You created an Osler account with this email address. Use the link below within 30 minutes to confirm it:",
    "",
    link,
    "",
    "This link can only be used once. If you did not create an Osler account, you can safely ignore this email.",
    "",
    "- Osler",
  ].join("\n");
  return { html, text };
}

/** Branded test email for the admin Email page ("Send test email").
 *  Links back to the instance origin — never a placeholder host. */
export function testEmail(appOrigin: string): RenderedEmail {
  const home = appOrigin.replace(/\/$/, "");
  const html = renderShell({
    preheader: "This is a test email from your Osler instance.",
    heading: "Email is working",
    bodyHtml: `<p style="margin:0 0 24px;font-size:15px;line-height:1.6;color:${MUTED};">This is a test email sent from your Osler instance's admin panel. If you are reading this in your inbox, transactional email (password resets, address verification) is delivered correctly.</p>`,
    buttonLabel: "Open Osler",
    buttonUrl: home,
    noteHtml: `<p style="margin:0;font-size:13px;line-height:1.6;color:${FAINT};">You received this because an administrator used the "Send test email" action.</p>`,
  });
  const text = [
    "Osler test email",
    "",
    "This is a test email sent from your Osler instance's admin panel. Transactional email is delivered correctly.",
    "",
    "- Osler",
  ].join("\n");
  return { html, text };
}

/** Exam results released — sent to every participant (with a verified
 *  address) when an admin releases grades, or when the scheduled release
 *  instant passes. Score details are kept out of the email body on purpose
 *  (inboxes get forwarded); the button deep-links to the student's own
 *  results page behind their session. */
export function examResultsReleasedEmail(appOrigin: string, examTitle: string): RenderedEmail {
  const resultsUrl = `${appOrigin.replace(/\/$/, "")}/exams/`;
  const heading = examTitle ? `Results are out: ${escapeHtml(examTitle)}` : "Your exam results are out";
  const html = renderShell({
    preheader: "Your exam results have been released — open Osler to see your score and review.",
    heading,
    bodyHtml: `<p style="margin:0 0 24px;font-size:15px;line-height:1.6;color:${MUTED};">Your attempt on <strong style="color:${TEXT};">${escapeHtml(examTitle)}</strong> has been graded and released. Open Osler to see your score and, when your teacher allowed it, the per-question review with explanations.</p>`,
    buttonLabel: "View my results",
    buttonUrl: resultsUrl,
    noteHtml: `<p style="margin:0;font-size:13px;line-height:1.6;color:${FAINT};">You can also find all of your released exam results under <strong style="color:${TEXT};">Exams → My results</strong> in the app.</p>`,
  });
  const text = [
    examTitle ? `Results are out: ${examTitle}` : "Your exam results are out",
    "",
    "Your attempt has been graded and released. Open the link below to see your score:",
    "",
    resultsUrl,
    "",
    "- Osler",
  ].join("\n");
  return { html, text };
}

/** Minimal HTML escaping for user-authored exam titles. */
function escapeHtml(value: string): string {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/* ── Delivery: timeouts, one idempotent retry, provider fallback ──────────
 *
 * A hung provider used to hang the auth request that triggered the mail
 * (login code, password reset) until the platform killed it, and a transient
 * 429/5xx was final. Now every fetch carries an AbortSignal timeout, the
 * providers that can dedupe get exactly one retry under the same
 * Idempotency-Key, and in auto mode a transient failure falls through to the
 * next configured provider. A definitive rejection (400/422 — the message
 * itself is wrong) never falls through: the next provider would reject it
 * too, and trying only spends quota.
 */

/** One transactional message must not hold an auth request hostage. */
const SINGLE_SEND_TIMEOUT_MS = 10_000;
/** A Resend batch call is one API request; 30s is generous. */
const RESEND_BATCH_TIMEOUT_MS = 30_000;
/** A relay batch is up to 50 sequential SMTP transactions on one session;
 *  at ~2s a message that is 100s of legitimate work, so the ceiling sits
 *  above it — it exists to bound a wedged session, not to rush Gmail. */
const RELAY_BATCH_TIMEOUT_MS = 120_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** How long to wait before the one retry: the provider's Retry-After when it
 *  sends one (capped, so a login code is never parked for a minute), else a
 *  short fixed pause. */
function retryDelayMs(res: Response | null): number {
  const header = res?.headers.get("retry-after");
  const seconds = header ? Number(header) : NaN;
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 2_000);
  return 400;
}

/** Statuses worth one retry under the same idempotency key. Relay 429 is
 *  excluded: it is the relay's own per-recipient/global limiter, and an
 *  immediate retry only spends the same budget again. */
function retryableStatus(provider: EmailProvider, status: number): boolean {
  if (status >= 500) return true;
  return provider === "resend" && status === 429;
}

/** Statuses where another configured provider might succeed: transient
 *  faults, rate limits, and credentials this provider rejected (the next
 *  provider has its own). Other 4xx mean the message is wrong. */
function fallbackStatus(status: number): boolean {
  return status >= 500 || status === 401 || status === 403 || status === 408 || status === 429;
}

/** Run one provider request with a single retry on a transient failure.
 *  The request factory is called fresh per attempt (a consumed body cannot
 *  be replayed); the idempotency key inside it stays the same. */
async function fetchWithRetry(
  provider: EmailProvider,
  makeRequest: () => Promise<Response>,
): Promise<Response> {
  let res: Response | null = null;
  try {
    res = await makeRequest();
    if (!retryableStatus(provider, res.status)) return res;
  } catch (error) {
    await sleep(retryDelayMs(null));
    return makeRequest();
  }
  const delay = retryDelayMs(res);
  await res.body?.cancel().catch(() => {});
  await sleep(delay);
  return makeRequest();
}

/** The provider's own error detail for email_log, truncated and with any of
 *  this Worker's secrets scrubbed out. "HTTP 403" alone sent operators
 *  guessing between a bad key, an unverified domain and a quota. */
async function errorDetail(env: EmailEnv, res: Response): Promise<string> {
  let detail = `HTTP ${res.status}`;
  try {
    const text = (await res.clone().text()).trim();
    if (text) detail = `${detail}: ${text}`;
  } catch {
    /* body already consumed or unreadable — the status still logs */
  }
  for (const secret of [clean(env.RESEND_API_KEY), clean(env.EMAIL_WORKER_TOKEN)]) {
    if (secret) detail = detail.split(secret).join("[redacted]");
  }
  return detail.slice(0, 300);
}

export async function sendEmail(
  env: EmailEnv,
  db: D1Database | null,
  opts: { to: string; subject: string; text: string; html: string; idempotencyKey?: string },
): Promise<Response> {
  try {
    const { res, provider } = await deliver(env, opts);
    await logDelivery(db, provider, opts, res.ok ? "sent" : "failed", res.ok ? null : await errorDetail(env, res));
    return res;
  } catch (error) {
    await logDelivery(db, emailProviderName(env), opts, "failed", String(error).slice(0, 300));
    throw error;
  }
}

/* ── Batch sending (exam release fan-out and other multi-recipient mail) ── */

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  /** Set when the message is enqueued, so a queue retry of a job whose first
   *  attempt actually delivered is deduped by the relay instead of mailing
   *  the student twice. Absent for inline sends (a fresh key per chunk). */
  idempotencyKey?: string;
}

/** What a batch send did, so the queue consumer can retry exactly the jobs
 *  that failed instead of acking them into oblivion or replaying the lot. */
export interface EmailBatchResult {
  sent: number;
  queued: number;
  failed: EmailMessage[];
}

/** Max messages per relay /batch call (one SMTP session) and per Resend
 *  batch API call. Kept in sync with the relay worker's MAX_BATCH. */
const RELAY_BATCH_SIZE = 50;
const RESEND_BATCH_SIZE = 100;

interface BatchOutcome {
  status: "sent" | "failed";
  error: string | null;
  provider: EmailProvider | "none";
  /** Another configured provider might still deliver this message. */
  retryable: boolean;
}

/** Per-message relay outcome, in the exact order of the submitted chunk. */
interface RelayBatchOutcome {
  results?: Array<{ to?: unknown; sent?: unknown; error?: unknown }>;
}

/**
 * Send many same-template transactional emails as efficiently as the
 * provider allows — built for exam-release fan-out. Workers Free caps a
 * request at ~50 subrequests, and the previous one-fetch-per-recipient loop
 * would silently die past ~50 students; batching collapses the fan-out to
 * one subrequest per 50 relay messages (each relay call sends its whole
 * chunk over ONE SMTP session) or per 100 Resend messages (one batch API
 * call). Identical copies in one batch are sent once. In auto mode, the
 * messages one provider fails transiently are retried through the next
 * configured provider — only those, never the whole chunk. Every message is
 * logged to email_log individually under the provider that carried it.
 * Never throws; the result names the messages that failed.
 */
export async function sendEmailBatch(env: EmailEnv, db: D1Database | null, messages: EmailMessage[]): Promise<EmailBatchResult> {
  // Identical mail to the same address in one fan-out is a duplicate, not a
  // second intent: sending it again spends Gmail/Resend quota and trips the
  // relay's per-recipient limiter. Queued jobs carry distinct idempotency
  // keys and are never deduped away — each job must report its own outcome.
  const seen = new Set<string>();
  const unique = messages.filter((m) => {
    const key = m.idempotencyKey ?? `${m.to.toLowerCase()}\n${m.subject}\n${m.text}\n${m.html}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (unique.length === 0) return { sent: 0, queued: 0, failed: [] };

  const providers = resolveEmailProviders(env);
  if (providers.length === 0) {
    // A batch with no usable provider used to vanish silently. Log every
    // message as failed so the admin Email page shows the loss, and report
    // them so a queue consumer retries instead of acking.
    const outcomes: BatchOutcome[] = unique.map(() => ({
      status: "failed", error: EMAIL_PROVIDER_UNCONFIGURED, provider: "none", retryable: false,
    }));
    await logDeliveryBatch(db, unique, outcomes);
    return { sent: 0, queued: 0, failed: unique };
  }

  // Optional async path: enqueue and return. enqueueEmails is imported lazily
  // to keep email.ts free of config/R2 dependencies on the free path. It
  // reports how many actually landed in the queue; only the remainder is
  // delivered inline, so a partial enqueue never mails anyone twice.
  let pending = unique;
  let queued = 0;
  if (!env.EMAIL_QUEUE_BYPASS && env.EMAIL_QUEUE && unique.length > 1) {
    try {
      const { enqueueEmails } = await import("./queue");
      queued = await enqueueEmails(env, unique);
      pending = unique.slice(queued);
    } catch {
      queued = 0;
      pending = unique;
    }
    if (pending.length === 0) return { sent: 0, queued, failed: [] };
  }

  const outcomes = new Map<EmailMessage, BatchOutcome>();
  let remaining = pending;
  for (const provider of providers) {
    if (remaining.length === 0) break;
    const results = await sendBatchVia(provider, env, remaining);
    const next: EmailMessage[] = [];
    remaining.forEach((message, idx) => {
      outcomes.set(message, results[idx]);
      if (results[idx].status === "failed" && results[idx].retryable) next.push(message);
    });
    remaining = next;
  }

  const finalOutcomes = pending.map((m) => outcomes.get(m)!);
  await logDeliveryBatch(db, pending, finalOutcomes);
  return {
    sent: finalOutcomes.filter((o) => o.status === "sent").length,
    queued,
    failed: pending.filter((_, idx) => finalOutcomes[idx].status === "failed"),
  };
}

/** One provider's attempt at a set of messages. Never throws: every message
 *  comes back with an outcome, in input order. */
async function sendBatchVia(provider: EmailProvider, env: EmailEnv, messages: EmailMessage[]): Promise<BatchOutcome[]> {
  const failed = (error: string, retryable: boolean): BatchOutcome => ({ status: "failed", error, provider, retryable });
  const sent: BatchOutcome = { status: "sent", error: null, provider, retryable: false };
  const outcomes: BatchOutcome[] = new Array(messages.length);

  if (provider === "cloudflare") {
    // Native Email Sending has no batch endpoint: one binding call per
    // message, 25 in flight at a time.
    for (let i = 0; i < messages.length; i += 25) {
      const chunk = messages.slice(i, i + 25);
      await Promise.all(chunk.map(async (m, j) => {
        try {
          await env.EMAIL_SEND!.send({ to: m.to, from: fromAddress(env)!, subject: m.subject, text: m.text, html: m.html });
          outcomes[i + j] = sent;
        } catch (e: any) {
          const code = typeof e?.code === "string" ? `${e.code}: ` : "";
          outcomes[i + j] = failed(`${code}${String(e?.message ?? e)}`.slice(0, 300), true);
        }
      }));
    }
    return outcomes;
  }

  if (provider === "binding" || provider === "relay") {
    const base = relayBaseUrl(env);
    for (let i = 0; i < messages.length; i += RELAY_BATCH_SIZE) {
      const chunk = messages.slice(i, i + RELAY_BATCH_SIZE);
      try {
        const headers = {
          "content-type": "application/json",
          authorization: `Bearer ${clean(env.EMAIL_WORKER_TOKEN)}`,
          "idempotency-key": chunk[0].idempotencyKey ?? crypto.randomUUID(),
        };
        const body = JSON.stringify({ messages: chunk });
        const init = { method: "POST", headers, body, redirect: "manual" as const, signal: AbortSignal.timeout(RELAY_BATCH_TIMEOUT_MS) };
        const res = provider === "binding"
          ? await env.EMAIL!.fetch("https://osler-email/batch", init)
          : await fetch(`${base}/batch`, init);
        let results: RelayBatchOutcome["results"];
        if (res.ok) results = ((await res.json().catch(() => null)) as RelayBatchOutcome | null)?.results;
        const detail = res.ok ? null : await errorDetail(env, res);
        chunk.forEach((_, j) => {
          const item = results?.[j];
          if (item) {
            const error = typeof item.error === "string" ? item.error.slice(0, 300) : null;
            // "invalid fields" / "message too large" fail everywhere; a rate
            // limit or an SMTP fault is this provider's problem, so another
            // configured provider still gets its chance.
            const retryable = error !== "invalid fields" && error !== "message too large";
            outcomes[i + j] = item.sent === true ? sent : failed(error ?? "relay rejected the message", retryable);
          } else {
            outcomes[i + j] = res.ok ? sent : failed(detail!, fallbackStatus(res.status));
          }
        });
      } catch (error) {
        chunk.forEach((_, j) => { outcomes[i + j] = failed(String(error).slice(0, 300), true); });
      }
    }
    return outcomes;
  }

  // Resend batch API: up to 100 messages per call, one idempotent retry on
  // a transient failure.
  for (let i = 0; i < messages.length; i += RESEND_BATCH_SIZE) {
    const chunk = messages.slice(i, i + RESEND_BATCH_SIZE);
    const idempotencyKey = chunk[0].idempotencyKey ?? crypto.randomUUID();
    try {
      const res = await fetchWithRetry("resend", () => fetch("https://api.resend.com/emails/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${clean(env.RESEND_API_KEY)}`,
          "content-type": "application/json",
          "idempotency-key": idempotencyKey,
        },
        body: JSON.stringify(chunk.map((m) => ({ from: clean(env.EMAIL_FROM), to: [m.to], subject: m.subject, text: m.text, html: m.html }))),
        redirect: "manual",
        signal: AbortSignal.timeout(RESEND_BATCH_TIMEOUT_MS),
      }));
      const detail = res.ok ? null : await errorDetail(env, res);
      chunk.forEach((_, j) => { outcomes[i + j] = res.ok ? sent : failed(detail!, fallbackStatus(res.status)); });
    } catch (error) {
      chunk.forEach((_, j) => { outcomes[i + j] = failed(String(error).slice(0, 300), true); });
    }
  }
  return outcomes;
}

/** email_log rows for a batch, written as D1 batches of 50. The provider on
 *  each row is the one that actually carried (or last failed) that message. */
async function logDeliveryBatch(db: D1Database | null, messages: EmailMessage[], outcomes: BatchOutcome[]): Promise<void> {
  if (!db || messages.length === 0) return;
  const t = Date.now();
  for (let i = 0; i < messages.length; i += 50) {
    try {
      await db.batch(
        messages.slice(i, i + 50).map((m, j) => {
          const outcome = outcomes[i + j];
          return db
            .prepare("INSERT INTO email_log (id, to_address, subject, provider, status, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
            .bind(crypto.randomUUID(), m.to, m.subject, outcome.provider, outcome.status, outcome.error, t);
        }),
      );
    } catch {
      /* logging must never break the send path */
    }
  }
}

/** Try each candidate provider in order. An explicit selection yields a
 *  single candidate, so it can never be routed around; auto mode falls
 *  through on transient failures only. */
async function deliver(
  env: EmailEnv,
  opts: { to: string; subject: string; text: string; html: string; idempotencyKey?: string },
): Promise<{ res: Response; provider: EmailProvider | "none" }> {
  const providers = resolveEmailProviders(env);
  if (providers.length === 0) {
    return {
      provider: "none",
      res: new Response(JSON.stringify({ error: EMAIL_PROVIDER_UNCONFIGURED, code: "email_provider_unconfigured" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      }),
    };
  }
  const idempotencyKey = opts.idempotencyKey ?? crypto.randomUUID();
  let lastRes: { res: Response; provider: EmailProvider } | null = null;
  let lastError: unknown = null;
  for (const provider of providers) {
    try {
      const res = await deliverOne(provider, env, opts, idempotencyKey);
      if (res.ok || !fallbackStatus(res.status)) return { res, provider };
      lastRes = { res, provider };
    } catch (error) {
      lastError = error;
    }
  }
  if (lastRes) return lastRes;
  throw lastError ?? new Error("email delivery failed");
}

async function deliverOne(
  provider: EmailProvider,
  env: EmailEnv,
  opts: { to: string; subject: string; text: string; html: string },
  idempotencyKey: string,
): Promise<Response> {
  const body = JSON.stringify({ to: opts.to, subject: opts.subject, text: opts.text, html: opts.html });
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${clean(env.EMAIL_WORKER_TOKEN) ?? ""}`,
    "idempotency-key": idempotencyKey,
  };
  const init = { method: "POST", headers, body, redirect: "manual" as const, signal: AbortSignal.timeout(SINGLE_SEND_TIMEOUT_MS) };

  // 0. Native Email Sending — no external API key, one binding call. No
  //    retry: the binding has no idempotency key, so a retry after an
  //    ambiguous failure could mail twice.
  if (provider === "cloudflare") {
    try {
      const result = await env.EMAIL_SEND!.send({ to: opts.to, from: fromAddress(env)!, subject: opts.subject, text: opts.text, html: opts.html });
      return new Response(JSON.stringify({ id: result.messageId }), { status: 200, headers: { "content-type": "application/json" } });
    } catch (e: any) {
      // Email Sending throws Errors carrying a `code` (E_SENDER_DOMAIN_NOT_CONFIGURED,
      // E_RECIPIENT_PLAN_RESTRICTED, E_EMAIL_SENDING_NOT_READY, ...). The code is
      // the only part an operator can act on, and it is what email_log keeps:
      // a bare message string would leave "it failed" with no next step.
      const code = typeof e?.code === "string" ? e.code : "";
      const detail = [code, e?.message ?? "send failed"].filter(Boolean).join(": ");
      return new Response(JSON.stringify({ error: detail, ...(code ? { code } : {}) }), { status: 500, headers: { "content-type": "application/json" } });
    }
  }

  // 1. Service binding (preferred): traffic rides Cloudflare's private
  //    network and can only originate from a Worker on the SAME account —
  //    no public internet hop, and the relay's URL never needs to exist.
  if (provider === "binding") {
    return fetchWithRetry(provider, () => env.EMAIL!.fetch("https://osler-email/send", {
      ...init,
      signal: AbortSignal.timeout(SINGLE_SEND_TIMEOUT_MS),
    }));
  }

  // 2. Relay worker over the public internet (cross-account / URL mode).
  //    redirect: "manual" — the bearer token must never follow a redirect
  //    to some other origin.
  if (provider === "relay") {
    return fetchWithRetry(provider, () => fetch(`${relayBaseUrl(env)}/send`, {
      ...init,
      signal: AbortSignal.timeout(SINGLE_SEND_TIMEOUT_MS),
    }));
  }

  // 3. Resend (branded domain sending).
  return fetchWithRetry(provider, () => fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      authorization: `Bearer ${clean(env.RESEND_API_KEY)}`,
      "content-type": "application/json",
      "idempotency-key": idempotencyKey,
    },
    body: JSON.stringify({ from: clean(env.EMAIL_FROM), to: [opts.to], subject: opts.subject, text: opts.text, html: opts.html }),
    redirect: "manual",
    signal: AbortSignal.timeout(SINGLE_SEND_TIMEOUT_MS),
  }));
}

/** Best-effort delivery log for the admin Email page. Never throws — a
 *  logging failure must not break (or duplicate-fail) the send itself.
 *  Bodies and links are deliberately NOT stored: reset links are
 *  bearer-equivalent secrets, and the log only needs accountability. */
async function logDelivery(
  db: D1Database | null,
  provider: EmailProvider | "none",
  opts: { to: string; subject: string },
  status: "sent" | "failed",
  error: string | null,
): Promise<void> {
  if (!db) return;
  try {
    await db
      .prepare("INSERT INTO email_log (id, to_address, subject, provider, status, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), opts.to, opts.subject, provider, status, error, Date.now())
      .run();
  } catch {
    /* ignore */
  }
}
