#!/usr/bin/env node
/**
 * Deep links: `npm run test:deep-link`.
 *
 * `linkToRoute` / `contentHref` / `routeForContentNode` are the only places
 * that turn a stored link (`{ kind, uid }`) into a route, so a mistake here
 * opens the wrong content from the tracker, the curriculum editor, search, or
 * a shared URL — the user's "Copy link" then hands a colleague the wrong page.
 *
 * Two id spaces share one `uid` field: a PACK id (engine-prefixed, e.g.
 * `video-…`) and an ITEM id inside a pack. A video's stable id is
 * `<packUid>::<rawId>`, which STARTS with a pack uid, so the `::` test has to
 * come before the prefix test — get that order wrong and every video resolves
 * as its own pack. That ordering is pinned here, along with the trailing-slash
 * rule for share URLs (static export serves `/library/`, not `/library`, and a
 * slashless link 404s on some hosts) and the library leaf-vs-folder split.
 */
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.deep-link.cjs";
runNpx(
  ["esbuild", "src/lib/osler/deep-link.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", `--outfile=${OUT}`, "--log-level=error"],
);

const {
  isPackUid,
  linkToRoute,
  contentHref,
  routeForContentNode,
  absoluteDeepLink,
  ctxLinkAttrs,
  resolveContentLink,
  syncUrlParam,
  cloudAuthTicketFromHash,
} = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

// --- isPackUid: pack vs item ----------------------------------------------
for (const uid of ["quiz-a", "bank-a", "written-a", "mixed-a", "flashcard-a", "video-a", "library-a", "osce-a"]) {
  eq(isPackUid(uid), true, `pack ${uid}`);
}
for (const uid of ["", null, undefined, "notes.md", "random-id", "tracker-link"]) {
  eq(isPackUid(uid), false, `not a pack ${JSON.stringify(uid)}`);
}
// The ordering that matters: a video's stable id begins with its pack uid.
eq(isPackUid("video-a::raw-1"), false, "video item id is not a pack");
eq(isPackUid("video-a::raw-1::source"), false, "video item id with source is not a pack");
eq(isPackUid("library-a/chapter/notes.md"), false, "article path is not a pack");
eq(isPackUid("library-a/notes.md"), false, "single-file article path is not a pack");

// --- linkToRoute: kind -> view + params -----------------------------------
eq(linkToRoute({ kind: "qbank", uid: "bank-a" }), { view: "qbank", params: { uid: "bank-a" } }, "qbank pack");
eq(linkToRoute({ kind: "flashcard", uid: "flashcard-a" }), { view: "flashcards", params: { uid: "flashcard-a" } }, "flashcard pack");
eq(linkToRoute({ kind: "osce", uid: "osce-a" }), { view: "osce", params: { uid: "osce-a" } }, "osce pack");
eq(linkToRoute({ kind: "video", uid: "video-a" }), { view: "videos", params: { uid: "video-a" } }, "video pack opens the pack");
eq(linkToRoute({ kind: "video", uid: "video-a::raw-1" }), { view: "videos", params: { video: "video-a::raw-1" } }, "video item opens the item");
eq(linkToRoute({ kind: "library", uid: "library-a" }), { view: "library", params: { uid: "library-a" } }, "library pack opens the pack");
eq(linkToRoute({ kind: "library", uid: "library-a/notes.md" }), { view: "library", params: { article: "library-a/notes.md" } }, "article opens the article");
eq(
  linkToRoute({ kind: "library", uid: "library-a/ENT book.pdf" }),
  { view: "pdfs", params: { article: "library-a/ENT book.pdf" } },
  "a PDF link opens the PDFs section, not the Library",
);
eq(linkToRoute({ kind: "external", url: "https://example.test" }), null, "external has no app route");
eq(linkToRoute({ kind: "nonsense", uid: "x" }), null, "unknown kind has no route");
eq(linkToRoute({ kind: "video" }), { view: "videos", params: { video: "" } }, "missing uid does not throw");

// --- contentHref: the shareable path --------------------------------------
eq(contentHref({ kind: "external", url: "https://example.test/a" }), "https://example.test/a", "external keeps its url");
eq(contentHref({ kind: "external" }), "#", "external without a url");
eq(contentHref({ kind: "nonsense", uid: "x" }), "#", "unroutable link");
eq(contentHref({ kind: "library", uid: "library-a/notes.md" }), "/library/?article=library-a%2Fnotes.md", "article href is encoded");
eq(contentHref({ kind: "video", uid: "video-a" }), "/videos/?uid=video-a", "video pack href");

// --- routeForContentNode: leaf vs folder ----------------------------------
eq(
  routeForContentNode({ type: "library", uid: "library-a", path: "library-a/", files: ["notes.md"] }),
  "/library/?article=library-a%2Fnotes.md",
  "library leaf links to its file",
);
eq(
  routeForContentNode({ type: "library", uid: "library-a", path: "library-a/", files: ["cover.png", "guide.pdf", "notes.md"] }),
  "/library/?article=library-a%2Fnotes.md",
  "a leaf holding both opens its text article, and still skips images",
);
eq(
  routeForContentNode({ type: "library", uid: "library-a", path: "library-a/", files: ["guide.pdf"] }),
  "/pdfs/?article=library-a%2Fguide.pdf",
  "a PDF leaf links into the PDFs section",
);
eq(
  routeForContentNode({ type: "library", uid: "library-a", files: ["cover.png"] }),
  "/library/?uid=library-a",
  "library with no article file links to the pack",
);
eq(routeForContentNode({ type: "library", uid: "library-a" }), "/library/?uid=library-a", "library folder links to the pack");
eq(routeForContentNode({ type: "video", uid: "video-a" }), "/videos/?uid=video-a", "video node links to the pack");
eq(routeForContentNode({ type: "flashcard", uid: "flashcard-a" }), "/flashcards/?uid=flashcard-a", "flashcard node");
eq(routeForContentNode({ type: "osce", uid: "osce-a" }), "/osce/?uid=osce-a", "osce node");
eq(routeForContentNode({ type: "qbank", uid: "bank-a" }), "/qbank/?uid=bank-a", "qbank node");

// --- absoluteDeepLink: the trailing-slash rule ----------------------------
globalThis.window = { location: { origin: "https://osler.test" } };
eq(absoluteDeepLink("/library?article=notes.md"), "https://osler.test/library/?article=notes.md", "adds the trailing slash");
eq(absoluteDeepLink("/library/?article=notes.md"), "https://osler.test/library/?article=notes.md", "keeps an existing slash");
eq(absoluteDeepLink("/"), "https://osler.test/", "root stays root");
eq(absoluteDeepLink("/qbank?uid=bank-a&tab=exams"), "https://osler.test/qbank/?uid=bank-a&tab=exams", "keeps every param");
eq(absoluteDeepLink("/videos?video=video-a%3A%3Araw-1"), "https://osler.test/videos/?video=video-a%3A%3Araw-1", "keeps an encoded item id");
eq(absoluteDeepLink("/library/?article=notes.md#top"), "https://osler.test/library/?article=notes.md#top", "keeps the hash");

// --- ctxLinkAttrs: the card's declared link -------------------------------
eq(ctxLinkAttrs(null), {}, "no link, no attributes");
eq(ctxLinkAttrs(undefined, "Title"), {}, "undefined link ignores the title");
eq(ctxLinkAttrs("/library/?article=a.md"), { "data-ctx-link": "/library/?article=a.md" }, "link without title");
eq(
  ctxLinkAttrs("/library/?article=a.md", "Ace inhibitors"),
  { "data-ctx-link": "/library/?article=a.md", "data-ctx-title": "Ace inhibitors" },
  "link with title",
);

// --- resolveContentLink: reading it back off a card -----------------------
const fakeCard = (attrs) => ({
  closest: () => ({ getAttribute: (name) => (name in attrs ? attrs[name] : null) }),
});
eq(
  resolveContentLink(fakeCard({ "data-ctx-link": "/library?article=a.md", "data-ctx-title": "Ace" })),
  { href: "https://osler.test/library/?article=a.md", title: "Ace" },
  "card link resolves to an absolute url",
);
eq(
  resolveContentLink(fakeCard({ "data-ctx-link": "/qbank?uid=bank-a" })),
  { href: "https://osler.test/qbank/?uid=bank-a", title: null },
  "card link without a title",
);
// A planted data-ctx-link (authored markup that survives a renderer) must
// not turn Copy/Share into an off-origin or script link wearing the card's
// title: protocol-relative, backslash, absolute and scheme spellings —
// including the control-prefixed forms the URL parser compacts — resolve
// to no link at all, and absoluteDeepLink itself stays on-origin.
for (const planted of [
  "//evil.example/phish",
  "/\\evil.example/phish",
  "https://evil.example/phish",
  "javascript:alert(1)",
  "\u0001//evil.example/phish",
  "/\t/evil.example/phish",
  "library/?article=a.md",
]) {
  eq(resolveContentLink(fakeCard({ "data-ctx-link": planted, "data-ctx-title": "Ace" })), null, `planted link refused: ${JSON.stringify(planted)}`);
  eq(absoluteDeepLink(planted), "https://osler.test/", `absoluteDeepLink stays on-origin: ${JSON.stringify(planted)}`);
}
eq(resolveContentLink(fakeCard({})), null, "card without a link");
eq(resolveContentLink(null), null, "no target");
eq(resolveContentLink({}), null, "target with no card");

// --- syncUrlParam: the address bar is the source of truth -----------------
const replaced = [];
const location = { href: "https://osler.test/library/?article=a.md&x=1#top" };
globalThis.window = {
  location,
  history: {
    replaceState: (_state, _title, url) => {
      replaced.push(url);
      // replaceState rewrites the address bar; mirror that so the next call
      // reads the URL it just wrote, as the browser would.
      location.href = `https://osler.test${url}`;
    },
  },
};
syncUrlParam("uid", "library-b");
eq(replaced.at(-1), "/library/?article=a.md&x=1&uid=library-b#top", "sets a param and keeps the hash");
syncUrlParam("article", null);
eq(replaced.at(-1), "/library/?x=1&uid=library-b#top", "null removes the param");

// --- cloudAuth ticket fragment -------------------------------------------
// A malformed percent-escape in the ticket must read as a failed sign-in,
// not throw out of the session effect and trap the form behind the
// signing-in overlay until its 30s safety timer.
eq(cloudAuthTicketFromHash("#cloudAuth=abc%20def"), "abc def", "ticket decodes");
eq(cloudAuthTicketFromHash("#cloudAuth=%zz"), null, "malformed ticket is null, not a throw");
eq(cloudAuthTicketFromHash("#other=1"), undefined, "no ticket fragment");
eq(cloudAuthTicketFromHash(""), undefined, "empty hash");

if (failures.length) {
  console.error(`test:deep-link - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:deep-link - ok");
