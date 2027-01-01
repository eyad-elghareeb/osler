// Rate-limit budgets, and the bucket type derived from them.
//
// The table is the single source of truth: `RateLimitBucket` is
// `keyof typeof RATE_LIMIT_MAX`, so a call site that names a bucket which is
// not declared here fails to compile instead of silently running on the
// 60/min fallback. That fallback is what let "mcp-token" (hyphen) spend a
// budget the table declared as "mcp_token" for months: the declared 240 never
// applied and nothing said so.
//
// Keys are namespaced by shape:
//   ip:*       per-IP ceilings (a shared NAT is one IP)
//   <route>    per-IP budget for that route family
//   <route>_user / _ip   the per-user and per-IP halves of a two-key check
// A bucket is either spent with rateLimit(ip, bucket) or
// rateLimitUser(userId, bucket); both increment the shared ip:global entry.

/**
 * Start of the fixed window containing `t`.
 *
 * Fixed windows, not sliding: the in-memory limiter and the shared counter in
 * rate-window.ts must agree on where a window begins, or a caller refused at
 * the end of one window would be refused again in the next one, where the
 * local map has already given them a fresh allowance.
 */
export function windowStart(t: number, windowMs: number): number {
  return Math.floor(t / windowMs) * windowMs;
}

export const RATE_LIMIT_MAX = {
  "auth:login": 12,
  "auth:register": 6,
  "auth:reset": 6,
  // Sign-in by a one-time code. The request half SENDS MAIL, so it is sized
  // like the reset request (6/min): the ceiling that matters there is "do not
  // let one client turn this into a mail cannon", and the per-account cooldown
  // in D1 already caps what one address can be sent. The verify half is
  // roomier because a lecture hall behind one NAT signs in together, and the
  // thing that stops guessing is the five-attempt cap on the code itself, not
  // this bucket.
  "auth:code:request": 6,
  "auth:code": 30,
  "auth:google:start": 10,
  "auth:google:consume": 12,
  "auth:refresh": 30,
  // Public "request access" submissions on a private instance. One person
  // writes one request; the ceiling stops a form loop from filling an admin's
  // queue. Turnstile gates it too when the instance has it on.
  "access:request": 6,
  // PDF text extraction on the student path (POST /v1/pdf/text). Each call is
  // one unpdf parse of up to 20 MB, so the ceiling is sized for an admin
  // importing a batch of papers, not for a loop.
  "pdf:text": 30,
  // The per-USER half of the same ceiling. pdf:text alone is per-IP, so
  // one account rotating addresses could run unbounded 20 MB parses.
  // Same number, keyed on the account that asked for the parse.
  "pdf:text_user": 30,
  "guest": 12,
  // Guest CONTENT credentials (POST /v1/guest/token). Separate from `guest`
  // because that bucket is the bot-check path (12/min) and this one is a
  // one-per-device-per-day mint: a classroom NAT opening the app at 9am is a
  // burst of 50 mints from one IP, and 12/min would 401 the back half of the
  // room. Minting writes no row and costs one HMAC, so the ceiling is sized
  // to stop a mint loop, not to ration normal use; Turnstile (when enabled)
  // remains the real gate.
  "guest:token": 120,
  // Short media tokens (POST /v1/media/token). One mint per open tab every ~12
  // minutes, so normal use is tiny; the ceiling exists to stop a mint loop. It
  // is deliberately roomier than `guest:token` because a lecture hall behind
  // one NAT refreshes every open tab at roughly the same time, and a mint
  // writes no row and costs one HMAC.
  "media:token": 600,
  // Per-IP ceiling across every bucket. This is a CRIME backstop, not a
  // capacity control: it exists so one client cannot fan out across all
  // buckets at once and bypass each individual limit. Sized for the shared-NAT
  // case — a university or hospital where an entire 200-student cohort leaves
  // through ONE egress IP. At the old 600/min a 200-seat room was 429'd
  // wholesale roughly 3 requests per student per minute, so the limiter was
  // the thing failing under load rather than protecting against it. 6000/min
  // still caps a single hostile client (the real protection is the per-bucket
  // limits, the D1 login lockout, and Turnstile) while letting a full
  // lecture-hall-sized room work normally.
  "ip:global": 6000,
  "content": 240,
  "public:metadata": 600,
  // The publish-time edit-event poll. Separated from `content` because it runs
  // on a client timer and would otherwise compete with the manifest/asset
  // fetches that actually paint the page.
  "content:edits": 600,
  // Content search. Typing in the search panel fires a request per debounce
  // window, and a lecture hall shares one egress IP, so this cannot share the
  // 240/min `content` budget without a room of students starving their own
  // manifest fetches. Sized like edits: a generous per-IP ceiling that still
  // stops a hammering loop. The query itself is capped and the index read is a
  // single FTS match, so the cost per request is small and bounded.
  "content:search": 600,
  // Media Range requests (video seeking). Deliberately separate from
  // `content` and far more generous: one lecture issues dozens of ranges
  // (initial probe + one per seek + re-probes after every stall), and an
  // exam cohort on one campus NAT shares the IP bucket, so sharing the 240/min
  // `content` budget made students 429 each other's video mid-playback. Ranges
  // are bounded byte reads off a key already in flight, not cold metadata
  // lookups, so the ceiling here is sized to stop a seek loop, not to ration
  // normal playback. 1200/min covers ~4 concurrent 4K streams per student in
  // a 200-seat room and still caps a deliberate hammering loop.
  "media": 1200,
  "admin": 600,
  // Bulk admin routes get their OWN bucket. They are inherently many requests
  // (an auto-looper re-invokes a budget-bounded run until it reports complete —
  // 200+ for a large folder on a free plan), and sharing `admin` meant a long
  // import ate the interactive admin's budget, so an operator's own clicks and
  // page loads started 429ing while a background job ran. Separating them keeps
  // each honest; the shared `ip:global` ceiling still bounds a single client.
  "admin:bulk": 3000,
  // The `admin:bulk` bucket covers only loop routes and is admin-gated, but a
  // stolen admin token can still drive hundreds of calls a minute through it.
  // It therefore draws on a SHARED allowance rather than only `ip:global`, so a
  // scripted bulk import degrades (429, which every auto-looper retries) instead
  // of fully displacing the auth buckets on the same egress IP.
  "ip:bulk": 2000,
  // Sync steady-state is one HEAD per reconcile plus occasional pushes — a
  // per-IP bucket starves an exam hall behind one NAT (30/min shared by the
  // whole room), while barely slowing a distributed attacker (per-isolate
  // buckets). So sync is keyed BOTH ways: a generous per-USER budget for
  // legitimate devices, plus a loose per-IP ceiling for abuse. See the
  // GET/PUT /v1/sync handlers.
  "sync_user": 60,
  "sync_ip": 600,
  // Realtime sync pokes: one ticket mint per (re)connect plus the upgrade
  // itself, so steady state is ~2 requests per reconnect. The old 30/min
  // comment claimed a classroom was covered, but it is per-IP: when a Wi-Fi
  // blip or an AP reboot drops a 200-student room's sockets at once, every
  // client reconnects inside the same few seconds and the 31st onward was
  // 429'd — so a shared-NAT blip turned into a room-wide sync outage that had
  // to be waited out, with the socket upgrade being the one route that cannot
  // gracefully degrade (the client falls back to polling, but the ticket mint
  // it needs to even try is what got refused). 600/min covers a full-room
  // simultaneous reconnect storm with headroom and still caps a connect loop.
  "realtime": 600,
  "realtime_upgrade": 600,
  "realtime_user": 24,
  // Voice relay upgrades: one per session start, so a normal client spends one.
  // The room-wide reconnect storm matters here too - a cohort starting an OSCE
  // block at the same minute shares one egress IP - and the ceiling on sessions
  // is already enforced per user and per minute in /v1/ai/voice/session.
  "voice_upgrade": 120,
  "account:export": 3,
  "account:mutation": 12,
  // Exam mode student traffic: list pulls (~2/min while the exams hub is
  // open), a progress autosave every ~20s during an attempt, and one
  // start/submit per attempt. 240/min is sized for an exam hall sharing one
  // isolate — the per-USER key means one student can never crowd out another.
  "exam_user": 240,
  // Per-MCP-token budget, checked in addition to the shared per-IP "admin"
  // bucket below. The IP bucket alone means every agent token that happens
  // to call out from the same egress IP (a hosted agent platform, a shared
  // office NAT, etc.) draws from one pool — a single busy token can starve
  // both the human admin panel and every other token on that IP. Keying a
  // second check by token id contains a noisy/misbehaving token to its own
  // budget without touching anyone else's. 240/min comfortably covers a
  // large create_content_pack batch import loop while still bounding worst
  // case D1/R2 load from a single credential.
  "mcp_token": 240,
  // Analytics: 12 batches/min per IP. At 20 events/batch that's 240 writes/min
  // = 345K/day worst case — still over the daily cap, but the global cap
  // (ANALYTICS_DAILY_WRITE_CAP) catches it. 12/min is plenty for real user
  // sessions (which flush every 20s = 3 batches/min).
  "analytics": 12,
  // Per-user analytics limit (same as per-IP). Prevents a single user from
  // rotating IPs to bypass the per-IP limit. Uses a separate bucket name
  // so the rateLimit() function doesn't double-count against ip:global.
  "analytics_user": 12,
  // QBank choice stats: reports are one POST per finished session, reads are
  // one GET per review view (cached client-side). Generous read budget since
  // the response is served from a single indexed query.
  "qstats": 10,
  "qstats_user": 10,
  "qstats_read": 120,
  // Support tickets: filing is a deliberate user action (a form submit), not a
  // background loop — a handful per minute is far above legitimate usage.
  "ticket": 5,
  "ticket_user": 5,
  // Ticket READS are a different shape from writes and previously shared the
  // 5/min `ticket` bucket. That made a background poll expensive and
  // shared-NAT hostile: `listMyTickets()` runs on every notifications refresh
  // (5-minute interval, every focus/visibility change, and every content
  // publish), so a student alt-tabbing between a pack and a PDF burned the
  // filing budget, and on a campus NAT one student's polling could 429
  // another's ticket history. Reads are one indexed page query per poll, so
  // they get their own generous bucket while `ticket` stays a tight cap on
  // the write path where abuse actually costs money (a support-queue flood).
  "ticket_read": 120,
  // The scope seam's own support classification, charged per IP BEFORE it
  // reads a body or touches D1 (seam-identities.ts). The route's
  // `ticket_read`/`ticket` checks run after the seam, so without this an
  // anonymous caller could make the seam verify body tokens at whatever
  // rate it liked and only meet a limit once the work was done. Sized like
  // `ticket_read`: a guest poll is a handful a minute, a shared NAT is the
  // case that must not starve.
  "seam:ticket": 120,
  // ── Declared in 2026-12 after an audit found them missing ──
  // The account page's "create an MCP token" action. It used to spend
  // "mcp-token", which is not a key here, so it silently ran on the 60/min
  // fallback while the table claimed 240 for a bucket nobody spent. Minting is
  // a deliberate, rare action: 12/min is far above real use and keeps a stuck
  // client from looping token creation.
  "mcp_token_mint": 12,
  // Gemini proxy (text) and Live (voice) spend the user's own upstream quota
  // and hold the invocation open for the round trip. These four buckets were
  // spent without being declared, so every one of them ran at the 60/min
  // fallback; declaring them at that value keeps today's behaviour and makes
  // the budget visible instead of accidental. Raise deliberately, with the
  // upstream quota in mind.
  // AI chat. The per-user ceiling is a loop stopper, not the capacity control:
  // the instance's daily token allowance is what rations use. The per-IP half
  // is deliberately roomier than the user half, because a lecture hall leaves
  // through one address and each student already has their own budget.
  "ai:chat": 60,
  "ai:chat:ip": 240,
  // Attaching or removing a provider key. Tiny: a student does this once, and
  // the route writes an audit row.
  "ai:key": 10,
  "gemini:proxy": 60,
  // A test push spends a push-service round trip per device; five a
  // minute is plenty to prove delivery and stops a notification loop.
  "push:test": 5,
  // Push preference saves (incl. the hourly due-count report) and
  // subscription deletes each write a D1 row. They were unmetered, so
  // one signed-in account could loop PUT /v1/push/preferences and
  // spend the instance's whole daily D1 write budget; twelve a minute
  // is far above a settings page plus an hourly report.
  "push:write": 12,
  // Plugin-data writes: a drawing autosave is a handful of chunk PUTs
  // every couple of seconds while sketching, so 240/min per user is far
  // above real use and still stops one account looping 64 KiB writes
  // through the instance's D1 write budget.
  "plugin:data": 240,
  "gemini:proxy:ip": 60,
  "gemini:live": 60,
  "gemini:live:ip": 60,
  // MCP OAuth (dynamic client registration, the authorize page, and the token
  // exchange). Spent through the MCP host's rateLimit adapter, which took a
  // bare string, so these three were never declared either and ran at the
  // 60/min fallback. Declared at that value to keep today's behaviour.
  "mcp:register": 60,
  "mcp:authorize": 60,
  "mcp:token": 60,
  // Authenticated ingest (POST /v1/attempts, POST /v1/reviews). One POST per
  // finished session / outbox flush, so 30/min per user is far above a real
  // device reconnecting with a backlog, while one account can no longer loop
  // 200-item batches at whatever rate it likes. The daily row budget behind
  // these is `ingestDailyWriteCap` in plan-limits.ts; this bucket only stops
  // the burst.
  "attempts_user": 30,
  "reviews_user": 30,
  // Queueing an .apkg export (POST /v1/exports) starts a build job. A student
  // exports occasionally; 6/min stops a queue-flooding loop.
  "exports_user": 6,
  // Plugin catalog/install/settings and Anki preview/reserve: human-paced,
  // but source fetches and payload builds are real work, so loop-stop them.
  "plugins_user": 60,
  "plugins_write_user": 30,
  "anki_export_user": 30,
  // Posting an announcement is a staff action with a D1 write behind it.
  "announcements_user": 12,
  // Voice session mint (POST /v1/ai/voice/session). This bucket was spent
  // without being declared and the AI ctx typed buckets as `any`, so the
  // cap read as NaN and the real wiring refused every session. A session
  // lasts minutes and the daily voice caps are the money control; this is
  // only the loop stopper, sized like the other credential mints.
  "ai:voice": 12,
  // Admin assistant turn (POST /v1/admin/ai/assistant). One turn is several
  // model calls with tool schemas - the most expensive request a staff
  // session can make - and it sat outside the generic admin bucket because
  // /v1/admin/ai is handled before /v1/admin. 20/min is far above a human
  // panel and stops a scripted loop spending the instance allowance.
  "ai:assistant": 20,
  // Admin model discovery: one outbound fetch to a named host per
  // call, key attached when the base matches the configured provider.
  "ai:discover": 10,
  // Saving/clearing the assistant conversation: a D1 row of up to
  // 40 x 8k chars per PUT, previously unmetered.
  "assistant_store_user": 60,
  // D1 question-bank student path. Answering writes one attempt row per
  // call (plus a stats read over the student's attempts in that bank) and
  // carried no meter at all, so it bypassed the ingest daily cap that
  // attempts/reviews pay into. 60/min is one answer every second sustained,
  // past any real sitting; the day is bounded by ingestDailyWriteCap.
  "bank_answer_user": 60,
  // Bank list/questions reads: the list counts every open bank, the
  // questions page is one indexed read. Per user, so a NAT room does not
  // starve itself.
  "bank_read_user": 120,
  // Polling one export's status (GET /v1/exports/:id): one indexed read,
  // previously unmetered, so a loop could probe ids at full speed.
  "exports_read_user": 60,
  // Authenticated student reads that each cost a D1 query and carried no
  // meter: announcements, percentile, me/plan, AI usage/keys. One shared
  // per-user budget, sized like ticket_read: polling on focus is a handful
  // a minute, a loop is what this stops.
  "student_read_user": 120,
} as const;

/** Every bucket a route may spend. Derived from the table so the two cannot
 *  drift: an undeclared name is a type error at the call site. */
export type RateLimitBucket = keyof typeof RATE_LIMIT_MAX;
