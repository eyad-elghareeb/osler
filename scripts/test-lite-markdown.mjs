#!/usr/bin/env node
/**
 * Q-Bank Lite markdown: `npm run test:lite-markdown`.
 *
 * The lite renderer turns authored question stems/explanations into
 * HTML, so its URL scheme guard must judge the same spellings the
 * browser's URL parser does: tabs/newlines are stripped anywhere and
 * leading C0 controls are dropped, which makes a control-prefixed or
 * tab-split `javascript:`/`data:text/html` destination that scheme
 * wearing a control character. The anchored raw-spelling test read
 * both as relative paths and let them reach the href (the same hole
 * richtext.ts closed in #1163; this copy was missed).
 * CLAIM: runs: renderMarkdown from lite/js/markdown.js, executed
 * here against the destinations below; the HTML it returns is
 * what is asserted, nothing about a browser. */
const CLAIM = "runs: renderMarkdown from lite/js/markdown.js, executed here";
void CLAIM;
import { renderMarkdown } from "../lite/js/markdown.js";
import { safeCount } from "../lite/js/util.js";

const failures = [];
const has = (actual, needle, label) => {
  if (!String(actual).includes(needle)) failures.push(`${label}: expected to contain ${JSON.stringify(needle)}, got ${JSON.stringify(actual)}`);
};
const lacks = (actual, needle, label) => {
  if (String(actual).includes(needle)) failures.push(`${label}: expected NOT to contain ${JSON.stringify(needle)}, got ${JSON.stringify(actual)}`);
};

// Plain dangerous schemes were already refused; pin them.
lacks(renderMarkdown("[x](javascript:alert)"), "<a ", "plain javascript link");
lacks(renderMarkdown("[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)"), "<a ", "plain data:text/html link");

// Control-prefixed spellings: the markdown destination cannot carry
// whitespace, but C0 controls are not whitespace, and the URL parser
// strips them before reading the scheme.
lacks(renderMarkdown("[x](\u0001javascript:alert)"), "<a ", "C0-prefixed javascript link");
lacks(renderMarkdown("[x](\u001fdata:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)"), "<a ", "C0-prefixed data:text/html link");
lacks(renderMarkdown("![x](\u0001javascript:alert)"), "<img ", "C0-prefixed javascript image");

// Tab-split spellings arrive through the raw <img> form, whose quoted
// src can carry tabs the parser then strips.
lacks(renderMarkdown('<img src="java\tscript:alert">'), "<img ", "tab-split javascript img");
lacks(renderMarkdown('<img src="\u0001data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">'), "<img ", "C0-prefixed data:text/html img");

// Legitimate destinations still render.
has(renderMarkdown("[x](https://example.com/a)"), 'href="https://example.com/a"', "https link");
has(renderMarkdown("[x](mailto:support@example.com)"), 'href="mailto:support@example.com"', "mailto link");
has(renderMarkdown("![x](images/heart.png)"), 'src="images/heart.png"', "relative image");
has(renderMarkdown("![x](data:image/png;base64,iVBORw0KGgo=)"), 'src="data:image/png;base64,iVBORw0KGgo="', "data:image image");

// A forged token sentinel in authored text must not duplicate the
// rendered image at restore time.
{
  const html = renderMarkdown("![x](images/heart.png) \u0000IMG0\u0000");
  const imgs = (html.match(/<img /g) ?? []).length;
  if (imgs !== 1) failures.push(`forged IMG token: expected 1 img, got ${imgs} in ${JSON.stringify(html)}`);
}

// Manifest counts are authored data interpolated into innerHTML: markup
// in a "numeric" field must read as 0, never reach the page.
for (const [value, expected] of [
  [12, 12], [12.9, 12], ["7", 7], [0, 0], [-3, 0], [null, 0], [undefined, 0],
  ["<img src=x onerror=alert(1)>", 0], [Number.NaN, 0], [Number.POSITIVE_INFINITY, 0], [{}, 0],
]) {
  if (safeCount(value) !== expected) failures.push(`safeCount(${JSON.stringify(value)}): expected ${expected}, got ${safeCount(value)}`);
}

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("lite markdown scheme guard: ok");
