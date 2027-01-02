#!/usr/bin/env node
/**
 * Quiz rich text: `npm run test:richtext`.
 *
 * `renderRichText` is what turns authored question stems, choices, explanations
 * and passages into the HTML a student reads, without the full article
 * pipeline. Two things it must get right:
 *
 *  - Safety: authored content is escaped and every URL is scheme-checked, so a
 *    `javascript:` link or a raw `<script>` can never reach the page.
 *  - Fidelity: the markdown subset it claims to support (bold, italic, code,
 *    links, images, line breaks, GFM tables) has to render the same way the
 *    full pipeline renders it. A table that is not recognised is shown to the
 *    student as raw pipes and dashes, which is why the single-column case is
 *    pinned here: GFM allows `|---|`, and remark-gfm (the article pipeline)
 *    renders it, so this subset has to as well.
 */
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.richtext.cjs";
runNpx(
  ["esbuild", "src/lib/osler/richtext.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", `--outfile=${OUT}`, "--log-level=error"],
);

// The asset resolver prefers the Worker URL whenever the instance is
// cloud-enabled, and `NEXT_PUBLIC_CLOUD_API_URL` in the environment is part of
// that decision (content-url.ts reads it first). Inheriting whatever the machine
// exports made every URL assertion below fail on a cloud-enabled checkout while
// CI, which exports nothing, stayed green. Pin it per case instead and cover both
// bases: bundled /osler-content/ paths and Worker /v1/content/ paths.
const requireBundle = createRequire(import.meta.url);
const loadRichtext = () => {
  const resolved = requireBundle.resolve(`../${OUT}`);
  delete requireBundle.cache[resolved];
  return requireBundle(resolved);
};
const ambientCloudUrl = process.env.NEXT_PUBLIC_CLOUD_API_URL;
process.env.NEXT_PUBLIC_CLOUD_API_URL = "";
const { renderRichText, renderTables, resolveContentAsset } = loadRichtext();

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const has = (actual, needle, label) => {
  if (!String(actual).includes(needle)) failures.push(`${label}: expected to contain ${JSON.stringify(needle)}, got ${JSON.stringify(actual)}`);
};
const lacks = (actual, needle, label) => {
  if (String(actual).includes(needle)) failures.push(`${label}: expected NOT to contain ${JSON.stringify(needle)}, got ${JSON.stringify(actual)}`);
};

const CAT = "qbank";
const PACK = "packs/q1/";
const render = (text, opts) => renderRichText(text, CAT, PACK, opts);
const packUrl = (rel) => `/osler-content/qbank/${PACK}${rel}`;
const IMG_ATTRS = 'loading="lazy" decoding="async" class="max-h-96 w-auto min-h-24 rounded-lg mx-auto my-2 cursor-zoom-in bg-muted/40"';
const img = (src, alt = "") => `<img src="${src}" alt="${alt}" ${IMG_ATTRS}>`;

// --- inline formatting ----------------------------------------------------
eq(render("**bold** and *it* and `code`"), "<strong>bold</strong> and <em>it</em> and <code>code</code>", "bold, italic, code");
eq(render("line1\nline2"), "line1<br>line2", "newlines become breaks");
eq(render("line1\\\nline2"), "line1<br>line2", "a trailing line-continuation backslash is dropped");
eq(render("costs $5 and $10"), "costs $5 and $10", "dollar signs are left alone");

// --- escaping and scheme safety ------------------------------------------
eq(render("<script>alert(1)</script>"), "&lt;script&gt;alert(1)&lt;/script&gt;", "raw html is escaped");
eq(render('a "quoted" b'), "a &quot;quoted&quot; b", "quotes are escaped");
eq(render("a & b"), "a &amp; b", "ampersands are escaped");
eq(render("[click](javascript:alert(1))"), "[click](javascript:alert(1))", "a javascript: link is never made an anchor");
eq(render("[click](https://x.test/a)"), '<a href="https://x.test/a" target="_blank" rel="noopener noreferrer nofollow">click</a>', "https link");
eq(render("[rel](/library/x)"), "[rel](/library/x)", "the subset only links absolute http(s) urls");
eq(render("<img src=x onerror=alert(1)>"), "&lt;img src=x onerror=alert(1)&gt;", "an unquoted img src is escaped as text");

// --- images ---------------------------------------------------------------
eq(render("![](ecg.png)"), img(packUrl("images/ecg.png")), "bare filename resolves into the pack images/ folder");
eq(render("![A](figures/ecg.png)"), img(packUrl("figures/ecg.png"), "A"), "nested path keeps its shape");
eq(render("![A](https://cdn.test/a.png)"), img("https://cdn.test/a.png", "A"), "absolute url untouched");
eq(render("![A](/img/a.png)"), img("/img/a.png", "A"), "root-relative url untouched");
has(render("![A](data:image/png;base64,AAA)"), "data:image/png;base64,AAA", "data:image is allowed");
eq(render("![x](javascript:alert(1))"), ")", "a javascript: image is dropped (the regex stops at the first paren)");
// Control-character spellings: the URL parser strips tabs/newlines and
// leading C0 controls, so these ARE javascript:/data:text/html to the
// browser — the scheme verdict must read the compact form.
eq(render("![x](\u0001javascript:alert)"), "", "a control-prefixed javascript: image is dropped");
eq(render('<img src="java\tscript:alert(1)">'), "", "a tab-split javascript: image is dropped");
eq(render('<img src="\u0001data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">'), "", "a control-prefixed data:text/html image is dropped");
eq(render('<img src="my image.png">'), img(packUrl("images/my image.png")), "a relative filename with spaces still resolves");
eq(render('<img alt="A" src="ecg.png">'), img(packUrl("images/ecg.png"), "A"), "html img with an alt");
eq(render('<img src="ecg.png">'), img(packUrl("images/ecg.png")), "html img without an alt");
eq(render("![A](ecg.png)", { resolveAsset: () => null }), "", "resolveAsset returning null drops the image");
eq(render("![A](ecg.png)", { imageSrc: () => "media/ecg.png" }), img("media/ecg.png", "A"), "imageSrc rewrites the resolved url");
eq(render("![A](ecg.png)", { resolveAsset: (src) => `r2://${src}` }), img("r2://ecg.png", "A"), "resolveAsset replaces the default resolver");

// --- tables ---------------------------------------------------------------
const table = (head, body) => `<div class="osler-table-scroll"><table class="osler-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
eq(
  render("| a | b |\n|---|---|\n| 1 | 2 |"),
  table('<th scope="col">a</th><th scope="col">b</th>', '<tr><td class="numeric">1</td><td class="numeric">2</td></tr>'),
  "two-column table",
);
// GFM allows a single-column table; the article pipeline renders it, so a quiz
// stem must not show the student raw pipes and dashes.
eq(
  render("| Finding |\n|---|\n| Murmur |"),
  table('<th scope="col">Finding</th>', '<tr><td>Murmur</td></tr>'),
  "single-column table",
);
eq(
  render("| Finding |\n|---|"),
  `<div class="osler-table-scroll"><table class="osler-table"><thead><tr><th scope="col">Finding</th></tr></thead></table></div>`,
  "single-column header without a body",
);
eq(
  render("| a | b |\n|:--|--:|\n| 1 | 2 |"),
  table('<th scope="col">a</th><th scope="col" style="text-align:end">b</th>', '<tr><td class="numeric">1</td><td class="numeric" style="text-align:end">2</td></tr>'),
  "column alignment",
);
eq(
  render("| a | b |\n|:-:|:-:|\n| 1 | 2 |"),
  table('<th scope="col" style="text-align:center">a</th><th scope="col" style="text-align:center">b</th>', '<tr><td class="numeric" style="text-align:center">1</td><td class="numeric" style="text-align:center">2</td></tr>'),
  "centered columns",
);
eq(
  render("| a | b |\n|---|---|\n| 1 |"),
  table('<th scope="col">a</th><th scope="col">b</th>', '<tr><td class="numeric">1</td><td></td></tr>'),
  "a short row is padded",
);
eq(
  render("| a | b |\n|---|---|\n| 1 | 2 | 3 |"),
  table('<th scope="col">a</th><th scope="col">b</th>', '<tr><td class="numeric">1</td><td class="numeric">2</td></tr>'),
  "a long row is trimmed to the header",
);
eq(
  render("| a \\| b | c |\n|---|---|\n| 1 | 2 |"),
  table('<th scope="col">a | b</th><th scope="col">c</th>', '<tr><td class="numeric">1</td><td class="numeric">2</td></tr>'),
  "an escaped pipe stays inside its cell",
);
eq(
  render("| **a** | b |\n|---|---|\n| *1* | 2 |"),
  table('<th scope="col"><strong>a</strong></th><th scope="col">b</th>', '<tr><td><em>1</em></td><td class="numeric">2</td></tr>'),
  "inline formatting survives inside cells",
);
eq(render("text\n---\nmore"), "text<br>---<br>more", "a bare --- is a rule, not a table");
eq(render("| a |\n---\n| 1 |"), "| a |<br>---<br>| 1 |", "a delimiter row needs its pipes");
eq(render("no pipes here"), "no pipes here", "text without pipes is untouched");
eq(renderTables("| a |\n|---|\n| 1 |").startsWith('<div class="osler-table-scroll">'), true, "renderTables is exported and usable on its own");

// --- plainFallback: markup the subset cannot render -----------------------
eq(render("### Dose", { plainFallback: true }), "Dose", "heading hashes are dropped in the fallback");
eq(render("$$P_1 = a/(a+c)$$", { plainFallback: true }), "P_1 = a/(a+c)", "display math delimiters are dropped, the formula kept");
eq(render("$a_1$ and $5 and $10", { plainFallback: true }), "a_1 and $5 and $10", "inline math is unwrapped but currency stays");
has(render("```\n$$literal$$\n```", { plainFallback: true }), "$$literal$$", "math inside a fence is not stripped (the subset has no code blocks)");
eq(render("### Dose"), "### Dose", "without the fallback the authored text is untouched");

// --- resolveContentAsset --------------------------------------------------
eq(resolveContentAsset("ecg.png", CAT, PACK), packUrl("images/ecg.png"), "bare filename");
eq(resolveContentAsset("figures/ecg.png", CAT, PACK), packUrl("figures/ecg.png"), "nested path");
eq(resolveContentAsset("https://cdn.test/a.png", CAT, PACK), "https://cdn.test/a.png", "absolute url");
eq(resolveContentAsset("//cdn.test/a.png", CAT, PACK), "//cdn.test/a.png", "protocol-relative url");
eq(resolveContentAsset("/img/a.png", CAT, PACK), "/img/a.png", "root-relative url");
eq(resolveContentAsset("data:image/png;base64,AAA", CAT, PACK), "data:image/png;base64,AAA", "data uri");
eq(resolveContentAsset("", CAT, PACK), "", "empty src");

// --- cloud-enabled instance: Worker URLs ---------------------------------
// Same resolver, one cloud API URL in the environment. Every relative asset then
// points at the Worker's R2-backed route instead of the bundled path.
const WORKER = "https://worker.example.test";
process.env.NEXT_PUBLIC_CLOUD_API_URL = WORKER;
const cloud = loadRichtext();
const workerUrl = (rel) => `${WORKER}/v1/content/${CAT}/${PACK}${rel}`;
eq(cloud.resolveContentAsset("ecg.png", CAT, PACK), workerUrl("images/ecg.png"), "cloud instance: bare filename goes to the Worker");
eq(cloud.resolveContentAsset("figures/ecg.png", CAT, PACK), workerUrl("figures/ecg.png"), "cloud instance: nested path");
eq(cloud.resolveContentAsset("https://cdn.test/a.png", CAT, PACK), "https://cdn.test/a.png", "cloud instance: absolute url untouched");
eq(cloud.renderRichText("![](ecg.png)", CAT, PACK), img(workerUrl("images/ecg.png")), "cloud instance: a rendered image uses the Worker url");
eq(cloud.renderRichText("![](ecg.png)", CAT, PACK, { resolveAsset: () => "https://cdn.test/x.png" }),
   img("https://cdn.test/x.png"), "cloud instance: an injected resolver still wins");
// A forged token sentinel in authored text must not duplicate the
// rendered image (IMG) or fenced block (FENCE, plain-fallback path).
eq((renderRichText("![](ecg.png) \u0000IMG0\u0000", CAT, PACK).match(/<img /g) ?? []).length, 1, "forged IMG token does not duplicate the image");
eq((renderRichText("```\nxyzzy\n```\n\u0000FENCE0\u0000", CAT, PACK, { plainFallback: true }).match(/xyzzy/g) ?? []).length, 1, "forged FENCE token does not duplicate the fence");
if (ambientCloudUrl === undefined) delete process.env.NEXT_PUBLIC_CLOUD_API_URL;
else process.env.NEXT_PUBLIC_CLOUD_API_URL = ambientCloudUrl;

if (failures.length) {
  console.error(`test:richtext - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:richtext - ok");
