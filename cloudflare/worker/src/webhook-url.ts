/**
 * Which URLs a webhook may point at.
 *
 * Webhook delivery URLs are fetched by the Worker, so a stored hook pointing
 * at a loopback/private address becomes an SSRF primitive. Webhooks are
 * admin-created, but defense-in-depth: require HTTPS and reject internal
 * hostnames, RFC1918/link-local/reserved IP literals — in every textual
 * encoding (decimal/hex/octal integer forms like 2130706433 or 0x7f000001,
 * dotted variants, and IPv6-mapped IPv4).
 *
 * One module for both call sites — the admin save path and the dispatcher —
 * so a hook stored before a rule existed is re-vetted at fire time by the
 * same code that vets a new one, never a second copy that can drift.
 *
 * Addresses are parsed, not pattern-matched. `URL.hostname` returns an IPv6
 * literal WITH its brackets ("[::1]") and normalises an IPv4-mapped tail to
 * hex ("::ffff:127.0.0.1" arrives as "::ffff:7f00:1"), so prefix checks
 * against the bare text silently match nothing — which is how the IPv6 half
 * of this check used to accept loopback, link-local and ULA hooks.
 */

type Verdict = { ok: true } | { ok: false; reason: string };

/** The events a hook may subscribe to — one registry for the admin save
 *  path and the dispatcher, so a name the save path accepts is a name the
 *  dispatcher can fire (and vice versa). */
export const WEBHOOK_EVENTS = {
  USER_REGISTERED: "user.registered",
  CONTENT_PUBLISHED: "content.published",
  CONTENT_APPROVED: "content.approved",
  ACCOUNT_DELETED: "account.deleted",
} as const;
export const WEBHOOK_EVENT_NAMES: readonly string[] = Object.values(WEBHOOK_EVENTS);

/** A registration's `events` field: a JSON array string naming at least
 *  one known event, each once. Anything else is null — the caller
 *  refuses. An empty list used to save cleanly and never fire, an unknown
 *  name saved cleanly and never fired, and a duplicate was stored as
 *  asked; all three answered 201 for a hook that could not do what its
 *  registration said. */
export function parseWebhookEvents(raw: unknown): string[] | null {
  if (typeof raw !== "string") return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  if (!parsed.every((e) => typeof e === "string" && WEBHOOK_EVENT_NAMES.includes(e))) return null;
  if (new Set(parsed).size !== parsed.length) return null;
  return parsed as string[];
}

/** Exact subscription test for a stored row. The dispatcher's old
 *  `events LIKE '%<event>%'` was a substring match: a hook subscribed to
 *  "xuser.registered" or "user.registered.extra" received every
 *  user.registered payload. Parse and compare whole names; a malformed
 *  stored list subscribes to nothing. */
export function webhookSubscribes(storedEvents: unknown, event: string): boolean {
  if (typeof storedEvents !== "string") return false;
  try {
    const parsed: unknown = JSON.parse(storedEvents);
    return Array.isArray(parsed) && parsed.includes(event);
  } catch { return false; }
}

const PRIVATE: Verdict = { ok: false, reason: "Private or reserved webhook addresses are not allowed" };

/** True for an IPv4 address that is not a public unicast destination. */
function ipv4NotPublic(octets: number[]): boolean {
  const [a, b, c] = octets;
  return (
    a === 0 || // "this network"
    a === 10 || // RFC1918
    a === 127 || // loopback
    a >= 224 || // multicast + reserved, incl. 255.255.255.255
    (a === 100 && b >= 64 && b <= 127) || // CGNAT shared address space
    (a === 169 && b === 254) || // link-local
    (a === 172 && b >= 16 && b <= 31) || // RFC1918
    (a === 192 && b === 0 && c === 0) || // IETF protocol assignments
    (a === 192 && b === 0 && c === 2) || // TEST-NET-1
    (a === 192 && b === 168) || // RFC1918
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) // TEST-NET-3
  );
}

/** The eight 16-bit groups of an IPv6 literal (brackets already stripped),
 *  or null when it does not parse. A dotted tail counts as two groups. */
function ipv6Groups(host: string): number[] | null {
  let text = host;
  const zone = text.indexOf("%");
  if (zone >= 0) text = text.slice(0, zone);
  const dotted = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (dotted) {
    const octets = dotted.slice(1).map(Number);
    if (octets.some((o) => o > 255)) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    text = `${text.slice(0, dotted.index)}${hi}:${lo}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (!part) return [];
    const groups = part.split(":").map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
    return groups.some((g) => Number.isNaN(g)) ? null : groups;
  };
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  if (head.length + tail.length > 7) return null;
  return [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail];
}

/** True for an IPv6 address that is not a public unicast destination,
 *  including the transition forms that embed an IPv4 address. */
function ipv6NotPublic(groups: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const embedded = [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff];
  if (groups.every((g) => g === 0)) return true; // unspecified ::
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return true; // loopback ::1
  if ((g0 & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g0 & 0xfe00) === 0xfc00) return true; // unique-local fc00::/7
  if ((g0 & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation 2001:db8::/32
  // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d reach the
  // embedded address, so it is judged by the IPv4 rules.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) {
    return ipv4NotPublic(embedded);
  }
  // NAT64 well-known prefix 64:ff9b::/96 translates to the embedded IPv4,
  // and so does the local-use NAT64 prefix 64:ff9b:1::/48 (RFC 6052) -
  // checking only the well-known form left 64:ff9b:1::a9fe:a9fe, the
  // link-local metadata address in a translator's clothing, allowed.
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return ipv4NotPublic(embedded);
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
    return ipv4NotPublic(embedded);
  }
  // 6to4 2002::/16 embeds its relay IPv4 in the next two groups.
  if (g0 === 0x2002) return ipv4NotPublic([g1 >> 8, g1 & 0xff, g2 >> 8, g2 & 0xff]);
  // Teredo 2001:0000::/32 tunnels to an IPv4 the last groups encode XORed;
  // benchmarking 2001:0002::/48 and ORCHIDv2 2001:0020::/28 are special
  // registries inside global space, and 3fff::/20 is documentation. None is
  // a public destination a hook may name.
  if (g0 === 0x2001 && g1 === 0x0000) return true;
  if (g0 === 0x2001 && g1 === 0x0002) return true;
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0020) return true;
  if (g0 === 0x3fff && (g1 & 0xf000) === 0) return true;
  // Everything else must be global unicast, 2000::/3. A denylist of the
  // special ranges missed the ones nobody listed - site-local fec0::/10,
  // discard-only 100::/64, SRv6 SIDs 5f00::/16 - so the allowlist is the
  // rule and the transition forms above are its only exceptions.
  if ((g0 & 0xe000) !== 0x2000) return true;
  return false;
}

export function validWebhookUrl(raw: string): Verdict {
  if (raw.length > 2048) return { ok: false, reason: "Webhook URL is too long" };
  let url: URL;
  try { url = new URL(raw); } catch { return { ok: false, reason: "Webhook URL is invalid" }; }
  if (url.protocol !== "https:") return { ok: false, reason: "Webhook URL must use https" };
  // No credentials in the URL: they would be stored plaintext and
  // listed back to the owner, and https://expected@evil reads as the
  // expected host while delivering elsewhere. The HMAC signing
  // secret is the authentication (same rule as the AI gateway base).
  if (url.username || url.password) return { ok: false, reason: "Webhook URL must not carry credentials" };
  // A trailing dot is the same DNS name ("localhost." resolves exactly
  // where "localhost" does, and "printer.local." is still mDNS space), so
  // the name checks run on the undotted form or they check a spelling the
  // resolver never sees. IP literals arrive already normalised by the URL
  // parser, trailing dot included, so only names need this.
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return { ok: false, reason: "Localhost webhooks are not allowed" };
  // A bare label ("printer", "metadata", "intranet") is an intranet
  // name, not a public destination: it resolves through search
  // domains/mDNS wherever the fetcher sits, which is exactly the
  // internal space the suffix list below names. A public receiver
  // always carries a dot (or is an IP literal, judged below).
  if (!host.includes(".") && !host.includes(":")) {
    return { ok: false, reason: "Internal webhook hostnames are not allowed" };
  }
  for (const suffix of [".local", ".internal", ".lan", ".home", ".corp", ".intranet"]) {
    if (host.endsWith(suffix)) return { ok: false, reason: "Internal webhook hostnames are not allowed" };
  }
  // Reject any hostname that is purely digits/hex/dots — decimal ("2130706433"),
  // hex ("0x7f000001"), octal ("0177.0.0.1") and mixed-form IPv4 encodings all
  // slip past a dotted-quad regex and resolve to attacker-chosen addresses.
  // A legitimate webhook host always contains an alpha DNS label.
  const isDottedQuad = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
  if (!isDottedQuad && /^[0-9a-fx.:]+$/.test(host) && /\d/.test(host) && !host.includes(":")) {
    return { ok: false, reason: "Numeric IP encodings are not allowed; use a DNS name" };
  }
  if (host.startsWith("[") && host.endsWith("]")) {
    const groups = ipv6Groups(host.slice(1, -1));
    if (!groups) return { ok: false, reason: "Invalid webhook address" };
    return ipv6NotPublic(groups) ? PRIVATE : { ok: true };
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const octets = [Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4])];
    if (octets.some((o) => o > 255)) return { ok: false, reason: "Invalid webhook address" };
    if (ipv4NotPublic(octets)) return PRIVATE;
  }
  return { ok: true };
}

/** The AI gateway base a config may name. Student and instance API keys are
 *  sent to this host on every proxied call, so it gets the webhook rule
 *  (https, public address) plus no userinfo: `https://googleapis.com@evil`
 *  reads as the provider and delivers the key to the other host. */
export function validGatewayBaseUrl(raw: string): Verdict {
  let url: URL;
  try { url = new URL(raw); } catch { return { ok: false, reason: "AI gateway URL is invalid" }; }
  if (url.username || url.password) return { ok: false, reason: "AI gateway URL must not carry credentials" };
  // A base is origin + path only. A query or fragment would ride into
  // every constructed call (`<base>/models?x=1` / `<base>#frag/chat`),
  // letting a stored value smuggle parameters past the path the caller
  // believes it built, and a non-443 port aims a payer's key at a
  // service that is not the provider's https endpoint.
  if (url.search || url.hash) return { ok: false, reason: "AI gateway URL must not carry a query or fragment" };
  if (url.port && url.port !== "443") return { ok: false, reason: "AI gateway URL must use port 443" };
  const verdict = validWebhookUrl(raw);
  return verdict.ok ? verdict : { ok: false, reason: verdict.reason.replace("Webhook", "AI gateway") };
}

/** A gateway/custom-provider base in canonical form (origin + path, no
 *  trailing slash), or null when it is not a valid base. Two bases are
 *  the same destination only when these strings match: discovery
 *  compares the admin-typed base against the configured provider's
 *  base this way before a stored key may ride to it. */
export function normalizeGatewayBase(raw: string): string | null {
  if (!validGatewayBaseUrl(raw).ok) return null;
  const url = new URL(raw);
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/* ── Per-host delivery limit ──────────────────────────────────────────
 * Per-user buckets bound one account, but every account may point a
 * webhook at the same third-party host: N accounts (or one account's
 * 10 hooks x retries) could make the Worker hammer one victim host.
 * This isolate-local window caps deliveries per host across ALL
 * accounts and both dispatchers (plugin + admin). Approximate like
 * rate-limit.ts (per isolate), generous for a real receiver: a busy
 * n8n/Telegram relay sees a handful a minute, not sixty. A refused
 * delivery is deferred by the caller, never dropped. */
export const WEBHOOK_HOST_LIMIT_PER_MINUTE = 60;
const webhookHostWindows = new Map<string, { count: number; expiresAt: number }>();

/** Second-level suffixes under which the registrable domain is three
 *  labels (example.co.uk), and private suffixes under which each tenant
 *  is its own registrable domain (tenant.github.io). A curated subset of
 *  the public suffix list — the full list is megabytes — covering the
 *  common ccTLD shapes and the hosting suffixes a webhook receiver
 *  plausibly sits on. Missing an exotic suffix only means that domain's
 *  subdomains keep separate windows, the pre-existing behaviour. */
const THREE_LABEL_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "net.uk",
  "com.au", "net.au", "org.au", "edu.au", "gov.au",
  "com.eg", "edu.eg", "gov.eg", "net.eg", "org.eg",
  "com.br", "com.mx", "com.ar", "com.co", "com.pe", "com.ve", "com.cl",
  "co.jp", "co.kr", "com.cn", "com.tw", "com.hk", "com.sg", "com.my",
  "co.in", "com.pk", "com.bd", "com.lk", "com.np", "co.id", "co.th", "com.vn", "com.ph",
  "com.sa", "com.ae", "com.qa", "com.kw", "com.om", "com.bh", "com.jo", "com.lb", "com.ps", "com.iq", "com.ly", "com.tn", "com.dz", "com.ma", "com.sd", "com.ye",
  "com.ng", "com.gh", "com.ke", "co.za", "com.et",
  "com.tr", "com.ua", "com.pl", "com.ru", "co.il", "com.gr", "com.pt", "com.es", "co.nz", "com.fj",
  // Private suffixes: the tenant label is the registrable domain.
  "github.io", "gitlab.io", "appspot.com", "herokuapp.com", "netlify.app",
  "vercel.app", "workers.dev", "pages.dev", "r2.dev", "s3.amazonaws.com",
  "azurewebsites.net", "cloudfront.net", "firebaseapp.com", "web.app",
  "ngrok.io", "ngrok-free.app", "trycloudflare.com", "onrender.com",
  "fly.dev", "railway.app", "deno.dev", "supabase.co", "glitch.me", "replit.dev",
]);

/** The rate-limit key for a webhook host: its registrable domain.
 *  Keying the window by full hostname let one receiver be hammered past
 *  the cap by rotating subdomains (a1./a2./… all resolving to the same
 *  victim, or wildcard DNS on the attacker's own domain). IP literals
 *  key as themselves — there is no subdomain to rotate. */
export function webhookHostKey(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (!host || host.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return host;
  const labels = host.split(".").filter(Boolean);
  if (labels.length <= 2) return host;
  const lastTwo = labels.slice(-2).join(".");
  return THREE_LABEL_SUFFIXES.has(lastTwo) ? labels.slice(-3).join(".") : lastTwo;
}

export function webhookHostAllowed(
  hostname: string,
  at = Date.now(),
  limit: number = WEBHOOK_HOST_LIMIT_PER_MINUTE,
): boolean {
  const host = webhookHostKey(hostname);
  if (!host) return false;
  const current = webhookHostWindows.get(host);
  if (!current || current.expiresAt <= at) {
    // Bounded: hostnames are attacker-chosen, so the map must not grow
    // for the isolate's life. Expired windows go first, then oldest.
    if (webhookHostWindows.size >= 1024) {
      for (const [key, value] of webhookHostWindows) {
        if (value.expiresAt <= at) webhookHostWindows.delete(key);
      }
      while (webhookHostWindows.size >= 1024) {
        const oldest = webhookHostWindows.keys().next().value;
        if (oldest === undefined) break;
        webhookHostWindows.delete(oldest);
      }
    }
    webhookHostWindows.set(host, { count: 1, expiresAt: at + 60_000 });
    return true;
  }
  if (current.count >= limit) return false;
  current.count += 1;
  return true;
}
