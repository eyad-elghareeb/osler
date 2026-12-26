#!/usr/bin/env node
/**
 * Osler routes and slide direction: `npm run test:navigation`.
 *
 * `routeFor` builds every deep link in the app and `directionFor` picks the
 * slide the user sees. Both fail silently: a dropped or mis-ordered query param
 * opens the wrong pack, exam or settings panel, and a wrong direction plays the
 * page in from the wrong side.
 */
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { runNpx } from "./lib/npx.mjs";

// The module pulls React and Next's router for its hooks; only the pure
// helpers are under test, so those imports are stubbed for the bundle.
// `out/` is gitignored, so the stubs are written here rather than committed.
mkdirSync("out", { recursive: true });
const stubs = {
  ".stub-react.mjs": "export const useCallback = (fn) => fn;\nexport default { useCallback };\n",
  ".stub-next-nav.mjs": "export const usePathname = () => \"/\";\nexport const useRouter = () => ({ push() {} });\n",
  ".stub-native.mjs": "export const pushWithViewTransition = () => {};\nexport const haptic = () => {};\n",
  ".stub-precache.mjs": "export const warmViewData = () => {};\n",
  ".stub-performance.mjs": "export const isConstrainedDevice = () => false;\n",
};
for (const [name, body] of Object.entries(stubs)) writeFileSync(`out/${name}`, body);

runNpx([
  "esbuild", "src/lib/osler/navigation.ts", "--bundle", "--platform=node", "--format=cjs",
  "--alias:@=./src",
  "--alias:react=./out/.stub-react.mjs",
  "--alias:next/navigation=./out/.stub-next-nav.mjs",
  "--alias:@/lib/osler/native=./out/.stub-native.mjs",
  "--alias:@/lib/osler/precache=./out/.stub-precache.mjs",
  "--alias:@/lib/osler/performance=./out/.stub-performance.mjs",
  "--outfile=out/.navigation.cjs", "--log-level=error",
]);

runNpx([
  "esbuild", "src/lib/osler/safe-local-path.ts", "--bundle", "--platform=node", "--format=cjs",
  "--outfile=out/.safe-local-path.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const { routeFor, directionFor, VIEW_ORDER, safeReturnPath } = requireBundle("../out/.navigation.cjs");
const { isSafeLocalPath } = requireBundle("../out/.safe-local-path.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

// --- routes without params -------------------------------------------------
eq(routeFor("dashboard"), "/", "the dashboard is the site root");
eq(routeFor("learn"), "/learn/", "learn keeps its trailing slash");
eq(routeFor("library"), "/library/", "library with no params has no query string");
eq(routeFor("pdfs"), "/pdfs/", "pdfs with no params has no query string");
eq(routeFor("qbank"), "/qbank/", "qbank with no params has no query string");
eq(routeFor("flashcards"), "/flashcards/", "flashcards with no params");
eq(routeFor("osce"), "/osce/", "osce with no params");
eq(routeFor("videos"), "/videos/", "videos with no params");
eq(routeFor("study-tracker"), "/study-tracker/", "study-tracker");
eq(routeFor("notes"), "/notes/", "notes with no params");
eq(routeFor("profile"), "/profile/", "profile");
eq(routeFor("settings"), "/settings/", "settings with no params");

// A param that is present but empty is the same as absent: an empty string must
// not produce a `?uid=` that the page then reads as a real (broken) id.
eq(routeFor("library", { uid: "" }), "/library/", "an empty uid adds no query");
eq(routeFor("qbank", { tab: "" }), "/qbank/", "an empty tab adds no query");
eq(routeFor("settings", { section: "" }), "/settings/", "an empty section adds no query");

// --- library ---------------------------------------------------------------
eq(routeFor("library", { uid: "pack-1" }), "/library/?uid=pack-1", "a pack uid is carried in the query");
eq(
  routeFor("library", { uid: "pack-1", article: "cardiology/stemi.md" }),
  "/library/?uid=pack-1&article=cardiology%2Fstemi.md",
  "the article path is encoded and follows the uid",
);
eq(routeFor("library", { article: "stemi.md" }), "/library/?article=stemi.md", "an article with no pack still opens");

// --- pdfs ------------------------------------------------------------------
eq(routeFor("pdfs", { article: "ent/ENT E-book.pdf" }), "/pdfs/?article=ent%2FENT+E-book.pdf", "a PDF path is encoded");
eq(routeFor("pdfs", { uid: "library-a" }), "/pdfs/?uid=library-a", "a PDF pack uid is carried in the query");
eq(
  routeFor("pdfs", { article: "ent/book.pdf", from: "/library/?uid=ent" }),
  "/pdfs/?article=ent%2Fbook.pdf&from=%2Flibrary%2F%3Fuid%3Dent",
  "where a PDF was opened from rides along, so leaving returns there",
);
eq(routeFor("pdfs", { article: "ent/book.pdf", from: "https://evil.example/" }), "/pdfs/?article=ent%2Fbook.pdf",
  "an off-site return path is dropped, never an open redirect");
eq(routeFor("pdfs", { article: "ent/book.pdf", from: "//evil.example/" }), "/pdfs/?article=ent%2Fbook.pdf",
  "a protocol-relative return path is dropped");
eq(safeReturnPath("/learn/"), "/learn/", "a same-origin path is a return path");
eq(safeReturnPath("\\evil.example"), null, "a backslash path is not a return path");
eq(safeReturnPath(null), null, "no return path is no return path");
// The URL parser strips tabs and newlines anywhere in the string, so
// "/\t/evil.example" resolves to https://evil.example/ — a protocol-relative
// host wearing a control character. A shared ?from=/%09/evil.example link
// must not turn the reader's back button into that redirect.
for (const [spelling, label] of [["/\t/evil.example/", "tab"], ["/\n/evil.example/", "newline"], ["/\r/evil.example/", "carriage return"], ["/\t\\evil.example/", "tab then backslash"]]) {
  eq(safeReturnPath(spelling), null, `a ${label}-spelled protocol-relative return path is dropped`);
  eq(routeFor("pdfs", { article: "ent/book.pdf", from: spelling }), "/pdfs/?article=ent%2Fbook.pdf",
    `a ${label}-spelled return path never rides into a PDF link`);
  // The same spelling in a post-login ?next= is the same redirect.
  eq(isSafeLocalPath(spelling), false, `a ${label}-spelled protocol-relative next path is refused`);
}

// --- post-login next ---------------------------------------------------------
eq(isSafeLocalPath("/"), true, "the site root is a safe next path");
eq(isSafeLocalPath("/qbank/?tab=exams"), true, "an app route with a query is a safe next path");
eq(isSafeLocalPath("//evil.example/"), false, "a protocol-relative next path is refused");
eq(isSafeLocalPath("/\\evil.example/"), false, "a backslash next path is refused");
eq(isSafeLocalPath("https://evil.example/"), false, "an absolute next URL is refused");
eq(isSafeLocalPath("/login"), false, "next=/login would loop and is refused");
eq(isSafeLocalPath(null), false, "no next path is not a safe next path");

// --- qbank -----------------------------------------------------------------
eq(routeFor("qbank", { uid: "pack-1" }), "/qbank/?uid=pack-1", "a qbank pack uid");
eq(routeFor("qbank", { folder: "f-1" }), "/qbank/?folder=f-1", "a folder deep link");
eq(routeFor("qbank", { resume: true }), "/qbank/?resume=1", "resume is a flag written as 1");
eq(routeFor("qbank", { examLaunch: true }), "/qbank/?examLaunch=1", "examLaunch is a flag written as 1");
eq(routeFor("qbank", { review: "s-1" }), "/qbank/?review=s-1", "a review session id");
eq(routeFor("qbank", { retake: "s-1" }), "/qbank/?retake=s-1", "a retake session id");
eq(routeFor("qbank", { resume: false }), "/qbank/", "a false flag is not written at all");

// An exam deep link must land on the Exams tab, or the user arrives on the
// hub's default tab with the exam they tapped nowhere in sight.
eq(routeFor("qbank", { exam: "e-1" }), "/qbank/?exam=e-1&tab=exams", "an exam id implies the exams tab");
eq(routeFor("qbank", { attempt: "a-1" }), "/qbank/?attempt=a-1&tab=exams", "an attempt id implies the exams tab");
eq(
  routeFor("qbank", { exam: "e-1", attempt: "a-1" }),
  "/qbank/?exam=e-1&attempt=a-1&tab=exams",
  "exam and attempt travel together",
);
// An explicit tab wins, but the focus params still ride along so the page can
// surface the tab the exam lives on.
eq(
  routeFor("qbank", { tab: "tracker", exam: "e-1" }),
  "/qbank/?tab=tracker&exam=e-1",
  "an explicit tab is kept as given",
);
eq(
  routeFor("qbank", { uid: "pack-1", tab: "exams", exam: "e-1", attempt: "a-1" }),
  "/qbank/?uid=pack-1&tab=exams&exam=e-1&attempt=a-1",
  "every qbank param survives together",
);

// --- flashcards, osce, videos, notes --------------------------------------
eq(routeFor("flashcards", { uid: "deck 1" }), "/flashcards/?uid=deck%201", "a flashcard pack uid is encoded");
eq(routeFor("osce", { uid: "station-1" }), "/osce/?uid=station-1", "an osce station uid");
eq(routeFor("videos", { uid: "pack-1" }), "/videos/?uid=pack-1", "a video pack uid");
eq(
  routeFor("videos", { uid: "pack-1", video: "v-1" }),
  "/videos/?uid=pack-1&video=v-1",
  "a single video keeps its pack",
);
eq(routeFor("notes", { note: "n-1" }), "/notes/?note=n-1", "a note deep link");
eq(routeFor("notes", { note: "n-1", folder: "f-1" }), "/notes/?note=n-1&folder=f-1", "note and folder together");

// --- settings --------------------------------------------------------------
eq(routeFor("settings", { section: "language" }), "/settings/?section=language", "a settings section");
eq(routeFor("settings", { ticket: "t-1" }), "/settings/?ticket=t-1", "a support ticket");
eq(
  routeFor("settings", { section: "support", thread: "th-1" }),
  "/settings/?section=support&thread=th-1",
  "a support thread",
);
// A thread is the more specific target: opening it must not also carry the
// ticket id, which would leave the panel pointing at the ticket list.
eq(
  routeFor("settings", { thread: "th-1", ticket: "t-1" }),
  "/settings/?thread=th-1",
  "a thread wins over a ticket",
);
eq(
  routeFor("settings", { section: "support", ticket: "t-1" }),
  "/settings/?section=support&ticket=t-1",
  "a ticket still carries when there is no thread",
);

// --- direction -------------------------------------------------------------
eq(directionFor("qbank", "qbank"), "none", "staying on a view is not a transition");
eq(directionFor("dashboard", "qbank"), "forward", "moving down the order slides forward");
eq(directionFor("qbank", "dashboard"), "backward", "moving up the order slides back");
eq(directionFor("dashboard", "settings"), "forward", "the far end of the order is still forward");
eq(directionFor("settings", "dashboard"), "backward", "and coming back from it is backward");
eq(directionFor("library", "flashcards"), "forward", "adjacent views slide forward");
eq(directionFor("flashcards", "library"), "backward", "and backward the other way");
// An unknown view sorts past every known one, so it is always a push and
// leaving it is always a pop, rather than silently reading as the dashboard.
eq(directionFor("dashboard", "not-a-view"), "forward", "an unknown view is entered forward");
eq(directionFor("not-a-view", "settings"), "backward", "and left backward");

// --- the order itself ------------------------------------------------------
eq(VIEW_ORDER[0], "dashboard", "the dashboard leads the order");
eq(new Set(VIEW_ORDER).size, VIEW_ORDER.length, "the order has no duplicates");
eq(VIEW_ORDER.length, 12, "every top-level view is in the order (update this when a view is added)");

if (failures.length) {
  console.error(`test:navigation - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:navigation - ok");
