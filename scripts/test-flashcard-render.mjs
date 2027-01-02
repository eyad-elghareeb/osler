#!/usr/bin/env node
/**
 * Flashcard faces: `npm run test:flashcard-render`.
 *
 * `src/lib/osler/flashcard-render.ts` is what every surface renders a card
 * through (student studio, review, admin preview). Two of its jobs fail
 * silently and badly:
 *
 *  - a cloze that reveals when it should be blanked shows the student the
 *    answer before they recall it, which is the whole exercise gone;
 *  - an image base resolved against the wrong folder renders a broken image
 *    that looks like a genuinely missing asset.
 *
 * It had no test. The assertions below pin the cloze contract (only the active
 * deletion is blanked, a hint becomes its label, repeats of one index reveal
 * together, malformed braces stay literal) and the image plumbing.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/flashcard-render.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", "--outfile=out/.flashcard-render.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const { renderCloze, renderCardMarkdown, asImageList, collectInlineImageSrcs } = requireBundle("../out/.flashcard-render.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

const BASE = "packs/p1/";
const BLANK = '<span class="cloze-blank">[&hellip;]</span>';
const blank = (label) => `<span class="cloze-blank">[${label}]</span>`;
const answer = (html) => `<span class="cloze-answer">${html}</span>`;

// --- cloze reveal contract ------------------------------------------------
eq(renderCloze("{{c1::answer}}", 1, false, BASE), BLANK, "the active deletion is blanked while recalling");
eq(renderCloze("{{c1::answer}}", 1, true, BASE), answer("answer"), "the active deletion is highlighted once revealed");
eq(renderCloze("{{c1::answer::hint}}", 1, false, BASE), blank("hint"), "a hint becomes the blank's label");
eq(renderCloze("{{c1::answer::hint}}", 1, true, BASE), answer("answer"), "a revealed deletion shows the answer, not the hint");

// Only the ACTIVE index is blanked; every other deletion shows its answer.
eq(renderCloze("{{c1::a}} and {{c2::b}}", 1, false, BASE), `${BLANK} and b`, "with c1 active, c2 shows its answer");
eq(renderCloze("{{c1::a}} and {{c2::b}}", 2, false, BASE), `a and ${BLANK}`, "with c2 active, c1 shows its answer");
eq(renderCloze("{{c1::a}} x {{c1::b}}", 1, false, BASE), `${BLANK} x ${BLANK}`, "two deletions of the same index reveal together");
eq(renderCloze("{{c0::a}}", 1, false, BASE), "a", "an inactive c0 shows its answer");

// The answer and the surrounding copy are rendered as the same markdown subset.
eq(renderCloze("{{c1::**bold**}}", 1, true, BASE), answer("<strong>bold</strong>"), "markdown inside an answer is rendered");
eq(renderCloze("**bold** {{c1::x}}", 1, false, BASE), `<strong>bold</strong> ${BLANK}`, "markdown around a deletion is rendered");
eq(renderCloze("plain text", 1, false, BASE), "plain text", "text without deletions is left to the renderer");
eq(renderCloze("{{c1::![](ecg.png)}}", 1, true, BASE),
  answer(`<img src="/osler-content/flashcard/${BASE}images/ecg.png" alt="" loading="lazy" decoding="async" class="max-h-96 w-auto min-h-24 rounded-lg mx-auto my-2 cursor-zoom-in bg-muted/40">`),
  "an image inside a revealed answer resolves against the pack");
eq(renderCloze("{{c1::a }} b}}", 1, false, BASE), `${BLANK} b}}`, "malformed braces leave the remainder literal");

// --- card markdown and the asset base ------------------------------------
eq(renderCardMarkdown("**hi**", BASE), "<strong>hi</strong>", "card markdown uses the shared renderer");
eq(
  renderCardMarkdown("![](ecg.png)", { resolveAsset: () => "https://r2.test/draft.png" }),
  '<img src="https://r2.test/draft.png" alt="" loading="lazy" decoding="async" class="max-h-96 w-auto min-h-24 rounded-lg mx-auto my-2 cursor-zoom-in bg-muted/40">',
  "an injected resolver wins over the pack base",
);

// --- image field normalisation -------------------------------------------
eq(asImageList(undefined), [], "no field, no images");
eq(asImageList("ecg.png"), [{ src: "ecg.png" }], "a legacy bare string becomes an image");
eq(asImageList(["a.png", { src: "b.png" }]), [{ src: "a.png" }, { src: "b.png" }], "legacy and canonical forms mix");
eq(asImageList([{ src: "a.png", caption: "keep" }]), [{ src: "a.png", caption: "keep" }], "extra fields survive");
eq(asImageList([{ src: "" }, { src: "   " }, null, 42, { notSrc: 1 }]), [], "entries without a usable src are dropped");
eq(asImageList([""]), [], "an empty string is dropped");

// --- inline image discovery ----------------------------------------------
const card = {
  front: "![](one.png) and <img src='two.png'>",
  back: "![](one.png)",
  extra: "![alt](three.png)",
  image: "four.png",
  backImage: [{ src: "five.png" }],
};
eq(collectInlineImageSrcs(card), ["one.png", "two.png", "three.png", "four.png", "five.png"], "inline and structured images, in order, deduplicated");
eq(collectInlineImageSrcs({}), [], "a card with no images collects nothing");

// A forged CLZ token in the card text must not duplicate the deletion.
eq(renderCloze("{{c1::answer}} \u0000CLZ0\u0000", 1, false, BASE), `${BLANK} `, "forged CLZ token does not duplicate the deletion");

if (failures.length) {
  console.error(`test:flashcard-render - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:flashcard-render - ok");
