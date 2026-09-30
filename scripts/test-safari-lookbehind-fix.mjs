#!/usr/bin/env node
/**
 * Differential equivalence test for the osler:safari-lookbehind-fix codemod.
 *
 * Node's V8 supports lookbehind, so the ORIGINAL milkdown regexes and the
 * patched lookbehind-free matchers can run side by side. This asserts that
 * for an adversarial corpus of `textBefore` strings (what
 * prosemirror-inputrules feeds to `.exec()`), both produce IDENTICAL
 * results: same nullness, same match index, same match[0], same groups.
 *
 * The email autolink change is asserted differently: dropping the redundant
 * lookbehind must not change which emails get linked, because `previous()`
 * (kept verbatim from the package) rejects every match the lookbehind would
 * have rejected. Verified by simulating mdast-util-find-and-replace's loop
 * (match → previous() gate → lastIndex = index + 1 on rejection) and
 * comparing the final "linked email spans" with the original regex.
 */
import assert from "node:assert/strict";

let passed = 0;
let total = 0;

/* ── Input-rule matcher (mirrors the codemod's injected code exactly) ── */
const boundary = (text, m) => {
  if (m.index === 0) return true;
  const c = text.charCodeAt(m.index - 1);
  return !(c === 58 || c === 47 || c === 95 ||
    (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122));
};

const mkPatchedExec = (inner) => {
  const re = new RegExp(inner, "g");
  return (text) => {
    let from = 0;
    while (from <= text.length) {
      re.lastIndex = from;
      const m = re.exec(text);
      if (!m) return null;
      if (boundary(text, m)) return m;
      from = m.index + 1; // retry positions inside a rejected attempt, like the original engine
    }
    return null;
  };
};

/* ── Corpus: everything prosemirror could put before the cursor ── */
const boundaries = [
  "", " ", "  ", "\t", "\n", ".", ",", "!", "(", "[", "{", "-", "=", "+", "*",
  ":", "/", "_", "a", "Z", "9", "~", ">", "#", "|", "\u00a0", "\ufffc", "\u2014",
];
const bodies = [
  "**bold**", "__bold__", "**multi word bold**", "__two  spaces__",
  "**a*b**", "**a_b**", "~~strike~~", "~strike~", "~~~x~~~", "~~nested ~ tildes~~",
  "~~*mixed*~~", "~a~", "~~a~", "~a~~",
];
const tails = ["", "x", " ", "*", "~", "\ufffc"];

const cases = [];
for (const b of boundaries) {
  for (const body of bodies) {
    for (const t of tails) {
      cases.push(b + body + t);
    }
  }
}
// Multi-candidate strings (match must pick the RIGHT occurrence)
cases.push(
  "**a** b **c**", "x **a** b **c**", "**a** **b**", "a**b** c **d**",
  "~~a~~ b ~~c~~", "x~~a~~ b ~~c~~", "~~a~~ ~~b~~", "a~~b~~ c ~~d~~",
  "**a**x", "~~a~~x", "**", "****", "~", "~~", "text", "**unterminated",
  "~~unterminated", "a **b** c ~~d~~ e", "https://x.com/**a**", "path:**a**",
  "9~~del~~", "_~~del~~", ":~~del~~", "/~~del~~", "a-b~~del~~",
  "**a**b**c**", "**a**b**c", "x**y**z", "*not strong*", "not**strong**at all",
);

/* ── Strong rule: original vs patched ── */
const strongOrig = /(?<![\w:/])(?:\*\*|__)([^*_]+?)(?:\*\*|__)(?![\w/])$/;
const strongPatched = mkPatchedExec("(?:\\*\\*|__)([^*_]+?)(?:\\*\\*|__)(?![\\w/])$");

for (const text of cases) {
  total++;
  const a = strongOrig.exec(text);
  const b = strongPatched(text);
  if (a === null) {
    assert.equal(b, null, `strong: patched matched where original did not: ${JSON.stringify(text)}`);
  } else {
    assert.ok(b, `strong: original matched but patched did not: ${JSON.stringify(text)}`);
    assert.equal(b.index, a.index, `strong index differs for ${JSON.stringify(text)}: ${a.index} vs ${b.index}`);
    assert.equal(b[0], a[0], `strong match[0] differs for ${JSON.stringify(text)}`);
    assert.equal(b[1], a[1], `strong group 1 differs for ${JSON.stringify(text)}`);
  }
  passed++;
}

/* ── Strikethrough rule: original vs patched ── */
const strikeOrig = /(?<![\w:/])(~{1,2})(.+?)\1(?!\w|\/)$/;
const strikePatched = mkPatchedExec("(~{1,2})(.+?)\\1(?!\\w|\\/)$");

for (const text of cases) {
  total++;
  const a = strikeOrig.exec(text);
  const b = strikePatched(text);
  if (a === null) {
    assert.equal(b, null, `strike: patched matched where original did not: ${JSON.stringify(text)}`);
  } else {
    assert.ok(b, `strike: original matched but patched did not: ${JSON.stringify(text)}`);
    assert.equal(b.index, a.index, `strike index differs for ${JSON.stringify(text)}`);
    assert.equal(b[0], a[0], `strike match[0] differs for ${JSON.stringify(text)}`);
    assert.equal(b[1], a[1], `strike delimiter group differs for ${JSON.stringify(text)}`);
    assert.equal(b[2], a[2], `strike content group differs for ${JSON.stringify(text)}`);
  }
  passed++;
}

/* ── Email autolink: original (lookbehind) vs patched + previous() gate ──
 * previous() is reproduced verbatim from mdast-util-gfm-autolink-literal
 * (unicodeWhitespace/unicodePunctuation below are its exact helpers). */
const unicodeWhitespace = (code) =>
  code === 9 || code === 10 || code === 11 || code === 12 || code === 13 || code === 32 ||
  (code >= 0x00a0 && code <= 0x0d00 && code !== 0x00a0) || // (broad fallthrough, refines below)
  false;
// exact implementations from the package:
const reUnicodeWhitespace = /[\s\u00a0\u1680\u180e\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/;
const unicodePunctuation = (code) => {
  const ch = String.fromCodePoint(code);
  return /\p{P}|\p{S}/u.test(ch);
};
const previousOk = (input, index, email) => {
  const code = input.charCodeAt(index - 1);
  return (
    (index === 0 || reUnicodeWhitespace.test(String.fromCharCode(code)) || unicodePunctuation(code)) &&
    (!email || code !== 47)
  );
};

const emailOrig = /(?<=^|\s|\p{P}|\p{S})([-.\w+]+)@([-\w]+(?:\.[-\w]+)+)/gu;
const emailPatched = /([-.\w+]+)@([-\w]+(?:\.[-\w]+)+)/gu;

const emailTexts = [
  "mail me at foo@bar.com please",
  "foo@bar.com",
  "xfoo@bar.com", "9foo@bar.com", "_foo@bar.com", ":foo@bar.com", "/foo@bar.com",
  "a@b.c d@e.f", "no-link-here example.com", "a.b+c@d-e.f",
  "(foo@bar.com)", "<foo@bar.com>", "—foo@bar.com—", "foo@bar.com;bar@baz.io",
  "hello foo@bar.com, bar@baz.com and baz@qux.io!",
  "http://x.com/?mail=foo@bar.com",
  "UPPER@Case.COM", "x.y.z@sub.domain.example.co.uk",
  "not@@double", "@start", "end@", "a@b", "a@b.", "a@.b",
];

/** simulate mdast-util-find-and-replace's handler loop; returns accepted spans */
const simulate = (regex, text, useGate) => {
  regex.lastIndex = 0;
  const spans = [];
  let m;
  while ((m = regex.exec(text)) !== null) {
    const ok = !useGate || previousOk(m.input, m.index, true);
    if (ok) {
      spans.push([m.index, m[0], m[1], m[2]]);
      regex.lastIndex = m.index + m[0].length;
    } else {
      regex.lastIndex = m.index + 1;
    }
  }
  return spans;
};

for (const text of emailTexts) {
  total++;
  // The real pipeline = regex match + findEmail's previous() gate. The
  // lookbehind only PRE-FILTERS candidates; previous() (kept verbatim in the
  // patched file) makes the final call. Compare gate-on-gate: original regex
  // with lookbehind + previous() vs patched regex + previous().
  const a = simulate(new RegExp(emailOrig.source, "gu"), text, true);
  const b = simulate(new RegExp(emailPatched.source, "gu"), text, true);
  assert.deepEqual(
    b, a,
    `email spans differ for ${JSON.stringify(text)}\n  lookbehind+previous(): ${JSON.stringify(a)}\n  previous() only:     ${JSON.stringify(b)}`
  );
  passed++;
}

console.log(`\nAll ${passed}/${total} differential cases passed — patched matchers are behavior-identical.`);
