#!/usr/bin/env node
/**
 * Quiz/QBank <-> library article linking: `npm run test:related-articles`.
 */
const CLAIM = "runs: related-article resolution and matching over a fixture library tree";
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild", "src/lib/osler/related-articles.ts", "--bundle", "--platform=node",
  "--format=cjs", "--alias:@=./src", "--outfile=out/.related-articles.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const { relatedArticlesFor, resolveArticleRef, articleLeavesOf, mergeRelatedArticles } =
  requireBundle("../out/.related-articles.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

const leaf = (uid, title, extra = {}) => ({ uid, title, type: "library", path: "", items: [], ...extra });
const folder = (uid, title, items) => ({ uid, title, type: "library", path: "", items });
const tree = [
  folder("cardiology", "Cardiology", [
    leaf("cardiology/ischemic-syndrome/st-elevation-mi.md", "ST-Elevation MI"),
    leaf("cardiology/ischemic-syndrome/acute-coronary-syndrome.md", "Acute Coronary Syndrome"),
    leaf("cardiology/heart-failure/heart-failure-reduced-ef.md", "Heart Failure with Reduced EF"),
  ]),
  folder("neurology", "Neurology", [
    leaf("neurology/cerebrovascular/ischemic-stroke.md", "Ischemic Stroke"),
    leaf("other/ischemic-stroke.md", "Ischemic Stroke (other)"),
  ]),
];
const leaves = articleLeavesOf(tree);
eq(leaves.length, 5, "leaves flatten the tree");

// Authored references: full path, no extension, suffix, basename.
eq(resolveArticleRef(leaves, "cardiology/ischemic-syndrome/st-elevation-mi.md")?.uid,
  "cardiology/ischemic-syndrome/st-elevation-mi.md", "exact path resolves");
eq(resolveArticleRef(leaves, "cardiology/ischemic-syndrome/st-elevation-mi")?.uid,
  "cardiology/ischemic-syndrome/st-elevation-mi.md", "extension may be omitted");
eq(resolveArticleRef(leaves, "ischemic-syndrome/st-elevation-mi")?.uid,
  "cardiology/ischemic-syndrome/st-elevation-mi.md", "unique suffix resolves");
eq(resolveArticleRef(leaves, "st-elevation-mi")?.uid,
  "cardiology/ischemic-syndrome/st-elevation-mi.md", "unique basename resolves");
eq(resolveArticleRef(leaves, "ischemic-stroke"), null, "ambiguous basename resolves to nothing");
eq(resolveArticleRef(leaves, "does/not-exist"), null, "missing article resolves to nothing");

// Linked first, in authored order, then matched; no duplicates.
const related = relatedArticlesFor(tree, {
  relatedArticles: ["st-elevation-mi", "missing/one"],
  tags: ["cardiology", "acute-coronary"],
  sourceTitle: "Acute Coronary Questions",
});
eq(related[0]?.kind, "linked", "authored link comes first");
eq(related[0]?.node.uid, "cardiology/ischemic-syndrome/st-elevation-mi.md", "authored link target");
eq(related.filter((r) => r.node.uid === related[0].node.uid).length, 1, "no duplicate of the linked article");
eq(related.some((r) => r.node.uid.endsWith("acute-coronary-syndrome.md") && r.kind === "matched"),
  true, "tag/title match suggests the ACS article");
eq(related.some((r) => r.node.uid.includes("neurology")), false, "unrelated specialty is not suggested");

// A lone folder word is context, not a relation.
eq(relatedArticlesFor(tree, { tags: ["cardiology"] }).length, 0,
  "one shared folder token suggests nothing");
eq(relatedArticlesFor(tree, {}).length, 0, "no signal, no suggestions");
eq(relatedArticlesFor([], { tags: ["stemi"] }).length, 0, "empty library, no suggestions");

// Merge order: question > passage/chapter > pack, deduped, junk dropped.
eq(mergeRelatedArticles(["a"], ["b", "a"], undefined, ["c", ""]), ["a", "b", "c"], "merge dedupes in order");
eq(mergeRelatedArticles(undefined, []), undefined, "empty merge is undefined");

// The picker distinguishes "library still loading" from "no articles":
// the tree starts empty and fills in async, so an empty tree alone must
// not render the empty message (it flashed "No articles available" on
// the trial before the articles arrived).
import { readFileSync } from "node:fs";
const picker = readFileSync("src/components/osler/qbank/article-picker.tsx", "utf8");
eq(picker.includes("loading && tree.length === 0"), true, "picker shows loading state while tree loads");
eq(picker.includes('t("qbank.session.loadingArticles")'), true, "picker loading label is i18n");
const studio = readFileSync("src/components/osler/qbank-studio/index.tsx", "utf8");
eq(studio.includes("useState<ContentTreeNode[] | null>(null)"), true, "article tree starts in loading state");
eq(studio.includes("articlesLoading={articleTree === null}"), true, "loading flag reaches the session");
// The picker paints from the manifest instead of awaiting every article
// body: listAllArticles() walks the leaves fetching frontmatter, so the
// old Promise.all left the picker loading long after the manifest landed.
eq(studio.includes("buildArticleDisplayTree(tree, articlesFromManifestTree(tree))"), true, "picker tree paints from the manifest first");
eq(studio.includes("Promise.all([loadArticleTree(), listAllArticles()])"), false, "picker no longer waits for every article body");
// The tools menu shows the loading label too, not a blank list, while
// the tree is still in flight.
const quizView = readFileSync("src/components/osler/qbank/quiz-view.tsx", "utf8");
eq(quizView.includes("articlesLoading && articleTree.length === 0"), true, "tools menu shows loading state while tree loads");
// The chapters popover must paint above the article modal (z-[60],
// blurred backdrop) that can host the EPUB reader.
const chapters = readFileSync("src/components/osler/epub-chapters.tsx", "utf8");
eq(chapters.includes('className="z-[70] w-[min(24rem'), true, "chapters popover sits above the article modal");
// So must the mobile chapters sheet — scrim and sheet alike, or the
// list paints in the modal's blurred background on phones.
eq(chapters.includes('overlayClassName="z-[70]"'), true, "chapters sheet scrim sits above the article modal");
eq(chapters.includes('className="z-[70] w-[88vw]'), true, "chapters sheet sits above the article modal");
// Tailwind scans comments for class candidates: a literal arbitrary
// value with an ellipsis in a comment generated invalid CSS and 500'd
// every route in dev. Keep such literals out of these files' comments.
eq(chapters.includes("[env("), false, "no env() class literal in chapters comments");
eq(quizView.includes("[env"), false, "no env class literal in quiz-view comments");

if (failures.length) {
  console.error(`FAIL ${CLAIM}`);
  for (const f of failures) console.error(` - ${f}`);
  process.exit(1);
}
console.log(`ok ${CLAIM} (${leaves.length} leaves)`);
