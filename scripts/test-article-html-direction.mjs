#!/usr/bin/env node
/**
 * HTML article direction and detection: `npm run test:article-html-direction`.
 *
 * A library article can be an HTML document, and it is rendered inside an
 * `<iframe srcDoc>`. The iframe element's own dir/lang do not reach the
 * embedded document, so `withHtmlDocumentDirection` has to stamp them onto the
 * document's root element. When that misses, an Arabic article renders
 * left-to-right inside an Arabic app, and nothing reports an error: the text is
 * simply laid out the wrong way round.
 *
 * These assertions pin the resolution order (the document's own attributes
 * win, the article's metadata fills the gaps, anything that is not Arabic reads
 * left-to-right), the quoting variants a real document uses, and that the
 * rewrite touches the root tag only.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/articles.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", "--outfile=out/.articles.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const { looksLikeHtmlDocument, htmlDocumentDirection, withHtmlDocumentDirection } = requireBundle("../out/.articles.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const dir = (html, lang) => htmlDocumentDirection(html, lang);

// --- what counts as an HTML document ---------------------------------------
for (const [html, label] of [
  ["<!DOCTYPE html><html><body>x</body></html>", "a doctype document"],
  ["<!doctype HTML>\n<html lang=\"ar\"><body>x</body></html>", "a lowercase doctype"],
  ["   \n<!DOCTYPE html><html></html>", "a doctype after whitespace"],
  ["<html><body>x</body></html>", "a bare html root"],
  ["<HTML lang=\"ar\"><body>x</body></HTML>", "an uppercase root"],
  ["<html lang=\"ar\">", "an unterminated root tag"],
]) {
  eq(looksLikeHtmlDocument(html), true, `${label} is an HTML document`);
}
for (const [text, label] of [
  ["<p>just a fragment</p>", "an html fragment"],
  ["# Heading\n\nSome markdown with <html> inline", "markdown that mentions the tag"],
  ["", "empty text"],
  ["   ", "whitespace only"],
]) {
  eq(looksLikeHtmlDocument(text), false, `${label} is not an HTML document`);
}

// --- direction resolution --------------------------------------------------
eq(dir("<html><body>x</body></html>"), { dir: "ltr", lang: "en" }, "a document with no attributes and no metadata reads left to right");
eq(dir("<html><body>x</body></html>", "ar"), { dir: "rtl", lang: "ar" }, "Arabic metadata makes an attribute-less document right to left");
eq(dir("<html lang=\"ar\"><body>x</body></html>"), { dir: "rtl", lang: "ar" }, "a document that declares Arabic is right to left");
eq(dir("<html lang=\"ar-EG\"><body>x</body></html>"), { dir: "rtl", lang: "ar" }, "a regional Arabic tag counts as Arabic");
eq(dir("<html dir=\"rtl\"><body>x</body></html>"), { dir: "rtl", lang: "en" }, "an explicit right-to-left document keeps the language it did not declare");
eq(dir("<html lang=\"ar\" dir=\"ltr\"><body>x</body></html>"), { dir: "ltr", lang: "ar" }, "the document's own dir wins over its lang");
eq(dir("<html lang=\"en\"><body>x</body></html>", "ar"), { dir: "rtl", lang: "ar" }, "Arabic metadata wins over an English document tag");
eq(dir("<html lang=\"en\" dir=\"ltr\"><body>x</body></html>", "ar"), { dir: "ltr", lang: "ar" }, "the document's dir still wins over metadata");
eq(dir("<p>fragment</p>", "ar"), { dir: "rtl", lang: "ar" }, "a fragment has no attributes, so the metadata decides");
eq(dir("<html lang=\"fr\"><body>x</body></html>", "en"), { dir: "ltr", lang: "en" }, "a language this app does not carry reads left to right");

// The quoting and spacing variants a real document arrives with.
eq(dir("<html lang='ar'><body>x</body></html>"), { dir: "rtl", lang: "ar" }, "single-quoted attributes are read");
eq(dir("<html lang=ar><body>x</body></html>"), { dir: "rtl", lang: "ar" }, "unquoted attribute values are read");
eq(dir("<html\n  lang=\"ar\"\n  dir=\"rtl\"\n><body>x</body></html>"), { dir: "rtl", lang: "ar" }, "a root tag spread over several lines is read");
eq(dir("<html LANG=\"AR\" DIR=\"RTL\"><body>x</body></html>"), { dir: "rtl", lang: "ar" }, "attribute names and values are case-insensitive");
eq(dir("<html data-lang=\"ar\"><body>x</body></html>"), { dir: "ltr", lang: "en" }, "a look-alike attribute is not the lang attribute");

// --- stamping the root -----------------------------------------------------
const bare = "<html><body><p>x</p></body></html>";
eq(withHtmlDocumentDirection(bare, "ar"), "<html lang=\"ar\" dir=\"rtl\"><body><p>x</p></body></html>", "a bare root is stamped and the body is untouched");
eq(withHtmlDocumentDirection(bare), "<html lang=\"en\" dir=\"ltr\"><body><p>x</p></body></html>", "without metadata the stamp is English and left to right");

const attributed = "<html lang=\"en\" dir=\"ltr\" class=\"doc\" data-x=\"1\"><body>x</body></html>";
eq(
  withHtmlDocumentDirection(attributed, "ar"),
  "<html class=\"doc\" data-x=\"1\" lang=\"ar\" dir=\"ltr\"><body>x</body></html>",
  "existing lang and dir are replaced, every other attribute survives, and the document's own dir still wins",
);

const uppercaseRoot = "<HTML LANG=\"en\"><BODY>x</BODY></HTML>";
eq(withHtmlDocumentDirection(uppercaseRoot, "ar"), "<HTML lang=\"ar\" dir=\"rtl\"><BODY>x</BODY></HTML>", "an uppercase root is stamped too");

eq(withHtmlDocumentDirection("<p>fragment</p>", "ar"), "<p>fragment</p>", "a fragment has no root to stamp and is returned untouched");
eq(withHtmlDocumentDirection("", "ar"), "", "empty input stays empty");
eq(withHtmlDocumentDirection("<html/>", "ar"), "<html lang=\"ar\" dir=\"rtl\">", "a self-closing root still gets a usable tag");

// The document's own dir survives the rewrite: the stamp must not fight it.
eq(
  withHtmlDocumentDirection("<html dir=\"ltr\" lang=\"ar\"><body>x</body></html>", "ar"),
  "<html lang=\"ar\" dir=\"ltr\"><body>x</body></html>",
  "the stamped tag keeps the direction the document declared",
);

// Stamping is idempotent, and the stamped document reads back the same way.
const once = withHtmlDocumentDirection("<html class=\"doc\"><body>x</body></html>", "ar");
eq(withHtmlDocumentDirection(once, "ar"), once, "stamping twice changes nothing the second time");
eq(htmlDocumentDirection(once, "ar"), { dir: "rtl", lang: "ar" }, "the stamped document resolves to what was stamped");

// Nothing outside the root tag moves, including text that looks like a tag.
const body = "<html><body><pre>&lt;html lang=\"en\"&gt;</pre></body></html>";
eq(withHtmlDocumentDirection(body, "ar").endsWith("<pre>&lt;html lang=\"en\"&gt;</pre></body></html>"), true, "escaped tag text inside the body is left alone");

if (failures.length) {
  console.error(`test:article-html-direction - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:article-html-direction - ok");
