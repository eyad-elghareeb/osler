/**
 * Search text folding — the one place Arabic and Latin are made comparable.
 *
 * SQLite's FTS5 tokenizers cannot do this. Measured on the Worker's own D1
 * (workerd/miniflare), not assumed:
 *
 *   - `unicode61` does not fold the Arabic letter variants: a search for
 *     `الم` finds nothing in a document holding `ألم`, and `كليه` finds nothing
 *     in `كلية`.
 *   - `remove_diacritics 2` does not remove Arabic harakat either. A vocalised
 *     word is tokenized into single letters — `كِتَابٌ` becomes the tokens
 *     ك / ت / اب — so a search for `كتاب` matches nothing at all.
 *
 * So the folds happen here, in application code, before the text reaches FTS5,
 * and the same functions fold the query. The index therefore stores folded
 * text; the original lives beside it in `search_docs` and is what the student
 * sees and what snippets are cut from (`foldAligned` keeps the offsets).
 *
 * Two rules keep this honest:
 *
 * 1. **A fold is a trade, and the trades are named.** Folding أ/إ/آ to ا merges
 *    words that differ only in hamza; ة→ه merges وجه/وجة; dropping bare hamza
 *    merges سماء/سما. Every one of those is a recall gain and a precision loss,
 *    and they are the standard Arabic-IR set. What is NOT done is stemming: no
 *    root extraction, no suffix stripping. A wrong stem silently answers a
 *    different question, which in a medical corpus is worse than a miss.
 * 2. **The definite article is indexed both ways, never stripped away.** A token
 *    that starts with ال (or with و/ف/ب/ك/ل immediately before ال) also emits the
 *    bare form, so `صدر` finds `الصدر` and `السكر` finds `والسكر` — while `الدم`
 *    still exists as its own token, so a search for `الدم` keeps working. Single
 *    letters are never stripped on their own: `باب` must not become `اب`.
 *
 * This is the CLIENT copy. The app and the Worker are separate TypeScript
 * projects with no shared build, so the same file lives at
 * `cloudflare/worker/src/search-normalise.ts`; `scripts/test-search-index.mjs`
 * bundles both and fails if they ever disagree, and it pins every fold below.
 * Edit both together or not at all.
 */

/**
 * Arabic harakat, Quranic marks, superscript alef and tatweel: characters that
 * belong to a word but carry no searchable identity. They are SKIPPED, not
 * turned into separators — `كِتَابٌ` must fold to one token (`كتاب`), not to
 * ك / ت / اب, and a tatweel-stretched `مـحـمـد` must fold to `محمد`.
 *
 * A codepoint test rather than a regex: a /g regex used with `.test()` carries
 * lastIndex between calls, which is exactly the kind of state that makes a
 * folding function disagree with itself.
 */
function isArabicMark(cp: number): boolean {
  return (
    (cp >= 0x0610 && cp <= 0x061a) ||
    (cp >= 0x064b && cp <= 0x065f) ||
    cp === 0x0670 ||
    (cp >= 0x06d6 && cp <= 0x06ed) ||
    cp === 0x0640 // tatweel
  );
}

/** Letter folds, keyed by codepoint so no editor can normalise the keys away. */
const LETTER_FOLD: Record<number, string> = {
  0x0622: "ا", // آ alef with madda
  0x0623: "ا", // أ alef with hamza above
  0x0625: "ا", // إ alef with hamza below
  0x0671: "ا", // ٱ alef wasla
  0x0629: "ه", // ة taa marbuta
  0x0649: "ي", // ى alef maqsura
  0x06cc: "ي", // ی Farsi yeh
  0x0624: "و", // ؤ waw with hamza
  0x0626: "ي", // ئ yeh with hamza
  0x06a9: "ك", // ک Persian kaf
  0x06c1: "ه", // ہ heh goal
};

/** Bare hamza is dropped rather than folded to alef: it is a glottal stop
 *  inside a word (`شيء`), and turning it into an alef would invent a letter. */
const BARE_HAMZA = 0x0621;

/** Arabic-Indic and extended Arabic-Indic digits → ASCII. */
function foldDigit(cp: number): string | null {
  if (cp >= 0x0660 && cp <= 0x0669) return String(cp - 0x0660);
  if (cp >= 0x06f0 && cp <= 0x06f9) return String(cp - 0x06f0);
  return null;
}

function isAsciiWordChar(cp: number): boolean {
  return (cp >= 0x61 && cp <= 0x7a) || (cp >= 0x30 && cp <= 0x39);
}

/** Arabic codepoints that belong to a word. Ranges, not a table: Unicode keeps
 *  adding to these blocks and a table would silently miss them. */
function isArabicWordChar(cp: number): boolean {
  return (
    (cp >= 0x0621 && cp <= 0x063a) ||
    (cp >= 0x0641 && cp <= 0x064a) ||
    (cp >= 0x066e && cp <= 0x06d3) ||
    (cp >= 0x06fa && cp <= 0x06ff) ||
    (cp >= 0x0750 && cp <= 0x077f) || // Arabic Supplement
    (cp >= 0x08a0 && cp <= 0x08ff) || // Arabic Extended-A
    (cp >= 0xfb50 && cp <= 0xfdff) || // Presentation Forms-A
    (cp >= 0xfe70 && cp <= 0xfeff) // Presentation Forms-B
  );
}

/**
 * One pass over the text producing one character per position (spaces included)
 * and the offset in the NFKC-normalised source that produced it.
 *
 * NFKC runs first because it folds Arabic presentation forms (ﻻ), full-width
 * Latin and compatibility digits — none of which a per-codepoint table here
 * would cover. Offsets therefore refer to the NFKC string, which `foldAligned`
 * returns as `source`; that is the string snippets are cut from.
 */
function emit(source: string): { chars: string[]; map: number[] } {
  const chars: string[] = [];
  const map: number[] = [];
  for (let i = 0; i < source.length; i++) {
    let cp = source.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < source.length) {
      // Astral plane. Nothing we fold lives there, but it must not be split.
      chars.push(" ");
      map.push(i);
      i++;
      continue;
    }
    if (cp < 0x80) {
      if (cp >= 0x41 && cp <= 0x5a) cp += 0x20; // A-Z → a-z
      chars.push(isAsciiWordChar(cp) ? String.fromCharCode(cp) : " ");
      map.push(i);
      continue;
    }
    if (cp >= 0x00c0 && cp <= 0x024f) {
      // Latin-1/Latin-Extended: NFD and drop the combining marks (é → e), so
      // `Guillain-Barré` and `guillain barre` are the same two tokens.
      const stripped = source[i].normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
      chars.push(/^[a-z0-9]$/.test(stripped) ? stripped : " ");
      map.push(i);
      continue;
    }
    const digit = foldDigit(cp);
    if (digit) {
      chars.push(digit);
      map.push(i);
      continue;
    }
    if (cp === BARE_HAMZA || isArabicMark(cp)) continue; // dropped: no character, no offset
    const folded = LETTER_FOLD[cp];
    if (folded) {
      chars.push(folded);
      map.push(i);
      continue;
    }
    const letter = source[i];
    if (isArabicWordChar(cp)) {
      chars.push(letter);
      map.push(i);
      continue;
    }
    chars.push(" ");
    map.push(i);
  }
  return { chars, map };
}

/** Collapse separator runs to one space and trim the ends, keeping the offsets
 *  in lockstep with the surviving characters. */
function collapse(chars: string[], map: number[]): { text: string; map: number[] } {
  const keptChars: string[] = [];
  const keptMap: number[] = [];
  let lastWasSpace = true; // leading separators are dropped, like trim()
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === " ") {
      if (lastWasSpace) continue;
      keptChars.push(" ");
      keptMap.push(map[i]);
      lastWasSpace = true;
      continue;
    }
    keptChars.push(ch);
    keptMap.push(map[i]);
    lastWasSpace = false;
  }
  while (keptChars.length && keptChars[keptChars.length - 1] === " ") {
    keptChars.pop();
    keptMap.pop();
  }
  return { text: keptChars.join(""), map: keptMap };
}

/** Fold text to searchable form. Idempotent. */
export function foldText(input: string): string {
  if (!input) return "";
  const source = input.normalize("NFKC");
  const { chars, map } = emit(source);
  return collapse(chars, map).text;
}

/** Fold text and keep the offsets: `folded[i]` came from `source[map[i]]`. */
export function foldAligned(input: string): { folded: string; map: number[]; source: string } {
  const source = (input ?? "").normalize("NFKC");
  const { chars, map } = emit(source);
  const out = collapse(chars, map);
  return { folded: out.text, map: out.map, source };
}

/** The definite article and the letters that may be attached to it. */
const ARTICLE_PREFIXES = ["وال", "فال", "بال", "كال", "ال", "لل"];

/**
 * The forms of one folded token that are indexed and searched: the token
 * itself, plus its article-less forms when it carries one.
 *
 * `والسكر` → [`والسكر`, `السكر`, `سكر`]: the query `سكر` has to find it, `السكر`
 * too, and a query for `والسكر` keeps working. `الدم` keeps `الدم` first, so
 * nothing that worked before stops working.
 */
export function tokenVariants(token: string): string[] {
  if (!token) return [];
  const out = [token];
  const add = (form: string) => {
    // A one-character remainder is not a word (`الم` → `م`), and emitting it
    // would let a prefix match on `م` hit half the corpus.
    if (form.length >= 2 && !out.includes(form)) out.push(form);
  };
  for (const prefix of ARTICLE_PREFIXES) {
    if (token.length <= prefix.length || !token.startsWith(prefix)) continue;
    const rest = token.slice(prefix.length);
    add(rest);
    // `والسكر` also wants `السكر` and `سكر`: the `و` is a conjunction and `ال`
    // is the article, and people type both halves.
    if (prefix.length > 2) add(`ال${rest}`);
    break;
  }
  return out;
}

/**
 * The forms of one folded token that are SEARCHED, which is a wider set than
 * the forms that are indexed (`tokenVariants`).
 *
 * The split is deliberate and it is about D1 rows, not taste. Widening the
 * indexed forms changes every document's stored FTS body, so the next refresh
 * would rewrite the whole index against the daily write cap to teach old
 * documents a new spelling. Widening the query forms costs a few extra OR
 * terms in one MATCH and takes effect on the documents already indexed.
 *
 * Two query-only expansions, both recall the index cannot give:
 *
 *   - **English plurals.** Prefix matching already makes `infection` find
 *     `infections`, but the reverse is false: `infections*` never matches the
 *     singular, so a plural query used to fall through to the typo pass (a
 *     vocabulary scan plus a second MATCH) and, on a corpus holding both
 *     spellings, silently returned only the plural documents. The singular
 *     form is added as an OR term. This is the one place a suffix is touched,
 *     and it is conservative: `-ies`→`-y`, `-es` after a sibilant, and a final
 *     `-s` on a word of five letters or more that does not end `-ss`/`-us`/`-is`
 *     (`diabetes`, `status`, `analysis` are not plurals and are left alone).
 *   - **English verb forms.** `diagnosing`/`treated` also search
 *     `diagnos`/`diagnose`/`treat` (see the branch below).
 *   - **Arabic conjunction clitics.** The index emits the bare form of
 *     `والسكر` because `ال` is an article, but `وصدر` ("and chest…") carries
 *     only the conjunction `و`, which `tokenVariants` does not strip — so a
 *     search for `صدر` missed every document that happened to join the word to
 *     the previous clause. Searching `وصدر`/`فصدر` beside `صدر` closes that
 *     without re-indexing, and the reverse holds too: a query typed as
 *     `وصدر` also searches `صدر`, or it misses every plainly-written
 *     document. Only `و`/`ف` are added or stripped: `ب`/`ك`/`ل` attach to
 *     the article form (`بالصدر`), which the index already emits bare.
 */
/** Medical words that end in -s/-ies without being plurals. Stripping them
 *  would invent a term (`rabies` → `raby`) that matches nothing and costs an
 *  OR branch on every such search. */
const NON_PLURAL_S = new Set([
  "diabetes", "herpes", "measles", "mumps", "rabies", "scabies", "caries",
  "ascites", "facies", "species", "series",
]);

/** Words that end in -ing without being verb forms a stem would help. */
const NON_VERB_ING = new Set(["during", "morning", "evening", "ceiling"]);

export function queryVariants(token: string): string[] {
  const out = tokenVariants(token);
  const add = (form: string) => {
    if (form.length >= 2 && !out.includes(form)) out.push(form);
  };
  if (/^[a-z]+$/.test(token) && !NON_PLURAL_S.has(token)) {
    if (token.length >= 5 && token.endsWith("ies")) add(`${token.slice(0, -3)}y`);
    else if (token.length >= 5 && /(?:ss|x|z|ch|sh)es$/.test(token)) add(token.slice(0, -2));
    else if (token.length >= 5 && token.endsWith("s") && !/(?:ss|us|is)$/.test(token)) add(token.slice(0, -1));
    // Verb forms, same one-way logic as the plural: prefix matching
    // makes `treat` find `treating`, never the reverse, so a student
    // typing the form they remember (`diagnosing`, `treated`) missed
    // every document that used the base form. The stem and stem+e are
    // both offered (`diagnos`/`diagnose`, `treat`); prefix matching
    // makes the shorter one do most of the work and the +e form keeps
    // the exact word reachable. Length floors and the exception set
    // keep `during`/`morning`/`king` from inventing stems, and a
    // doubled final consonant is also offered undoubled (`stopped`
    // -> `stopp`/`stop`). Query-side only, like the plural: no
    // document is rewritten to teach it a verb form.
    else if (token.length >= 7 && token.endsWith("ing") && !NON_VERB_ING.has(token)) {
      const stem = token.slice(0, -3);
      add(stem);
      add(`${stem}e`);
      if (/(.)\1$/.test(stem) && !"aeiou".includes(stem[stem.length - 1])) add(stem.slice(0, -1));
    } else if (token.length >= 6 && token.endsWith("ed") && !token.endsWith("eed")) {
      const stem = token.slice(0, -2);
      add(stem);
      add(`${stem}e`);
      if (/(.)\1$/.test(stem) && !"aeiou".includes(stem[stem.length - 1])) add(stem.slice(0, -1));
    }
  } else if (token.length >= 3 && /^[\u0621-\u064a]+$/.test(token)) {
    if (/^[وف]/.test(token) && !token.startsWith("وال") && !token.startsWith("فال")) {
      // The reverse direction: a query that itself carries the conjunction
      // (`وصدر`, "and chest…") must also search the bare form, or it misses
      // every document that wrote `صدر` plainly — the bare query found the
      // clitic document, but not the other way round. The remainder needs
      // three letters so a short word that merely starts with و (`وجه`) is
      // not stripped into a two-letter term. Article-carrying forms
      // (`والسكر`) already yield every form via tokenVariants.
      if (token.length >= 4) add(token.slice(1));
    } else if (!/^[وفبكل]/.test(token) && !token.startsWith("ال")) {
      // A token already carrying the article (`الصدر`) needs no clitic form:
      // its bare variant is in the list and the index emits that bare form
      // for `والصدر` too. The clitic forms are for the bare token only.
      add(`و${token}`);
      add(`ف${token}`);
    }
  }
  return out;
}

/**
 * The text stored in the FTS body column: folded, with every token's variants
 * emitted next to it. This is why `صدر` finds `الصدر` without a stemmer.
 */
export function indexText(input: string): string {
  const folded = foldText(input);
  if (!folded) return "";
  const out: string[] = [];
  for (const token of folded.split(" ")) {
    if (!token) continue;
    out.push(token);
    for (const variant of tokenVariants(token)) {
      if (variant !== token) out.push(variant);
    }
  }
  return out.join(" ");
}

/** Quote one term for FTS5. Folded text is alphanumeric, so quoting is belt and
 *  braces — but a query is user input and must never shape the SQL. */
function ftsTerm(term: string, prefix: boolean): string {
  // A two-character prefix matches almost everything (`mi` would match
  // migraine, midwife, mitral…), so short terms are matched whole.
  const usePrefix = prefix && term.length >= 3;
  return `"${term.replace(/"/g, "")}"${usePrefix ? "*" : ""}`;
}

export interface ParsedQuery {
  /** Folded query tokens, in order, deduplicated, capped. */
  tokens: string[];
  /** One FTS5 expression per token, covering the token and its variants across
   *  both indexed columns. */
  expressions: string[];
  /** The folded query (for "showing results for …" and for debugging). */
  folded: string;
}

/**
 * Turn raw user input into an FTS5 MATCH expression.
 *
 * Every token must match (AND); a token may match through any of its variants
 * (OR); each term is a prefix match, which is what makes a half-typed word
 * work.
 */
export function parseQuery(raw: string, opts?: { prefix?: boolean }): ParsedQuery | null {
  const prefix = opts?.prefix !== false;
  const folded = foldText(raw ?? "");
  if (!folded) return null;
  const tokens = Array.from(new Set(folded.split(" ").filter(Boolean))).slice(0, 12);
  if (!tokens.length) return null;
  const expressions: string[] = [];
  for (const token of tokens) {
    const terms: string[] = [];
    for (const variant of queryVariants(token)) {
      for (const column of ["title", "body"]) {
        terms.push(`${column}:${ftsTerm(variant, prefix)}`);
      }
    }
    expressions.push(`(${terms.join(" OR ")})`);
  }
  return { tokens, expressions, folded };
}

/**
 * Damerau-Levenshtein distance, capped: `max + 1` comes back as soon as the
 * distance provably exceeds `max`, so candidates can be filtered without paying
 * for a full matrix on every word.
 */
export function editDistance(a: string, b: string, max = 2): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const cols = b.length + 1;
  let prev2: number[] = new Array(cols).fill(0);
  let prev: number[] = new Array(cols).fill(0);
  for (let j = 0; j < cols; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    const cur: number[] = new Array(cols).fill(0);
    cur[0] = i;
    let rowMin = i;
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      // Transposition: the typo a phone keyboard actually produces.
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, prev2[j - 2] + 1);
      }
      cur[j] = value;
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[cols - 1];
}

/**
 * How much slack a token gets. Short tokens get none: `mi` and `mc` are both
 * real medical abbreviations and one edit apart.
 *
 * Arabic gets slack only when the caller opts in (`arabic: true`), and only
 * one edit on a token of five letters or more. The folds already absorb the
 * spelling variance Arabic actually has, so a correction is a guess — and a
 * guess is only worth making where the alternative is an empty page. That is
 * exactly one caller: the Worker's second pass, which runs only when the
 * exact pass matched nothing and labels what it matched instead. The client's
 * local fuzzy match, which runs beside exact hits, stays Latin-only.
 */
export function typoBudget(token: string, opts?: { arabic?: boolean }): number {
  if (/^[\u0621-\u064a]+$/.test(token)) {
    return opts?.arabic && token.length >= 5 ? 1 : 0;
  }
  if (!/^[a-z0-9]+$/.test(token)) return 0;
  if (token.length < 4) return 0;
  if (token.length < 8) return 1;
  return 2;
}

/**
 * The characters a fuzzy candidate must share with the token to be worth
 * scoring. Two for a short token, three for a long one: a vocab range scan on
 * two characters is cheap and a shared opening is what a typo keeps. Arabic
 * anchors on two however long the token is: the article `ال` plus one root
 * letter is already a narrow range, and a third character is where a
 * transposed root (`السكير` for `السكري`) stops sharing its opening.
 */
export function fuzzyAnchor(token: string): string {
  if (/^[\u0621-\u064a]/.test(token)) return token.slice(0, 2);
  return token.slice(0, token.length >= 6 ? 3 : 2);
}

/** Pick the closest real terms for a token, nearest first. */
export function closestTerms(
  token: string,
  candidates: string[],
  limit = 4,
  opts?: { arabic?: boolean },
): string[] {
  const budget = typoBudget(token, opts);
  if (!budget) return [];
  const scored: Array<{ term: string; d: number }> = [];
  for (const candidate of candidates) {
    if (candidate === token) continue;
    if (candidate.length < 3) continue;
    const d = editDistance(token, candidate, budget);
    if (d <= budget) scored.push({ term: candidate, d });
  }
  scored.sort((a, b) => a.d - b.d || a.term.length - b.term.length || (a.term < b.term ? -1 : 1));
  return scored.slice(0, limit).map((s) => s.term);
}
