/**
 * The stubbed Worker the UI suite runs against.
 *
 * Two rules shape this file:
 *
 * 1. Content is not invented. Every `/v1/content-manifests/...` and
 *    `/v1/content/...` request is answered from `public/osler-content/`, the
 *    same files the app ships and the local (cloud-off) build reads. A screen
 *    driven here renders the real packs, articles and decks, so a spec that
 *    says "the cardiology pack lists its questions" is asserting on real
 *    content rather than on a fixture this file made up.
 *
 * 2. Everything else is a small, honest fixture with the shape the admin API
 *    declares in `admin-api.ts`, plus a record of what the app asked for. A
 *    spec can then assert that a screen which looks saved actually POSTed -
 *    that gap is the whole reason to drive the UI.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import { PDF_SAMPLE_BASE64, PDF_SAMPLE_MANIFEST_ITEMS, PDF_SAMPLE_NAMES } from "../fixtures/pdf-sample.mjs";

const CONTENT_ROOT = join(import.meta.dirname, "../../../public/osler-content");

/**
 * Every /v1 request the stub had no route for, across the whole run.
 *
 * The suite used to answer `{}` to anything it did not recognise, which is how
 * a flow ends up looking like an app defect: the screen rendered, the list was
 * empty, and nothing said the API was never there. A miss is now a 404, a loud
 * line, and a run-level failure - the same shape as the coverage ratchet, and
 * for the same reason: a guard that cannot fail is not a guard.
 */
export const apiMisses = [];

/**
 * How hard the app hammered a route, per route.
 *
 * A retry loop and a genuine burst of concurrent calls look the same in a
 * count, and they are different bugs: one needs a backoff, the other needs a
 * guard. The stub answers in the same tick, so "in flight at once" cannot be
 * observed here - but simultaneous ARRIVALS can, and that is the question that
 * separates the two. For every route called more than BURST_FLOOR times this
 * records the count, the smallest gap between two arrivals and the busiest
 * 5ms window.
 */
const BURST_FLOOR = 10;
const BURST_WINDOW_MS = 5;
const callTally = new Map();

export function recordCall(method, path, at) {
  const key = `${method} ${path}`;
  const row = callTally.get(key) ?? { count: 0, firstAt: at, lastAt: at, minGapMs: null, maxInWindow: 0, recent: [] };
  if (row.count > 0) {
    const gap = at - row.lastAt;
    if (row.minGapMs === null || gap < row.minGapMs) row.minGapMs = gap;
  }
  row.count += 1;
  row.lastAt = at;
  row.recent.push(at);
  while (row.recent.length && at - row.recent[0] > BURST_WINDOW_MS) row.recent.shift();
  if (row.recent.length > row.maxInWindow) row.maxInWindow = row.recent.length;
  callTally.set(key, row);
}

/** Routes called more than BURST_FLOOR times, busiest first. */
export function callBursts() {
  return [...callTally.entries()]
    .filter(([, r]) => r.count > BURST_FLOOR)
    .map(([key, r]) => ({
      route: key,
      count: r.count,
      minGapMs: r.minGapMs,
      maxInWindow: r.maxInWindow,
      windowMs: BURST_WINDOW_MS,
      spanMs: r.lastAt - r.firstAt,
    }))
    .sort((a, b) => b.count - a.count);
}

/** Fixed clock so fixtures do not drift between runs. */
export const NOW = Date.UTC(2026, 11, 20, 9, 0, 0);

export const USERS = {
  admin: {
    id: "u-admin",
    username: "eyad",
    displayName: "Eyad",
    role: "admin",
    email: "eyad@example.com",
    cohortId: null,
    createdAt: NOW - 90 * 86_400_000,
    updatedAt: NOW - 86_400_000,
  },
  content_admin: {
    id: "u-content",
    username: "content",
    displayName: "Content Admin",
    role: "content_admin",
    email: "content@example.com",
    cohortId: null,
    createdAt: NOW - 30 * 86_400_000,
    updatedAt: NOW - 86_400_000,
  },
  student: {
    id: "u-student",
    username: "student",
    displayName: "Student",
    role: "student",
    email: "student@example.com",
    cohortId: null,
    createdAt: NOW - 10 * 86_400_000,
    updatedAt: NOW - 86_400_000,
  },
};

/**
 * The capability map the Worker computes (cloudflare/worker/src/index.ts,
 * GET /v1/admin/me): a super admin holds everything, a content admin holds
 * content and review only, a student holds none.
 */
export const CAPABILITIES = {
  admin: {
    manageUsers: true,
    manageContent: true,
    approveContent: true,
    publishDirect: true,
    viewStats: true,
    viewAudit: true,
    manageSessions: true,
    bulkStorage: true,
  },
  content_admin: {
    manageUsers: false,
    manageContent: true,
    approveContent: false,
    publishDirect: false,
    viewStats: false,
    viewAudit: false,
    manageSessions: false,
    bulkStorage: false,
  },
  student: {
    manageUsers: false,
    manageContent: false,
    approveContent: false,
    publishDirect: false,
    viewStats: false,
    viewAudit: false,
    manageSessions: false,
    bulkStorage: false,
  },
};

function contentObject(overrides) {
  return {
    id: "obj-1",
    r2_key_base: "qbank/cardiology/acute-coronary",
    published_r2_key: null,
    target_path: "cardiology/acute-coronary",
    content_type: "quiz",
    title: "Acute coronary syndrome",
    language: "en",
    status: "draft",
    created_by: "u-admin",
    creator_username: "eyad",
    creator_display_name: "Eyad",
    created_at: NOW - 7 * 86_400_000,
    updated_at: NOW - 3_600_000,
    submitted_at: null,
    reviewed_by: null,
    reviewed_at: null,
    rejection_reason: null,
    ...overrides,
  };
}

/** Mutable state one run shares across its flows, plus the calls it recorded. */
export function makeWorld() {
  const world = {
    calls: [],
    /** Voice blocks the app saved, in order - what a PUT actually carried. */
    // NOT TRUSTED as an oracle: on 2026-12-21 a PUT that provably left the page
    // (it is in the flow's own request recording, with the right body) never
    // reached this list. Nothing reads it any more - the settings save flow
    // asserts on the request it records itself - and until someone explains why
    // the push at the /admin/config handler can be skipped, a flow that reads it
    // can go red on a save that worked.
    configSaves: [],
    /** Draft saves the app sent, in order: {id, body, at}. */
    saves: [],
    publishes: [],
    deletes: [],
    /** Content list the studio reads, and the draft body the editor loads. */
    content: [
      contentObject({ id: "obj-draft", title: "Acute coronary syndrome", status: "draft", content_type: "quiz" }),
      contentObject({
        id: "obj-pending",
        title: "Nephrology: acid-base",
        status: "pending",
        content_type: "quiz",
        r2_key_base: "qbank/nephrology/acid-base",
        target_path: "nephrology/acid-base",
        submitted_at: NOW - 2 * 86_400_000,
      }),
      contentObject({
        id: "obj-published",
        title: "Cardiology overview",
        status: "published",
        content_type: "library",
        r2_key_base: "library/cardiology/overview",
        target_path: "cardiology/overview",
        published_r2_key: "content-files/library/cardiology/overview.json",
      }),
    ],
    /**
     * The editor's body is a real pack, not a fixture: the quiz schema the
     * editor parses is the app's own, and a hand-written object with the wrong
     * field names renders an empty form (which is what a wrong fixture looks
     * like - no fields at all, and a test that blames the editor).
     */
    draftBody: (() => {
      const file = contentFile("qbank/cardiology/acute-coronary/questions.json");
      return file ? readFileSync(file, "utf8") : JSON.stringify({ title: "Acute coronary syndrome", questions: [] }, null, 2);
    })(),
    users: [USERS.admin, USERS.content_admin, USERS.student],
    batches: [],
    /** Providers with an instance key, as PUT/DELETE /v1/admin/ai/instance-key
     *  change them. Names only, exactly as the Worker answers: the key itself
     *  goes in and never comes back, so the stub must not keep it either. */
    instanceProviders: [],
    /** Exam autosaves the app sent: {examId, attemptId, answers, at}. */
    examProgress: [],
    stats: {
      userCount: 3,
      guestCount: 1,
      sessionCount: 2,
      contentCount: 3,
      pendingCount: 1,
      publishedCount: 1,
      draftCount: 1,
      ticketCount: 0,
      ticketTotalCount: 0,
      activeExams: 0,
    },
  };
  /**
   * The voice settings the instance reports, and the ones a PUT changes.
   *
   * A save path can only be tested if the endpoint remembers: the panel writes
   * the whole instance config through PUT /v1/admin/config, and a flow that
   * reloads afterwards must get the value it just saved. This is the smallest
   * state that makes that round trip real rather than a stub that always says
   * the same thing.
   */
  world.voiceSettings = {
    enabled: true,
    model: "e2e-voice-alpha",
    maxSecondsPerSession: 600,
    minutesPerDayPerStudent: 30,
    usdPerDayPerStudent: null,
    usdPerDay: null,
    priceMicrosPerMin: 200_000,
  };
  world.voiceModels = [
    {
      id: "e2e-voice-alpha",
      label: "Voice Alpha",
      inputRate: 1,
      outputRate: 1,
      voices: ["alpha"],
      transcripts: "always",
      priceMicrosPerMin: 200_000,
      transport: "relay",
    },
    {
      id: "e2e-voice-beta",
      label: "Voice Beta",
      inputRate: 2,
      outputRate: 2,
      voices: ["beta"],
      transcripts: "opt-in",
      priceMicrosPerMin: 400_000,
      transport: "relay",
    },
  ];
  /** Suspicious-question flags: settings plus one tutor flag, one exam
   *  flag and one hidden false positive, shaped as question-flags.ts
   *  answers. Stateful so a status change round-trips. */
  world.questionFlagSettings = { enabled: true, threshold: 0.1, minAttempts: 30 };
  // Stateful only for the Anki export flow: preview starts uninstalled,
  // inline install flips it, then preview/reserve/.apkg succeed.
  world.ankiInstalled = false;
  world.ankiDownloads = 0;
  world.questionFlags = [
    {
      source: "tutor", cohortId: "batch-a", semesterId: "sem-1",
      packUid: "obj-review", packTitle: "Acid-base disorders", itemId: "q-12",
      status: "open", note: null, attempts: 132, answered: 120, correct: 7,
      correctRate: 0.058, wilsonLow: 0.028, wilsonHigh: 0.116,
      discrimination: -0.18, upperAnswered: 36, upperCorrectRate: 0.03,
      reasons: ["low_correct_rate", "wilson_below_chance", "negative_discrimination", "distractor_beats_key", "top_performers_fail"],
      severity: "high",
      options: [
        { index: 0, chosen: 7, share: 0.058, upperShare: 0.03 },
        { index: 1, chosen: 78, share: 0.65, upperShare: 0.72 },
        { index: 2, chosen: 21, share: 0.175, upperShare: 0.14 },
        { index: 3, chosen: 14, share: 0.117, upperShare: 0.11 },
      ],
      stillSuspicious: true, firstSeenAt: NOW - 86_400_000, lastSeenAt: NOW - 3_600_000,
      statusChangedAt: null, statusChangedBy: null, updatedAt: NOW - 3_600_000,
    },
    {
      source: "exam", cohortId: "batch-a", semesterId: "sem-1",
      packUid: "obj-review", packTitle: "Acid-base disorders", itemId: "q-31",
      status: "confirmed", note: "Checked the source: key should be B.",
      attempts: 64, answered: 60, correct: 4, correctRate: 0.067,
      wilsonLow: 0.026, wilsonHigh: 0.159, discrimination: null,
      upperAnswered: null, upperCorrectRate: null,
      reasons: ["low_correct_rate", "wilson_below_chance"], severity: "medium",
      options: [], stillSuspicious: true,
      firstSeenAt: NOW - 172_800_000, lastSeenAt: NOW - 7_200_000,
      statusChangedAt: NOW - 86_400_000, statusChangedBy: "u-admin", updatedAt: NOW - 7_200_000,
    },
    {
      source: "tutor", cohortId: "batch-a", semesterId: "sem-1",
      packUid: "obj-review", packTitle: "Acid-base disorders", itemId: "q-40",
      status: "false_positive", note: "Verified against the lecture: genuinely hard.",
      attempts: 90, answered: 84, correct: 6, correctRate: 0.071,
      wilsonLow: 0.033, wilsonHigh: 0.147, discrimination: 0.12,
      upperAnswered: 25, upperCorrectRate: 0.16,
      reasons: ["low_correct_rate", "wilson_below_chance", "weak_discrimination", "top_performers_fail"],
      severity: "high",
      options: [
        { index: 0, chosen: 40, share: 0.476, upperShare: 0.4 },
        { index: 1, chosen: 6, share: 0.071, upperShare: 0.16 },
        { index: 2, chosen: 24, share: 0.286, upperShare: 0.28 },
        { index: 3, chosen: 14, share: 0.167, upperShare: 0.16 },
      ],
      stillSuspicious: true, firstSeenAt: NOW - 259_200_000, lastSeenAt: NOW - 3_600_000,
      statusChangedAt: NOW - 172_800_000, statusChangedBy: "u-admin", updatedAt: NOW - 3_600_000,
    },
  ];
  world.sessionFor = (role) => ({
    token: `ui-token-${role}`,
    expiresAt: Date.now() + 3_600_000,
    user: USERS[role],
  });
  // `instance.paidPlan` mirrors the Worker: the staff-only projection of
  // `worker.paidPlan`. A spec sets `world.paidPlan = true` for a paid
  // instance; absent/false is the free click-to-load behaviour.
  world.meFor = (role) => ({ user: USERS[role], adminEmail: null, capabilities: CAPABILITIES[role], instance: { paidPlan: world.paidPlan === true } });
  return world;
}

/**
 * A pack built for the layout rules, not for content: six short choices (the
 * two-column threshold is six), one long-choice question that must stay a
 * single column, and a plain stem. The shipped packs do not happen to contain
 * that shape, and a layout flow that cannot control the shape cannot test the
 * rule.
 */
export const UI_FIXTURE_PACK = {
  uid: "quiz-ui-fixture",
  manifestItem: {
    uid: "quiz-ui-fixture",
    title: "UI Fixture",
    type: "quiz",
    path: "ui-fixture/",
    files: ["questions.json"],
    images: [],
    items: [],
    packCount: 1,
    questionCount: 2,
    itemCount: 2,
    tags: [],
    // A weight, so the Review tab exists: the gate is "some file in the tree
    // carries one", and without it the hub shows four tabs and the strip's
    // five-tab case - the one that can wrap at phone width - is never drawn.
    reviewWeight: 3,
  },
  questions: {
    type: "quiz",
    title: "UI Fixture",
    questions: [
      {
        id: "q-six",
        question: "Which artery supplies the anterior wall of the heart?",
        choices: ["LAD", "RCA", "LCx", "Left main", "PDA", "Marginal"],
        correct: 0,
        explanation: "The left anterior descending artery supplies the anterior wall.",
      },
      {
        id: "q-long",
        question: "Which single option below is the longest and therefore has to sit in one column?",
        choices: [
          "A short one",
          "A deliberately much longer option that will not fit half a column on any reasonable screen without wrapping twice over",
          "Another short one",
          "Third short one",
          "Fourth short one",
          "Fifth short one",
        ],
        correct: 0,
        explanation: "A long choice keeps the group in one column.",
      },
    ],
  },
};

function jsonBody(route, status, body, contentType = "application/json") {
  return route.fulfill({ status, body, contentType });
}

/** Serve a real file out of public/osler-content, or null when it is absent. */
function contentFile(relative) {
  const path = join(CONTENT_ROOT, relative);
  if (!path.startsWith(CONTENT_ROOT) || !existsSync(path) || !statSync(path).isFile()) return null;
  return path;
}

function mimeFor(path) {
  if (path.endsWith(".json")) return "application/json";
  if (path.endsWith(".md")) return "text/markdown; charset=utf-8";
  if (path.endsWith(".pdf")) return "application/pdf";
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  if (path.endsWith(".webp")) return "image/webp";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".mp4")) return "video/mp4";
  return "application/octet-stream";
}

/**
 * Answer one /v1 request. `role` decides what the identity endpoints say;
 * `overrides` lets a single spec take a path over without copying this file.
 */
export function answer(route, url, world, role, overrides = {}) {
  // The admin panel binds every request to the batch workspace seam
  // (/c/<batch>/v1/admin/…); the stub routes on the path behind the
  // seam, generally — an exact-path handler must not 404 just because
  // the workspace prefix is present. The recorded call keeps the real
  // pathname, so a spec can still assert the seam was carried.
  const path = url.pathname.replace(/^\/c\/[^/]+(?=\/v1\/)/, "");
  const method = route.request().method();
  const at = Date.now();
  world.calls.push({ method, path: url.pathname, search: url.search, at });
  recordCall(method, path, at);
  for (const [suffix, handler] of Object.entries(overrides)) {
    if (path.endsWith(suffix)) return handler(route, url, world);
  }

  // Notifications and edit events live under /v1/content/ but are not files in
  // the content tree; the mirror below would 404 them and every dashboard would
  // log a console error.
  if (path.includes("/notifications/")) return jsonBody(route, 200, JSON.stringify([]));
  if (path.endsWith("/content/edit-events")) return jsonBody(route, 200, JSON.stringify({ events: [] }));

  // ── Real content, served from the files the app ships ──
  // The /pdfs flows need a document; the shipped manifest is empty on purpose.
  // Both the manifest and the file are served from the e2e fixture, so nothing
  // about the shipped content changes.
  if (path === "/v1/content/pdf/manifest.json") {
    return jsonBody(route, 200, JSON.stringify({ type: "pdf", items: PDF_SAMPLE_MANIFEST_ITEMS }));
  }
  // Any shelf entry opens: the reader addresses a document by its file name
  // (`?article=<file>`) and the deep link by uid, and both names are the
  // fixture's, so both answer with the sample bytes. A name the fixture does
  // not hold falls through to the content mirror and 404s there, as before.
  if (path.startsWith("/v1/content/pdf/") && PDF_SAMPLE_NAMES.has(path.slice("/v1/content/pdf/".length))) {
    return route.fulfill({ status: 200, contentType: "application/pdf", body: Buffer.from(PDF_SAMPLE_BASE64, "base64") });
  }

  if (path.startsWith("/v1/content-manifests/")) {
    const rest = path.replace("/v1/content-manifests/", "");
    if (rest === "pdf/manifest.json") {
      return jsonBody(route, 200, JSON.stringify({ type: "pdf", items: PDF_SAMPLE_MANIFEST_ITEMS }));
    }
    const file = contentFile(rest);
    if (!file) return jsonBody(route, 404, JSON.stringify({ error: "no such manifest" }));
    // The layout flows need a pack whose shape they control, so the qbank
    // manifest gains one fixture pack on top of the real ones.
    if (rest === "qbank/manifest.json") {
      const manifest = JSON.parse(readFileSync(file, "utf8"));
      if (!manifest.items?.some((i) => i.uid === UI_FIXTURE_PACK.uid)) manifest.items = [UI_FIXTURE_PACK.manifestItem, ...(manifest.items || [])];
      return jsonBody(route, 200, JSON.stringify(manifest));
    }
    return route.fulfill({ status: 200, body: readFileSync(file), contentType: mimeFor(file) });
  }
  if (path === "/v1/content/qbank/ui-fixture/questions.json") {
    return jsonBody(route, 200, JSON.stringify(UI_FIXTURE_PACK.questions));
  }
  if (path.startsWith("/v1/content/")) {
    const rest = path.replace("/v1/content/", "");
    const file = contentFile(rest);
    if (!file) return jsonBody(route, 404, JSON.stringify({ error: "no such content" }));
    return route.fulfill({ status: 200, body: readFileSync(file), contentType: mimeFor(file) });
  }

  // ── Identity ──
  if (path.endsWith("/admin/me")) return jsonBody(route, 200, JSON.stringify(world.meFor(role)));
  // GET /v1/admin/badges -> AdminBadges (admin-api.ts): nav badge counts.
  if (path.endsWith("/admin/badges")) return jsonBody(route, 200, JSON.stringify({ pendingCount: 0, openTicketCount: 0, semesterRequests: 0 }));
  if (path.endsWith("/auth/login") || path.endsWith("/auth/register") || path.endsWith("/auth/refresh")) {
    return jsonBody(route, 200, JSON.stringify(world.sessionFor(role)));
  }
  if (path.endsWith("/auth/logout")) return jsonBody(route, 200, JSON.stringify({ ok: true }));
  // GET /v1/auth/signup-cohorts -> `{cohorts: GuestCohortOption[]}`
  // (cloud.ts fetchSignupCohorts). Two listed batches, so the register
  // form's picker appears and blocks submit until one is chosen - the
  // state a real multi-batch instance is in. Unstubbed, the read 404'd,
  // the picker hid itself, and no flow could ever see it.
  if (path.endsWith("/v1/auth/signup-cohorts")) {
    return jsonBody(route, 200, JSON.stringify({ cohorts: [
      { id: "batch-61", label: "Batch 61", semesters: [
        { id: "sem-9", slug: "semester-9", label: "Semester 9" },
        { id: "sem-10", slug: "semester-10", label: "Semester 10" },
      ] },
      { id: "batch-62", label: "Batch 62", semesters: [
        { id: "sem-7", slug: "semester-7", label: "Semester 7" },
      ] },
    ] }));
  }
  // GET /v1/auth/username-available?username= -> `{available}` (cloud.ts
  // cloudUsernameAvailable). The register form asks as the student
  // types; the seeded usernames are the taken ones.
  if (path.endsWith("/v1/auth/username-available")) {
    const name = (url.searchParams.get("username") || "").toLowerCase();
    const taken = Object.values(USERS).some((u) => u.username === name);
    return jsonBody(route, 200, JSON.stringify({ available: !taken }));
  }
  // NOT endsWith("/health"): that also matches /admin/health, which needs the
  // AdminInstanceHealth shape below. The generic handler answered first and the
  // page threw "reading 'ok'" - a stub-ordering bug that reads as an app bug.
  if (path.endsWith("/v1/health")) return jsonBody(route, 200, JSON.stringify({ ok: true, googleEnabled: false, turnstileEnabled: false }));
  // NOT a bare endsWith("/config"): that also matches /v1/admin/config, whose
  // handler further down returns the instance config and records the voice
  // block on a PUT. The generic answer came first, so every admin config read
  // got `{ok:true}` - the AI panel then showed the catalog defaults as if they
  // were the instance's settings, and every save went nowhere while looking
  // saved. Exactly the /health bug the line above describes, one route over.
  if (path.endsWith("/config") && !path.endsWith("/admin/config")) {
    return jsonBody(route, 200, JSON.stringify({ ok: true }));
  }
  if (path.endsWith("/media/token")) return jsonBody(route, 200, JSON.stringify({ token: "media-token", expiresAt: Date.now() + 900_000 }));

  // ── Suspicious-question flags ──
  if (path === "/v1/admin/question-flags" && method === "GET") {
    const status = url.searchParams.get("status") || "active";
    const wanted = status === "active" ? ["open", "confirmed"]
      : status === "all" ? ["open", "confirmed", "fixed", "false_positive"]
      : [status];
    const counts = { open: 0, confirmed: 0, fixed: 0, false_positive: 0 };
    for (const flag of world.questionFlags) counts[flag.status] += 1;
    return jsonBody(route, 200, JSON.stringify({
      settings: world.questionFlagSettings,
      canConfigure: role === "admin",
      counts,
      flags: world.questionFlags.filter((flag) => wanted.includes(flag.status)),
    }));
  }
  if (path === "/v1/admin/question-flags/status" && method === "PATCH") {
    const body = JSON.parse(route.request().postData() || "{}");
    const flag = world.questionFlags.find((f) =>
      f.source === body.source && f.cohortId === body.cohortId
      && f.semesterId === body.semesterId && f.packUid === body.packUid
      && f.itemId === body.itemId);
    if (!flag) return jsonBody(route, 404, JSON.stringify({ error: "No such flag" }));
    flag.status = body.status;
    if (body.note !== undefined) flag.note = body.note;
    flag.statusChangedAt = Date.now();
    return jsonBody(route, 200, JSON.stringify({ ok: true, flag }));
  }
  if (path === "/v1/admin/question-flags/settings" && method === "PUT") {
    const body = JSON.parse(route.request().postData() || "{}");
    world.questionFlagSettings = { ...world.questionFlagSettings, ...body };
    return jsonBody(route, 200, JSON.stringify({ ok: true, settings: world.questionFlagSettings }));
  }
  if (path === "/v1/admin/question-flags/recompute" && method === "POST") {
    return jsonBody(route, 200, JSON.stringify({
      ok: true, disabled: !world.questionFlagSettings.enabled,
      scanned: 3, created: 0, reopened: 0, updated: 3, suppressedFalsePositive: 1,
    }));
  }

  // ── Content studio ──
  if (path === "/v1/admin/content" && method === "GET") {
    const status = url.searchParams.get("status") || "all";
    const items = status === "all" ? world.content : world.content.filter((c) => c.status === status);
    // The studio shows a content admin their own work (`my-work-button.tsx`
    // filters on created_by), so a content admin sees nothing when the fixtures
    // were authored by the super admin. That is a fixture fact, not a product
    // narrowing: the role holds manageContent and the list request is made.
    const shaped = role === "content_admin" ? items.map((c) => ({ ...c, created_by: USERS.content_admin.id })) : items;
    return jsonBody(route, 200, JSON.stringify({ items: shaped, total: shaped.length, page: 1, limit: 50 }));
  }
  if (path === "/v1/admin/content/pending") {
    const items = world.content.filter((c) => c.status === "pending");
    return jsonBody(route, 200, JSON.stringify({ items, total: items.length }));
  }
  const draftMatch = path.match(/^\/v1\/admin\/content\/([^/]+)\/draft$/);
  if (draftMatch && (method === "PUT" || method === "POST")) {
    const id = decodeURIComponent(draftMatch[1]);
    const body = route.request().postData() || "";
    let parsed = null;
    try {
      parsed = JSON.parse(body);
    } catch {}
    const text = typeof parsed?.body === "string" ? parsed.body : body;
    world.saves.push({ id, body: text, at: Date.now() });
    const item = world.content.find((c) => c.id === id);
    if (item) item.updated_at = Date.now();
    return jsonBody(route, 200, JSON.stringify({ ok: true, id, updatedAt: Date.now() }));
  }
  const validateMatch = path.match(/^\/v1\/admin\/content\/([^/]+)\/validate$/);
  if (validateMatch) return jsonBody(route, 200, JSON.stringify({ errors: [] }));
  const publishMatch = path.match(/^\/v1\/admin\/content\/([^/]+)\/publish$/);
  if (publishMatch) {
    world.publishes.push({ id: decodeURIComponent(publishMatch[1]), at: Date.now() });
    return jsonBody(route, 200, JSON.stringify({ ok: true, key: "content-files/qbank/cardiology/acute-coronary.json" }));
  }
  const deleteMatch = path.match(/^\/v1\/admin\/content\/([^/]+)$/);
  if (deleteMatch && method === "DELETE") {
    world.deletes.push(decodeURIComponent(deleteMatch[1]));
    return jsonBody(route, 200, JSON.stringify({ ok: true }));
  }
  // A collection route, not an object id. The item handler below matches any
  // single segment, so it swallowed "batches" and answered with a content
  // object - /admin/pipeline then read a batch list that was never there and
  // the flow reported a 404 the app had not caused. The Worker serves this
  // route (cloudflare/worker/src/admin.ts:1620 GET /v1/admin/content/batches),
  // so the harness was the thing that did not.
  if (path === "/v1/admin/content/batches" && method === "GET") {
    return jsonBody(route, 200, JSON.stringify({ batches: world.batches }));
  }
  const itemMatch = path.match(/^\/v1\/admin\/content\/([^/]+)$/);
  if (itemMatch && method === "GET") {
    const id = decodeURIComponent(itemMatch[1]);
    const item = world.content.find((c) => c.id === id) || world.content[0];
    // Same shaping as the list above: a content admin edits their own work,
    // and the editor's canEdit reads created_by off this object.
    const shaped = role === "content_admin" ? { ...item, created_by: USERS.content_admin.id } : item;
    return jsonBody(route, 200, JSON.stringify({ ...shaped, id, body: world.draftBody }));
  }

  // ── Pipeline (the publishing flow already covered by run.mjs keeps its shape) ──
  if (path.endsWith("/pipeline/dry-run")) {
    return jsonBody(route, 200, JSON.stringify({
      ok: true,
      checked: 1,
      discovered: true,
      partial: false,
      verdict: "ready",
      counts: { total: 1, publishable: 1, blocked: 0, new: 1, changed: 0, unchanged: 0 },
      items: [{ key: "qbank/cardiology/acute-coronary.json", dstKey: "qbank/cardiology/acute-coronary.json", category: "qbank", kind: "new", block: null, errors: [] }],
      blocks: [],
      categories: ["qbank"],
      truncated: false,
    }));
  }
  if (path.endsWith("/publish-batch")) {
    const keys = (() => {
      try {
        return JSON.parse(route.request().postData() || "{}").keys || [];
      } catch {
        return [];
      }
    })();
    world.batches = [{ id: "batch-1", actor_id: USERS.admin.id, created_at: Math.floor(Date.now() / 1000), files: keys.length, published: keys.length, failed: 0, status: "open", undone_at: null }];
    return jsonBody(route, 200, JSON.stringify({ ok: true, batchId: "batch-1", published: keys, failed: 0, failedKeys: [], skippedKeys: [], remaining: 0, complete: true, categories: ["qbank"] }));
  }
  if (path.endsWith("/undo")) {
    world.batches = world.batches.map((b) => ({ ...b, status: "undone", undone_at: Math.floor(Date.now() / 1000) }));
    return jsonBody(route, 200, JSON.stringify({ ok: true, batchId: "batch-1", verdict: "clean", restored: [], deleted: [], conflicts: [], skipped: [], remaining: 0 }));
  }
  if (path.endsWith("/regenerate-manifest")) return jsonBody(route, 200, JSON.stringify({ ok: true, results: { qbank: "complete" } }));

  // ── Admin data ──
  if (path.endsWith("/admin/stats")) return jsonBody(route, 200, JSON.stringify(world.stats));
  if (path === "/v1/admin/users") {
    const q = (url.searchParams.get("q") || "").toLowerCase();
    const users = world.users.filter((u) => !q || u.username.includes(q) || (u.displayName || "").toLowerCase().includes(q));
    return jsonBody(route, 200, JSON.stringify({ users, total: users.length, page: 1, limit: 50 }));
  }
  if (/^\/v1\/admin\/users\/[^/]+$/.test(path)) {
    const user = world.users[0];
    return jsonBody(route, 200, JSON.stringify({ ...user, hasPassword: true, hasGeminiKey: false, emailVerified: true, activeSessionCount: 1, content: [] }));
  }
  if (path.endsWith("/admin/exams")) return jsonBody(route, 200, JSON.stringify({ exams: [], total: 0 }));
  if (path.endsWith("/admin/exams/folders")) return jsonBody(route, 200, JSON.stringify({ folders: [] }));
  if (path.endsWith("/admin/tickets")) return jsonBody(route, 200, JSON.stringify({ tickets: [], total: 0, openCount: 0 }));
  if (path.endsWith("/support/threads")) return jsonBody(route, 200, JSON.stringify({ threads: [] }));
  if (path.endsWith("/support/tickets")) return jsonBody(route, 200, JSON.stringify({ tickets: [] }));
  if (path.endsWith("/admin/notifications")) return jsonBody(route, 200, JSON.stringify({ items: [], total: 0 }));
  // AdminAuditPage is { items, total, page, limit } — answering `entries`
  // crashed AdminTable the first time a flow actually opened the gate.
  if (path.endsWith("/admin/audit")) return jsonBody(route, 200, JSON.stringify({
    items: [
      { id: "audit-1", actorId: USERS.admin.id, actorUsername: USERS.admin.username, actorDisplayName: USERS.admin.displayName, action: "publish_content", targetId: "obj-published", detail: null, createdAt: NOW - 3_600_000 },
      { id: "audit-2", actorId: USERS.admin.id, actorUsername: USERS.admin.username, actorDisplayName: USERS.admin.displayName, action: "change_role", targetId: USERS.student.id, detail: null, createdAt: NOW - 86_400_000 },
    ],
    total: 2, page: 1, limit: 25,
  }));
  if (path.endsWith("/admin/curriculum")) return jsonBody(route, 200, JSON.stringify({ items: [], total: 0 }));
  if (path.endsWith("/admin/access/requests")) return jsonBody(route, 200, JSON.stringify({ requests: [], total: 0 }));
  // GET /v1/admin/semester-requests -> {requests} (admin-api.ts
  // listSemesterRequests); the access panel's semester queue reads it on
  // mount, and approve/reject POST to /:id/approve|reject under it.
  if (path.includes("/admin/semester-requests")) {
    return jsonBody(route, 200, JSON.stringify(method === "GET" ? { requests: [], total: 0 } : { ok: true }));
  }
  // The access page reads its preview separately; answering only the request
  // list left the preview on the 404 path and the page logged the failure.
  if (path.endsWith("/admin/access/preview")) {
    return jsonBody(route, 200, JSON.stringify({
      settings: { mode: "invite", guestsAllowed: true, requestsOpen: true, emailRequired: false, guestRenewalDays: null },
      mode: "invite",
      warnings: [],
      counts: { activeInvites: 1, pendingRequests: 0, registeredUsers: world.users.length },
    }));
  }
  if (path.endsWith("/admin/invites")) return jsonBody(route, 200, JSON.stringify({ invites: [], total: 0 }));
  if (path.endsWith("/admin/cards")) return jsonBody(route, 200, JSON.stringify({ cards: [], total: 0 }));
  // GET /v1/admin/billing/plans -> `{billing}` (admin-api.ts billingPlans).
  if (path.endsWith("/admin/billing/plans") || path.endsWith("/admin/billing/pack")) {
    return jsonBody(route, 200, JSON.stringify({
      ok: true,
      billing: {
        plans: [{ id: "pro", name: "Pro", priceLabel: "300 EGP / month", answersPerDay: 50, packIds: ["qbank/cardio"] }],
        paidPacks: [],
        cohortPaidPacks: { default: ["qbank/cardio"] },
        packPrices: { "default|qbank/cardio": "250 EGP" },
        packProtection: {},
        protection: { blockCopy: true, blockPrint: true, blockSelect: true, blockContextMenu: true },
      },
    }));
  }
  // The declared shape is EmailOverview in admin-api.ts: provider{},
  // relayHealth, stats{}, log[]. The page reads data.log.length and
  // data.provider.mode directly, so a payload without them throws and the
  // sweep photographs the error page instead of the panel.
  if (path.endsWith("/admin/email")) {
    return jsonBody(route, 200, JSON.stringify({
      provider: { mode: "none", binding: false, relayUrl: null, resendConfigured: false, ready: false },
      relayHealth: null,
      stats: { total: 0, today: 0, failed: 0, lastSentAt: null },
      log: [],
    }));
  }
  // The declared shape is AdminInstanceHealth in admin-api.ts: version,
  // database{ok,users,invites}, storage{ok,bound}, examsSchema{...}, now.
  // The Dashboard health section reads health.storage.ok and
  // health.database.users directly, so a payload without them throws
  // "reading 'ok'" - which is a fixture gap, not an app bug.
  if (path.endsWith("/admin/health")) {
    return jsonBody(route, 200, JSON.stringify({
      version: "0.3.0",
      database: { ok: true, users: 3, invites: 0 },
      storage: { ok: true, bound: true },
      examsSchema: { ok: true, checked: true, divergences: [] },
      now: NOW,
    }));
  }
  if (path.endsWith("/admin/export")) return jsonBody(route, 200, JSON.stringify({ exports: [], total: 0 }));
  // The AI settings section reads AiUsage (admin-api.ts): today.tokens,
  // allowance, caps, spend, resetsAt. The generic {} fallback left `today`
  // undefined and the section threw "reading 'tokens'" on a route that still
  // drew - a fixture gap wearing an app bug's clothes.
  if (path.endsWith("/v1/ai/usage")) {
    return jsonBody(route, 200, JSON.stringify({
      today: { instanceTokens: 0, ownTokens: 0, tokens: 0, instanceCostUsd: 0, instanceCalls: 0, ownCalls: 0 },
      allowance: null,
      caps: { instanceUsdPerDay: null, instanceUsdPerMonth: null, studentUsdPerDay: null },
      spend: { studentUsdToday: 0, instanceUsdToday: 0, instanceUsdThisMonth: 0 },
      day: new Date(NOW).toISOString().slice(0, 10),
      monthStart: new Date(NOW).toISOString().slice(0, 8) + "01",
      resetsAt: new Date(NOW + 86_400_000).toISOString(),
      monthResetsAt: new Date(NOW + 30 * 86_400_000).toISOString(),
    }));
  }
  if (path.endsWith("/v1/ai/keys")) return jsonBody(route, 200, JSON.stringify({ providers: [], instanceProviders: [] }));
  // Four different shapes behind one prefix: a single empty object satisfies
  // none of them and the page reports a failed load.
  // The Cloudflare quota panel, with a live payload rather than the generic
  // analytics fallback: the point of the screen is the numbers and the
  // provenance chips, and an empty object renders neither. This is fixture
  // data standing in for his account's readings - it proves the layout, never
  // that his instance is reporting these figures.
  if (path.endsWith("/admin/analytics/cloudflare-limits")) {
    const metric = (current, limit, unit, period) => ({
      current, limit, unit, period,
      percentage: Math.round((current / limit) * 100),
      status: current / limit > 0.9 ? "critical" : current / limit > 0.75 ? "warning" : "healthy",
    });
    const section = (extra) => ({ state: "live", status: 200, ...extra });
    return jsonBody(route, 200, JSON.stringify({
      status: "healthy",
      resetAt: Date.now() + 6 * 3_600_000,
      timeToResetMs: 6 * 3_600_000,
      connected: true,
      liveAt: Date.now() - 40_000,
      // The real QuotaSourceMap keys. The first version used the short names
      // (r2ClassA, subrequests) and omitted d1Storage and workerCpuTime, so two
      // of the six cards rendered with no provenance chip - which read as an
      // inconsistent panel and was a fixture older than the component.
      sources: {
        workerRequests: "live", d1Reads: "live", d1Writes: "live", d1Storage: "live",
        r2Storage: "live", r2ClassAOps: "live", r2ClassBOps: "live", workerCpuTime: "live",
      },
      diagnostics: {
        configured: true, accountConfigured: true, tokenConfigured: true,
        accountIdValid: true, status: 200, error: null,
      },
      // Every key the panel reads, named as CloudflareLimitsData names them.
      // The first version of this fixture used shorter names (r2ClassA,
      // subrequests) and no caps block, so the quota grid threw on
      // caps.analyticsWriteCap and the whole section came out empty - a
      // fixture older than the component, not a route that was missing.
      metrics: {
        workerRequests: metric(41_208, 100_000, "requests/day", "daily"),
        d1Reads: metric(3_140_552, 5_000_000, "rows read/day", "daily"),
        d1Writes: metric(88_411, 100_000, "rows written/day", "daily"),
        d1Storage: metric(240_000_000, 5_000_000_000, "bytes", "storage"),
        r2Storage: metric(1_240_000_000, 10_000_000_000, "bytes", "storage"),
        r2ClassAOps: metric(2_118, 1_000_000, "ops/month", "monthly"),
        r2ClassBOps: metric(41_902, 10_000_000, "ops/month", "monthly"),
        // Per request, against the 10 ms per-request cap the card states - not a
        // daily total. The Worker's own payload compares cpuCurrent to
        // LIMITS.workerCpuTimeMs (10), so a daily 1,902 ms rendered as "1902 ms /
        // 10 ms CPU" at 0%, which is a fixture supplying a quantity the card
        // cannot mean.
        workerCpuTime: metric(3, 10, "ms/request", "per_request"),
        workerSubrequests: metric(12_400, 50_000, "subrequests/day", "daily"),
      },
      caps: {
        analyticsWriteCap: { current: 1_902, cap: 100_000, percentage: 2 },
        qstatsWriteCap: { current: 41, cap: 100_000, percentage: 0 },
      },
      executionLatency: { p50: 12, p95: 41, max: 180 },
      // The D1 table stats and the safety throttles are required arrays on
      // CloudflareLimitsData, not optional ones: the panel maps both without a
      // guard, and the real Worker always sends them. A fixture without them
      // crashed the section on `d1Tables.map` - the same class of gap as the
      // missing caps block before it, a fixture that answers the route but not
      // the shape. Row counts and byte estimates are per-row from the Worker's
      // own table list, so the totals below are their sums.
      d1Tables: [
        { table: "analytics_events", shard: "telemetry", rowCount: 412_208, estimatedBytes: 412_208 * 220, retention: "30 days" },
        { table: "progress_documents", shard: "sync", rowCount: 8_411, estimatedBytes: 8_411 * 1_024, retention: "Active" },
        { table: "question_choice_stats", shard: "telemetry", rowCount: 88_411, estimatedBytes: 88_411 * 128, retention: "90 days" },
        { table: "admin_audit", shard: "core", rowCount: 1_902, estimatedBytes: 1_902 * 280, retention: "365 days" },
        { table: "sessions", shard: "core", rowCount: 3_902, estimatedBytes: 3_902 * 160, retention: "Active (max 12/user)" },
        { table: "users", shard: "core", rowCount: 1_240, estimatedBytes: 1_240 * 256, retention: "Permanent" },
        { table: "content_objects", shard: "core", rowCount: 640, estimatedBytes: 640 * 512, retention: "Managed" },
        { table: "support_tickets", shard: "core", rowCount: 118, estimatedBytes: 118 * 350, retention: "Active" },
        { table: "auth_identities", shard: "core", rowCount: 1_240, estimatedBytes: 1_240 * 120, retention: "Permanent" },
        { table: "webhooks", shard: "core", rowCount: 12, estimatedBytes: 12 * 180, retention: "Config" },
        { table: "password_reset_tokens", shard: "core", rowCount: 34, estimatedBytes: 34 * 120, retention: "1 hour" },
        { table: "email_verify_tokens", shard: "core", rowCount: 51, estimatedBytes: 51 * 120, retention: "1 hour" },
      ],
      totalD1Rows: 518_169,
      totalD1EstimatedBytes: 112_619_692,
      d1MeasuredBytes: 112_619_692,
      d1Databases: [
        { name: "osler-core", role: "core", bytes: 12_400_000 },
        { name: "osler-sync", role: "sync", bytes: 9_600_000 },
        { name: "osler-telemetry", role: "telemetry", bytes: 90_619_692 },
      ],
      d1DatabaseLimitBytes: 10_000_000_000,
      d1Shards: 3,
      safetyThrottles: [
        { name: "Analytics Daily Write Cap", threshold: "100,000 / day", status: "active", protectedQuota: "D1 Database Writes (100k/day)" },
        { name: "QBank Choice Stats Write Cap", threshold: "100,000 / day", status: "active", protectedQuota: "D1 Database Writes (100k/day)" },
        { name: "Per-IP Analytics Ingest Rate Limit", threshold: "12 batches / min", status: "active", protectedQuota: "Worker Requests & D1 Writes" },
        { name: "Automated Data Pruning Crons", threshold: "30-day analytics / 90-day qstats", status: "active", protectedQuota: "D1 Storage & Row Budgets" },
      ],
      sections: {
        d1Rows: section({ rowsRead: 3_140_552, rowsWritten: 88_411, readQueries: 21_903, writeQueries: 3_112 }),
        workerErrors: section({
          requests: 41_208, errors: 118,
          byStatus: [{ status: "200", requests: 40_902, errors: 0 }, { status: "500", requests: 118, errors: 118 }],
        }),
        turnstile: section({
          issued: 1_902, solved: 1_864,
          byAction: [{ action: "guest-login", issued: 1_902, solved: 1_864 }],
          dimensions: ["action", "outcome"],
        }),
        deployments: section({
          pages: {
            id: "dpl_8f21", environment: "production", stage: "success",
            createdOn: new Date(Date.now() - 3 * 3_600_000).toISOString(),
            commitHash: "9d94599f", commitMessage: "fix(voice): drop junk client frames at the boundary",
            branch: "main", url: "https://osler.pages.dev",
          },
          pagesState: "live", pagesProject: "osler",
          worker: {
            id: "wkr_41c9", environment: "production", stage: "success",
            createdOn: new Date(Date.now() - 3 * 3_600_000).toISOString(),
            commitHash: "9d94599f", commitMessage: "fix(voice): drop junk client frames at the boundary",
            branch: "main", url: null,
          },
          workerState: "live", workerScript: "osler-api",
        }),
      },
    }));
  }
  if (path.includes("/admin/analytics/")) {
    const range = url.searchParams.get("range") || "24h";
    if (path.endsWith("/overview")) {
      return jsonBody(route, 200, JSON.stringify({
        range, totalEvents: 0, allTimeEvents: 0, totalSessions: 0, pageViews: 0, jsErrors: 0,
        webVitals: 0, apiCalls: 0, routeChanges: 0, lastEventAt: null,
      }));
    }
    if (path.endsWith("/web-vitals")) return jsonBody(route, 200, JSON.stringify({ range, metrics: [], clsRoutes: [], topShiftSources: [] }));
    if (path.endsWith("/timeseries") && url.searchParams.get("live") === "1") {
      return jsonBody(route, 200, JSON.stringify({ range, visitorsNow: 0, at: Date.now() }));
    }
    if (path.endsWith("/timeseries")) return jsonBody(route, 200, JSON.stringify({ range, bucketMs: 3_600_000, visitorsNow: 0, series: [] }));
    // Every analytics panel reads a bare array off its own response:
    // data.items.length, data.packs.length, data.models.length, data.metrics,
    // data.series. A response missing one of those throws "reading 'length'"
    // inside the page, so the fallback carries them all as empty arrays.
    return jsonBody(route, 200, JSON.stringify({
      range, items: [], series: [], metrics: [], models: [], packs: [], totals: {},
    }));
  }
  if (path.endsWith("/admin/config")) {
    if (method === "PATCH") {
      // The panel patches only the section it edited ({patch:{ai:{...}}});
      // the voice block inside the patch is what a reload reads back.
      try {
        const body = JSON.parse(route.request().postData() || "{}");
        const voice = body?.patch?.ai?.voice;
        if (voice && typeof voice === "object") {
          world.voiceSettings = { ...world.voiceSettings, ...voice };
          world.configSaves.push(voice);
        }
      } catch { /* a malformed body is the app's bug, not the stub's */ }
      return jsonBody(route, 200, JSON.stringify({ ok: true, changedKeys: ["ai"] }));
    }
    if (method === "PUT") {
      // The panel saves the whole instance config; the voice block inside it is
      // what a reload has to read back. Without this the save path is untested
      // by construction: the endpoint would answer ok and forget.
      try {
        const body = JSON.parse(route.request().postData() || "{}");
        const voice = body?.ai?.voice;
        if (voice && typeof voice === "object") {
          world.voiceSettings = { ...world.voiceSettings, ...voice };
          world.configSaves.push(voice);
        }
      } catch { /* a malformed body is the app's bug, not the stub's */ }
      return jsonBody(route, 200, JSON.stringify({ ok: true }));
    }
    return jsonBody(route, 200, JSON.stringify({ ok: true, ai: { voice: world.voiceSettings } }));
  }
  if (path.endsWith("/admin/instance/version")) return jsonBody(route, 200, JSON.stringify({ version: "0.3.0", codeVersion: "dev", schemaVersion: "0025" }));
  if (path.endsWith("/admin/entitlements")) return jsonBody(route, 200, JSON.stringify({ entitlements: [], total: 0 }));
  if (path.endsWith("/admin/question-banks")) return jsonBody(route, 200, JSON.stringify({ banks: [], total: 0 }));
  // Student bank list (cloud.ts fetchQuestionBanks): { banks: D1Bank[] }.
  if (path.endsWith("/v1/question-banks")) return jsonBody(route, 200, JSON.stringify({ banks: [] }));

  // ── Sync, exams, notifications ──
  if (path === "/v1/sync" || path.endsWith("/v1/sync")) {
    return jsonBody(route, 200, JSON.stringify({ qbank: { updatedAt: 0 }, flashcards: { updatedAt: 0 }, content: { updatedAt: 0 } }));
  }
  // GET /v1/sync answers two different shapes (cloud.ts): ?head=true is the
  // cheap summary {timestamps, counts}; otherwise it is a per-kind record map.
  // A POST pushes and answers ok.
  if (path.endsWith("/v1/sync")) {
    if (method === "POST") return jsonBody(route, 200, JSON.stringify({ ok: true }));
    if (url.searchParams.get("head") === "1" || url.searchParams.get("head") === "true") {
      return jsonBody(route, 200, JSON.stringify({ timestamps: {}, counts: {} }));
    }
    return jsonBody(route, 200, JSON.stringify({}));
  }
  if (path.endsWith("/exams/results")) return jsonBody(route, 200, JSON.stringify({ results: [], serverTime: Date.now() }));
  // ExamSummary list (cloud.ts:1227): `{exams, folders?, serverTime}`. Empty is
  // the honest answer for a fresh account - the flow that needs an exam seeds
  // one.
  if (path.endsWith("/v1/exams")) return jsonBody(route, 200, JSON.stringify({ exams: [], folders: [], serverTime: Date.now() }));

  // POST /v1/realtime/ticket -> `{ticket}` (cloud/realtime.ts:177). The socket
  // itself never opens here (harness replaces WebSocket), so one mint per page
  // is all this is asked for.
  if (path.endsWith("/v1/realtime/ticket")) return jsonBody(route, 200, JSON.stringify({ ticket: "e2e-ticket" }));

  // POST /v1/guest/token -> `{token, expiresAt}` (guest-credential.ts:196). A
  // far-future expiry keeps a flow from re-minting mid-run.
  if (path.endsWith("/v1/guest/token")) {
    return jsonBody(route, 200, JSON.stringify({ token: "e2e-guest-credential", expiresAt: Date.now() + 6 * 60 * 60 * 1000 }));
  }

  // POST /v1/analytics/events -> any ok (analytics.ts:469 only reads `res.ok`).
  if (path.endsWith("/v1/analytics/events")) return jsonBody(route, 200, JSON.stringify({ ok: true }));

  // GET /v1/admin/ai/voice -> `{models, settings}` (admin-api.ts:1300). The
  // catalog is what the panel derives every number from, so the fixture states
  // a rate the flow can compute against: 200000 micros/min is $0.20/min, and a
  // 600-second ceiling is 10 minutes, so one station costs $2.00.
  if (path.endsWith("/v1/admin/ai/voice")) {
    return jsonBody(route, 200, JSON.stringify({ binding: true, models: world.voiceModels, settings: world.voiceSettings }));
  }

  // The AI providers panel's other three reads (ai-provider-section.tsx loads
  // them in one Promise.all with the voice catalog above). They were missing
  // here, so every visit to ?section=aiProviders 404'd three times and the
  // run-level apiMisses gate failed on routes the Worker does serve
  // (cloudflare/worker/src/ai.ts) - a stub older than the panel, not an app
  // defect. Shapes are the ones admin-api.ts declares.
  //
  // /v1/admin/ai/instance-key -> GET `{providers}`; PUT {provider, apiKey} and
  // DELETE ?provider= answer `{ok, provider, providers}`. Stateful like the
  // voice settings: a save the next read cannot see is a save flow that can
  // never pass. The key is never echoed, not even stored.
  if (path.endsWith("/v1/admin/ai/instance-key")) {
    if (method === "PUT") {
      let body = null;
      try {
        body = JSON.parse(route.request().postData() || "{}");
      } catch { /* a malformed body is the app's bug, answered as the Worker does */ }
      const provider = String(body?.provider ?? "").trim();
      if (!provider || !String(body?.apiKey ?? "").trim()) {
        return jsonBody(route, 400, JSON.stringify({ error: "provider and apiKey are required" }));
      }
      if (!world.instanceProviders.includes(provider)) world.instanceProviders.push(provider);
      return jsonBody(route, 200, JSON.stringify({ ok: true, provider, providers: [...world.instanceProviders] }));
    }
    if (method === "DELETE") {
      const provider = String(url.searchParams.get("provider") ?? "").trim();
      if (!provider) return jsonBody(route, 400, JSON.stringify({ error: "provider is required" }));
      world.instanceProviders = world.instanceProviders.filter((entry) => entry !== provider);
      return jsonBody(route, 200, JSON.stringify({ ok: true, provider, providers: [...world.instanceProviders] }));
    }
    return jsonBody(route, 200, JSON.stringify({ binding: true, providers: [...world.instanceProviders] }));
  }

  // GET /v1/admin/ai/models -> `{models}`: the AI worker catalog the panel
  // picks feature models from, decision row included with its kind. Without
  // this stub the panel falls back to its built-in catalog and warns, which
  // is the no-binding state, not the state these flows exercise.
  if (path.endsWith("/v1/admin/ai/models")) {
    return jsonBody(route, 200, JSON.stringify({
      binding: true,
      models: [
        { id: "google/gemini-3.5-flash-lite", provider: "google", kind: "chat", model: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite", priceIn: 0.3, priceOut: 2.5 },
        { id: "google/gemini-decision-2", provider: "google", kind: "decision", model: "gemini-decision-2", label: "Gemini Decision 2 (written grading)", priceIn: 0.1, priceOut: 0 },
        { id: "deepseek/deepseek-flash", provider: "deepseek", kind: "chat", model: "deepseek-flash", label: "DeepSeek Flash", priceIn: 0.15, priceOut: 0.6 },
        { id: "openai/gpt-6-luna", provider: "openai", kind: "chat", model: "gpt-6-luna", label: "GPT-6 Luna", priceIn: 0.1, priceOut: 0.5 },
      ],
    }));
  }

  // GET /v1/admin/ai/caps -> AiCapsState (admin-api.ts:1318): the ceilings
  // plus what has been spent against them. No caps and no spend is the fresh
  // instance, and it agrees with the /v1/ai/usage fixture above - two
  // endpoints stating different caps would render a panel arguing with itself.
  if (path.endsWith("/v1/admin/ai/caps")) {
    return jsonBody(route, 200, JSON.stringify({
      caps: { instanceUsdPerDay: null, instanceUsdPerMonth: null, studentUsdPerDay: null },
      allowance: null,
      spend: { instanceUsdToday: 0, instanceUsdThisMonth: 0 },
      day: new Date(NOW).toISOString().slice(0, 10),
      monthStart: new Date(NOW).toISOString().slice(0, 8) + "01",
      resetsAt: new Date(NOW + 86_400_000).toISOString(),
      monthResetsAt: new Date(NOW + 30 * 86_400_000).toISOString(),
    }));
  }

  // GET /v1/admin/ai/usage/daily?days=N -> `{days: [{day, usd, tokens}],
  // capUsdPerDay}` (admin-api.ts:1477). The Worker clamps N to 7..30
  // (ai.ts usage/daily), so the stub does too: a chart handed fewer days
  // than it asked for is a fixture disagreeing with the route it stands in
  // for. Zero spend, ending on the fixture clock's day.
  if (path.endsWith("/v1/admin/ai/usage/daily")) {
    const requested = Number(url.searchParams.get("days") ?? 14);
    const count = Number.isFinite(requested) ? Math.min(30, Math.max(7, Math.floor(requested))) : 14;
    const days = Array.from({ length: count }, (_, index) => ({
      day: new Date(NOW - (count - 1 - index) * 86_400_000).toISOString().slice(0, 10),
      usd: 0,
      tokens: 0,
    }));
    return jsonBody(route, 200, JSON.stringify({ days, capUsdPerDay: null }));
  }

  // PUT /v1/exams/:examId/attempts/:attemptId/progress -> `{ok, savedAt}`
  // (cloud.ts saveExamProgress; worker exams.ts autosave). Answering a
  // question in a live attempt autosaves, so any flow that seeds an attempt
  // and clicks an option - the floating-surfaces flow does - sends this.
  // Unstubbed, the save 404'd and the apiMisses gate failed the run for a
  // route the Worker serves. Recorded, so a flow can assert the save
  // actually carried the answers it chose.
  const progressMatch = path.match(/^\/v1\/exams\/([^/]+)\/attempts\/([^/]+)\/progress$/);
  if (progressMatch && method === "PUT") {
    let answers = null;
    try {
      answers = JSON.parse(route.request().postData() || "{}")?.answers ?? null;
    } catch { /* recorded as null below; the shape is the app's to get right */ }
    world.examProgress.push({
      examId: decodeURIComponent(progressMatch[1]),
      attemptId: decodeURIComponent(progressMatch[2]),
      answers,
      at: Date.now(),
    });
    return jsonBody(route, 200, JSON.stringify({ ok: true, savedAt: Date.now() }));
  }

  // GET /v1/admin/cohorts -> `{current, default, cohorts}` (admin-api.ts:568).
  // Every admin screen mounts the cohort control, so a 404 here is a console
  // error on all of them at once. One cohort is the honest state for a fresh
  // instance, and `current` must name one of them: a control that opens on a
  // cohort the list does not contain renders an empty selector.
  if (path.endsWith("/v1/admin/cohorts")) {
    return jsonBody(route, 200, JSON.stringify({ current: "default", default: "default", cohorts: ["default"] }));
  }

  // GET /v1/admin/staff-grants -> `{grants, scope}` (admin-api.ts staffGrants).
  // The cohorts panel's Batch staff section reads it on mount; a fresh
  // instance has no cohort-bound grants and a global scope.
  if (path.endsWith("/v1/admin/staff-grants")) {
    return jsonBody(route, 200, JSON.stringify({
      grants: [],
      scope: { global: true, instance: true, batches: [], grants: [], cohort: "default", semester: null },
    }));
  }

  // GET /v1/cohorts -> `{cohorts: [{id, label, semesters: [{id, slug,
  // label}]}]}` (worker index.ts guest picker, readGuestCohorts). The
  // seeded world has no listed guest-open batch, so the honest answer is
  // an empty list; unstubbed, this 404 failed the apiMisses gate on dev
  // (123/123 flows passed) after the cohort admin routes landed.
  if (path.endsWith("/v1/cohorts")) {
    return jsonBody(route, 200, JSON.stringify({ cohorts: [] }));
  }

  // GET /v1/me/cohorts -> MyCohorts (cloud.ts fetchMyCohorts). One
  // membership with one open semester and nothing requestable, so the
  // profile-menu switcher stays hidden in the suite; the grouped
  // cohort/semester switcher is covered by the cohort unit tests and
  // the before/after screenshots on the PR.
  if (path.endsWith("/v1/me/cohorts")) {
    return jsonBody(route, 200, JSON.stringify({
      memberships: [{
        cohortId: "default", label: "Default", kind: "batch", role: "student",
        isPrimary: true, semesterId: "semester-1", status: "active",
        semesters: [{
          id: "semester-1", slug: "semester-1", label: "Semester 1", status: "active",
          sortOrder: 1, access: "open", isHome: true, request: null,
        }],
      }],
      activeCohortId: "default",
      activeSemesterId: "semester-1",
      homeCohortId: "default",
      homeSemesterId: "semester-1",
    }));
  }

  // POST /v1/me/semester-request -> `{ok, status}` (cloud.ts
  // requestSemesterAccess). The seeded world offers nothing to request,
  // so no flow sends this; stubbed so a stray call answers like the
  // Worker instead of failing the apiMisses gate.
  if (path.endsWith("/v1/me/semester-request")) {
    return jsonBody(route, 200, JSON.stringify({ ok: true, status: "pending" }));
  }

  // GET /v1/me/plan -> StudentPlan (admin-api.ts:1713). `plan: null` means the
  // instance sells nothing, which is the state the UI renders as nothing rather
  // than an empty box.
  if (path.endsWith("/v1/me/plan")) {
    return jsonBody(route, 200, JSON.stringify({ plan: null, ai: null, storage: null, packs: [] }));
  }

  // GET /v1/content-version -> `{version}` (content-version.ts: only a string
  // `version` is read; anything else leaves the cache-buster unknown).
  if (path.endsWith("/v1/content-version")) return jsonBody(route, 200, JSON.stringify({ version: "e2e-content-1" }));

  // /v1/qbank/stats -> GET answers QuestionStatsResponse `{stats, percentages,
  // computedAt, source}` (cloud.ts:978); POST reports a finished session and
  // the client only requires it not to throw.
  if (path.endsWith("/v1/qbank/stats")) {
    if (method === "POST") return jsonBody(route, 200, JSON.stringify({ ok: true }));
    return jsonBody(route, 200, JSON.stringify({ stats: {}, percentages: {}, computedAt: Date.now(), source: "live" }));
  }

  // GET /v1/auth/me -> CloudAccount `{user: CloudUser, providers}` (cloud.ts:842).
  // The user is the seeded session's own, so a settings screen renders the role
  // the flow opened it as.
  if (path.endsWith("/v1/auth/me")) return jsonBody(route, 200, JSON.stringify({ user: USERS[role], providers: [] }));

  // GET /v1/account/sessions -> `{sessions: CloudSessionInfo[]}` (cloud.ts:881).
  // One current session: the device the flow is on.
  if (path.endsWith("/v1/account/sessions")) {
    const now = Date.now();
    return jsonBody(route, 200, JSON.stringify({
      sessions: [{ id: "e2e-session", userAgent: "e2e browser", createdAt: now - 60_000, lastSeenAt: now, expiresAt: now + 3_600_000, current: true }],
    }));
  }

  // GET /v1/account/mcp-tokens -> `{items: AdminApiToken[]}` (admin-api.ts:2124).
  if (path.endsWith("/v1/account/mcp-tokens")) return jsonBody(route, 200, JSON.stringify({ items: [] }));
  // /v1/admin/tokens -> `{items: AdminApiToken[]}` (admin-api.ts
  // apiTokens), the admin Agents tab's list. Unstubbed, opening that
  // tab logged a 404 and toasted a load error over an empty list.
  if (path.endsWith("/v1/admin/tokens")) {
    if (method === "POST") {
      let name = "e2e token";
      try { name = JSON.parse(route.request().postData() || "{}").name || name; } catch { /* the app's bug, not the stub's */ }
      return jsonBody(route, 200, JSON.stringify({
        id: "tok-e2e", name, prefix: "osler_e2e", scope: "content_admin",
        createdAt: Date.now(), lastUsedAt: null, expiresAt: null, revokedAt: null,
        token: "osler_e2e_secret",
      }));
    }
    return jsonBody(route, 200, JSON.stringify({ items: [] }));
  }
  if (/\/v1\/admin\/tokens\/[^/]+$/.test(path) && method === "DELETE") {
    return jsonBody(route, 200, JSON.stringify({ ok: true }));
  }
  // Web Push: config reports the feature off in the stub world; the
  // due-count report from the flashcard hub is accepted and ignored.
  if (path.endsWith("/v1/push/config")) return jsonBody(route, 200, JSON.stringify({ enabled: false, publicKey: null, subscriptions: 0, preferences: null }));
  if (path.includes("/v1/push/")) return jsonBody(route, 200, JSON.stringify({ ok: true }));

  // GET /v1/account/gemini-key -> GeminiKeyInfo (admin-api.ts:1907). No key is
  // the honest state for a fresh account, and `hasKey: false` is what the
  // section branches on.
  if (path.endsWith("/v1/account/gemini-key")) {
    return jsonBody(route, 200, JSON.stringify({ apiKey: null, model: null, maxWait: null, hasKey: false }));
  }

  // POST /v1/account/gemini/proxy -> the raw Gemini response
  // (admin-api.ts geminiApi.proxy/test, gemini-transport.ts). The AI settings
  // screen lists models through it on open; unstubbed, that read 404'd and
  // the run-level assertion failed a suite whose flows had all passed. No
  // key is saved for this account, so the honest upstream answer is the
  // models list shape with nothing in it.
  if (path.endsWith("/v1/account/gemini/proxy")) {
    return jsonBody(route, 200, JSON.stringify({ models: [] }));
  }

  // GET /v1/admin/ai/assistant/conversation -> `{messages, updatedAt}`
  // (admin-api.ts:2020). PUT answers `{ok, updatedAt}`.
  if (path.endsWith("/v1/admin/ai/assistant/conversation")) {
    if (method === "GET") return jsonBody(route, 200, JSON.stringify({ messages: [], updatedAt: null }));
    return jsonBody(route, 200, JSON.stringify({ ok: true, updatedAt: Date.now() }));
  }

  // GET /v1/admin/content/:id/diff -> `{pending, published}` of YAML text
  // (admin-api.ts:1367). Nothing pending and nothing published is a real
  // answer for a draft, and it is the state the editor renders as "new".
  if (path.endsWith("/diff") && path.includes("/admin/content/")) {
    return jsonBody(route, 200, JSON.stringify({ pending: null, published: null }));
  }

  // GET /v1/admin/content/:id/asset?path=... -> image bytes (admin-api.ts:1275
  // reads it as a Blob). A 1x1 transparent PNG, not a 404: the route is about
  // whether the editor asks for the right path, and a broken image would make
  // that question unreadable.
  if (path.includes("/admin/content/") && path.endsWith("/asset")) {
    return route.fulfill({
      status: 200,
      contentType: "image/png",
      body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"),
    });
  }

  // POST /v1/guest/presence -> the client does not read the body (cloud.ts:1293).
  if (path.endsWith("/v1/guest/presence")) return jsonBody(route, 200, JSON.stringify({ ok: true }));

  // GET /v1/search?q=&limit= -> `{items, total, built, stale, indexedAt,
  // corrected}` (search-remote.ts). The hit is the seeded fixture pack, so a
  // result the panel lists is one the flow can actually open; `built: true` is
  // the difference between "the index was searched and found nothing" and "this
  // instance never built an index".
  if (path.endsWith("/v1/search")) {
    const q = (url.searchParams.get("q") || "").trim();
    const items = q
      ? [
          {
            kind: "question",
            category: "cardiology",
            packUid: "quiz-ui-fixture",
            packTitle: "UI Fixture",
            itemId: "q-six",
            itemIndex: 0,
            title: "Cardiology: acute coronary syndrome",
            snippet: `Cardiology: acute coronary syndrome (${q})`,
            score: 1,
          },
        ]
      : [];
    return jsonBody(route, 200, JSON.stringify({ items, total: items.length, built: true, stale: false, indexedAt: Date.now(), corrected: [] }));
  }
  if (path.includes("/notifications/")) return jsonBody(route, 200, JSON.stringify([]));
  if (path.endsWith("/content/edit-events")) return jsonBody(route, 200, JSON.stringify({ events: [] }));


  // Plugins + Anki (plugins/_host/api.ts): the settings plugins
  // section loads state, the official catalog, and Anki status together.
  // Shapes are PluginsState / {plugins: CatalogEntry[]} / AnkiStatus.
  // The export flow also drives preview -> inline install -> preview ->
  // reserve -> .apkg, so those answers are stateful in the world.
  const ankiLimits = { enabled: true, timezone: "Africa/Cairo", freeDaily: 200, freeBatch: 100, paidDaily: 50, paidBatch: 25, batchBytes: 26214400, imageBytes: 2097152, imagesPerCard: 10, cardTextBytes: 102400 };
  const ankiUsage = { day: "2026-12-29", resetAt: Date.now() + 3600000, freeUsed: 0, paidUsed: 0, freeHeld: 0, paidHeld: 0, freeRemaining: 200, paidRemaining: 50 };
  const ankiManifest = {
    id: "osler.anki", version: "1.0.0", apiVersion: 1,
    name: { en: "Anki export", ar: "تصدير Anki" },
    description: { en: "Download an .apkg or send to Anki Desktop.", ar: "نزّل .apkg أو ابعت لـ Anki Desktop." },
    author: "Osler", license: "AGPL-3.0", trust: "first-party",
    permissions: ["content.read", "content.readPaid", "export.anki", "ui.action", "ui.page", "plugin.settings"],
    networkDomains: [], offline: { mode: "online-only" }, storageQuotaBytes: 0,
    contributes: { actions: [], pages: [], exporters: ["anki"], settings: [], webhookEvents: [] },
  };
  const ankiEntry = { pluginId: "osler.anki", version: "1.0.0", sourceId: "official", trust: "first-party", manifest: ankiManifest, manifestHash: "e2e-anki-hash" };
  const ankiInstall = {
    id: "install-anki", pluginId: "osler.anki", sourceId: "official", sourceUrl: null,
    version: "1.0.0", manifest: ankiManifest, manifestHash: "e2e-anki-hash",
    permissions: ankiManifest.permissions, settings: {}, secretSet: [],
    enabled: true, effectiveEnabled: true, revoked: false, trustAllowed: true,
    surfaces: { search: true, contextMenu: true, dashboard: true, navigation: true, quizTheme: true },
    pendingUpdate: null, installedAt: NOW, updatedAt: NOW,
  };
  // Default-installed official plugins: the real Worker seeds these
  // installs for every student (manifest defaultInstalled), so the fixture
  // must too — without them UrWorld sessions fall back to the Osler player
  // and /study-tracker renders its disabled notice, which is not the state
  // a student (or these flows) ever sees.
  const defaultInstall = (id, version, name, permissions) => {
    const manifest = {
      id, version, apiVersion: 1, name,
      description: name, author: "Osler", license: "AGPL-3.0",
      trust: "first-party", defaultInstalled: true, permissions,
      networkDomains: [], offline: { mode: "cache" }, storageQuotaBytes: 0,
      contributes: { actions: [], pages: [], exporters: [], settings: [], webhookEvents: [] },
    };
    return {
      id: `install-${id}`, pluginId: id, sourceId: "official", sourceUrl: null,
      version, manifest, manifestHash: `e2e-${id}-hash`,
      permissions, settings: {}, secretSet: [],
      enabled: true, effectiveEnabled: true, revoked: false, trustAllowed: true,
      surfaces: { search: true, contextMenu: true, dashboard: true, navigation: true, quizTheme: true },
      pendingUpdate: null, installedAt: NOW, updatedAt: NOW,
    };
  };
  const defaultInstalls = [
    defaultInstall("osler.urworld", "1.1.0", { en: "UrWorld player", ar: "مشغّل UrWorld" }, ["ui.quizTheme"]),
    defaultInstall("osler.study-tracker", "1.0.0", { en: "Study tracker", ar: "متتبّع المذاكرة" }, ["plugin.data", "progress.read"]),
  ];
  // Local-file install + surfaces: stateful from the posted manifest, so
  // the drop-zone -> consent -> install -> surfaces flow runs end to end.
  const pluginBody = () => {
    const raw = route.request().postDataBuffer();
    if (!raw?.length) return {};
    const text = raw[0] === 0x1f && raw[1] === 0x8b
      ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
    return JSON.parse(text || "{}");
  };
  const localInstallOf = (manifest, fileName) => ({
    id: `install-${manifest.id}`, pluginId: manifest.id, sourceId: "local",
    sourceUrl: `osler-local:${encodeURIComponent(fileName)}`,
    version: manifest.version, manifest: { ...manifest, trust: "community" },
    manifestHash: "e2e-local-hash", permissions: manifest.permissions,
    settings: {}, secretSet: [], enabled: true, effectiveEnabled: true,
    revoked: false, trustAllowed: true, pendingUpdate: null,
    surfaces: world.localSurfaces ?? { search: true, contextMenu: true, dashboard: true, navigation: true, quizTheme: true },
    localFileName: fileName, installedAt: NOW, updatedAt: NOW,
  });
  if (path.endsWith("/v1/plugins/local/preview")) {
    const body = pluginBody();
    const manifest = { ...body.manifest, trust: "community" };
    return jsonBody(route, 200, JSON.stringify({
      ok: true, pluginId: manifest.id, version: manifest.version,
      sourceId: "local", sourceKind: "local", fileName: body.fileName,
      localFileName: body.fileName, trust: "community", manifest,
      manifestHash: "e2e-local-hash", trustAllowed: true, revoked: false,
      updateReasons: [], addedPermissions: [],
      existingInstall: world.localInstall ? {
        sourceId: "local", sourceUrl: world.localInstall.sourceUrl,
        version: world.localInstall.version, enabled: true, sameSource: true,
      } : null,
    }));
  }
  if (path.endsWith("/v1/plugins/local/install")) {
    const body = pluginBody();
    world.localInstall = localInstallOf(body.manifest, body.fileName);
    return jsonBody(route, 201, JSON.stringify({ ok: true, install: world.localInstall }));
  }
  if (path.includes("/v1/plugins/") && path.endsWith("/surfaces")) {
    const body = pluginBody();
    world.localSurfaces = { ...(world.localSurfaces ?? {}), ...body };
    if (world.localInstall) world.localInstall.surfaces = { ...world.localInstall.surfaces, ...body };
    return jsonBody(route, 200, JSON.stringify({ ok: true, install: world.localInstall }));
  }
  if (path.includes("/v1/plugins/") && path.endsWith("/progress")) {
    return jsonBody(route, 200, JSON.stringify({ ok: true, summary: { attempted: 12, correct: 9, flagged: 2 } }));
  }
  if (path.includes("/v1/plugins/") && path.includes("/actions/")) {
    const body = pluginBody();
    const actionId = decodeURIComponent(path.split("/actions/")[1] ?? "");
    const action = world.localInstall?.manifest?.contributes?.actions?.find((a) => a.id === actionId);
    if (!action) return jsonBody(route, 404, JSON.stringify({ error: "Not found" }));
    if (action.kind === "progress" && !body.context?.questionRef) {
      return jsonBody(route, 400, JSON.stringify({ error: "needs question", code: "needs_question_context" }));
    }
    return jsonBody(route, 200, JSON.stringify({ ok: true, kind: action.kind, target: action.target, queued: action.kind === "webhook" }));
  }
  if (path.endsWith("/v1/plugins/catalog")) return jsonBody(route, 200, JSON.stringify({ plugins: [ankiEntry] }));
  if (path.endsWith("/v1/plugins/preview")) {
    return jsonBody(route, 200, JSON.stringify({ ...ankiEntry, trustAllowed: true, revoked: false }));
  }
  if (path.endsWith("/v1/plugins/install")) {
    world.ankiInstalled = true;
    return jsonBody(route, 200, JSON.stringify({ install: ankiInstall }));
  }
  // Toggle / uninstall one install (plugins/_host/api.ts setPluginEnabled /
  // uninstallPlugin). Without these the marketplace switch PATCHed into
  // the 404 below and rolled back, so no flow could ever prove a toggle
  // landed (QC round 2, 2027-01-01). Stateful like the Worker: the next
  // GET /v1/plugins reads the same enabled/removed state back.
  const pluginIdMatch = path.match(/\/v1\/plugins\/([^/]+)$/);
  if (pluginIdMatch && (method === "PATCH" || method === "DELETE")) {
    const pluginId = decodeURIComponent(pluginIdMatch[1]);
    const known = [...defaultInstalls, ankiInstall, ...(world.localInstall ? [world.localInstall] : [])]
      .find((i) => i.pluginId === pluginId);
    if (!known) return jsonBody(route, 404, JSON.stringify({ error: "Not found" }));
    if (method === "DELETE") {
      world.pluginRemoved = [...(world.pluginRemoved ?? []), pluginId];
      if (pluginId === "osler.anki") world.ankiInstalled = false;
      if (world.localInstall?.pluginId === pluginId) world.localInstall = null;
      return jsonBody(route, 200, JSON.stringify({ ok: true, deletedData: true }));
    }
    const body = pluginBody();
    if (typeof body.enabled !== "boolean") {
      return jsonBody(route, 400, JSON.stringify({ error: "enabled must be true or false" }));
    }
    world.pluginEnabled = { ...(world.pluginEnabled ?? {}), [pluginId]: body.enabled };
    return jsonBody(route, 200, JSON.stringify({
      ok: true,
      install: { ...known, enabled: body.enabled, effectiveEnabled: body.enabled },
    }));
  }
  if (path.endsWith("/v1/plugins")) {
    return jsonBody(route, 200, JSON.stringify({
      ok: true, enabled: true, allowedTrust: ["first-party", "reviewed", "community"], anki: ankiLimits,
      sources: [{ id: "official", url: "osler://official-plugins", name: "Osler", official: true }],
      installs: [
        ...defaultInstalls,
        ...(world.ankiInstalled ? [ankiInstall] : []),
        ...(world.localInstall ? [world.localInstall] : []),
      ].filter((i) => !(world.pluginRemoved ?? []).includes(i.pluginId))
        .map((i) => {
          const enabled = world.pluginEnabled?.[i.pluginId] ?? i.enabled;
          return { ...i, enabled, effectiveEnabled: enabled };
        }),
      actions: (world.localInstall?.manifest?.contributes?.actions ?? []).map((a) => ({
        ...a, pluginId: world.localInstall.pluginId, pluginName: world.localInstall.manifest.name,
      })),
      pages: (world.localInstall?.manifest?.contributes?.pages ?? []).map((pg) => ({
        ...pg, pluginId: world.localInstall.pluginId, pluginName: world.localInstall.manifest.name,
      })),
      searchItems: world.localInstall && world.localInstall.surfaces.search !== false
        ? (world.localInstall.manifest.contributes.searchItems ?? []).map((i) => ({
            ...i, pluginId: world.localInstall.pluginId, pluginName: world.localInstall.manifest.name,
          })) : [],
      dashboardCards: world.localInstall && world.localInstall.surfaces.dashboard !== false
        ? (world.localInstall.manifest.contributes.dashboardCards ?? []).map((c) => ({
            ...c, pluginId: world.localInstall.pluginId, pluginName: world.localInstall.manifest.name,
          })) : [],
      navigationPages: world.localInstall && world.localInstall.surfaces.navigation !== false
        ? (world.localInstall.manifest.contributes.pages ?? []).filter((pg) => pg.navigation).map((pg) => ({
            pluginId: world.localInstall.pluginId, pluginName: world.localInstall.manifest.name,
            pageId: pg.id, label: pg.label,
          })) : [],
      quizThemes: world.localInstall && world.localInstall.surfaces.quizTheme !== false
        ? (world.localInstall.manifest.contributes.quizThemes ?? []).map((th) => ({
            ...th, pluginId: world.localInstall.pluginId, pluginName: world.localInstall.manifest.name,
          })) : [],
      extensionPoints: [], permissions: [], events: [],
    }));
  }
  if (path.endsWith("/v1/anki/status")) {
    return jsonBody(route, 200, JSON.stringify({
      ok: true, pluginsEnabled: true, enabled: true, installed: world.ankiInstalled === true, limits: ankiLimits,
      usage: ankiUsage,
      models: { mcq: { id: 1720000000003, name: "Osler MCQ", fields: [], css: "", templates: [] }, written: { id: 1720000000004, name: "Osler Written", fields: [], css: "", templates: [] } },
    }));
  }
  if (path.endsWith("/v1/anki/preview") || path.endsWith("/v1/anki/reserve")) {
    if (!world.ankiInstalled) {
      return jsonBody(route, 403, JSON.stringify({ error: "Anki export is not enabled", code: "anki_not_enabled" }));
    }
    const body = JSON.parse(route.request().postData() || "{}");
    const refs = Array.isArray(body.refs) ? body.refs : [];
    const preview = {
      ok: true, count: refs.length, freeCount: refs.length, paidCount: 0, bytes: 512,
      excluded: [], batches: [{ refs, freeCount: refs.length, paidCount: 0, bytes: 512 }],
      limits: ankiLimits, usage: ankiUsage, decks: ["Osler"], refusal: null,
      notesMeta: refs.map((ref, i) => ({
        identity: `e2e-anki-${i}`, title: "E2E question", model: "mcq", category: "free",
        defaultDeck: "Osler", contentHash: "e2e",
      })),
    };
    if (path.endsWith("/v1/anki/preview")) return jsonBody(route, 200, JSON.stringify(preview));
    return jsonBody(route, 200, JSON.stringify({
      ...preview, reservationId: "e2e-anki-reservation", expiresAt: Date.now() + 3600000,
      notes: [], models: { mcq: { id: 1720000000003, name: "Osler MCQ", fields: [], css: "", templates: [] }, written: { id: 1720000000004, name: "Osler Written", fields: [], css: "", templates: [] } },
    }));
  }
  if (path.endsWith("/v1/anki/reservations/e2e-anki-reservation/apkg")) {
    world.ankiDownloads += 1;
    return route.fulfill({
      status: 200, contentType: "application/octet-stream",
      headers: { "content-disposition": 'attachment; filename="osler-anki.apkg"' },
      // ZIP local-file signature + payload: enough for the browser download
      // path; the Worker's real .apkg contents are covered by vitest.
      body: Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("osler-e2e-apkg")]),
    });
  }

  // Anything else under /v1 is unstubbed. Say so where it happens, remember it
  // for the run-level assertion, and answer 404 so the flow that needed it
  // fails against a missing API rather than an empty screen.
  apiMisses.push(`${method} ${path}`);
  console.error(`[e2e] no stub for ${method} ${path} - add it to scripts/e2e/lib/world.mjs from the type the client declares`);
  return jsonBody(route, 404, JSON.stringify({ error: "no stub for this route" }));
}

/** Install the stub on a context: config first, then every /v1 call. */
export async function installStub(context, { world, role, overrides }) {
  await context.route("**/osler.config.json*", (r) => {
    // `cloud.apiUrl` becomes the page's own origin. It used to be the literal
    // string "same-origin", which the app concatenates into `${apiUrl}/v1/...`
    // and the browser resolves RELATIVE to the current page - so a request made
    // from /admin/content/ became /admin/content/same-origin/v1/sync. The stub
    // matches by suffix, so most of them still answered, which is exactly what
    // made it dangerous: one class of request quietly went somewhere the stub
    // does not serve and read as an app defect.
    const origin = new URL(r.request().url()).origin;
    const config = JSON.parse(JSON.stringify(CONFIG_FOR_TESTS));
    config.cloud.apiUrl = origin;
    return r.fulfill({ json: config });
  });
  await context.route("**/v1/**", (route) => {
    const url = new URL(route.request().url());
    return answer(route, url, world, role, overrides);
  });
}

/** The config the app reads instead of the repo's cloud-off file. */
export const CONFIG_FOR_TESTS = {
  cloud: {
    enabled: true,
    // Overwritten per request with the page's own origin in installStub; the
    // literal below is only the shape a reader sees.
    apiUrl: "https://e2e.invalid",
    syncQbank: true,
    syncFlashcards: true,
    syncContent: true,
    turnstileSiteKey: "",
  },
  site: { name: "Osler" },
};
