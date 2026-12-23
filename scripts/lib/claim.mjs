/**
 * The CLAIM rule: a check may only claim what it can observe.
 *
 * On 2026-12-21 twenty-four `test:*` scripts in the build chain read source text
 * and executed nothing, and they printed green on the same line as real tests.
 * One of them, test-docked-panel-escape, passed identically on a broken dock and
 * a fixed one - which is why the deference bug was reported as covered for a day
 * while it was not covered at all. The gate could not fail for the reason it was
 * written.
 *
 * This module is the rule, as a pure function over a script's source text:
 *
 *   source:  the check reads files and matches text. It may say what it looked
 *            at and what it found there. It may NOT claim behaviour - "the panel
 *            closes", "the list renders", "the save persists" - because reading
 *            a file cannot observe any of those.
 *   runs:    the check executes the thing. It may claim whatever it proves.
 *
 * WHAT THIS DOES NOT DO, and the header of the audit says it too: it proves the
 * SENTENCE does not claim behaviour, not that the source assertion is a good one.
 * test-panel-dock-sides would have passed this rule while still failing for the wrong reason on a legitimate variant list; fixing that
 * assertion was a separate change from giving it a claim. The rule makes the
 * difference between an audit and a test visible; it does not make an audit a
 * test.
 */

/**
 * The closed behaviour verb set. Exactly this, and nothing added for
 * convenience: a verb that is added to make one script pass is how a lint stops
 * meaning anything.
 */
export const BEHAVIOUR_VERBS = [
  "closes", "opens", "saves", "loads", "renders", "shows", "hides", "appears",
  "disappears", "docks", "slides", "scrolls", "navigates", "reaches", "responds",
  "retries", "persists", "survives", "flushes", "syncs", "sends", "fires",
  "mounts", "unmounts", "updates", "clears", "expands", "collapses", "focuses",
  "announces", "plays", "pauses", "animates", "downloads", "uploads", "grades",
  "submits",
];

/**
 * Verbs deliberately NOT on the list, recorded here so the omission is a
 * decision a reader can see rather than a gap they have to guess at.
 *
 *   source facts an audit is allowed to claim:
 *     exists, declared, exported, imported, defined, spread, re-exported
 *   too generic - they would make the lint noise rather than signal:
 *     is, has, contains, includes, matches, passes
 *   ambiguous between structure and behaviour, which a lint cannot decide:
 *     guards, prevents, allows, supports, keeps, holds, owns, enforces
 *   modality:
 *     must, should
 *
 * THE HONEST GAP: a behaviour verb that is not in the set - "dismisses", "tears
 * down", "lands", "settles" - passes this rule. That is a limit of the approach,
 * not an oversight, and it is why the set is closed rather than "any verb that
 * sounds behavioural": a reviewer reading the claim is still the check for
 * those, and the list above is what they should compare against.
 */
export const ALLOWED_SOURCE_FACTS = [
  "exists", "declared", "exported", "imported", "defined", "spread", "re-exported",
];

export const NOT_VERBS = {
  "too generic": ["is", "has", "contains", "includes", "matches", "passes"],
  ambiguous: ["guards", "prevents", "allows", "supports", "keeps", "holds", "owns", "enforces"],
  modality: ["must", "should"],
};

/** A claim as written: its kind and its sentence. */
export function classifyClaim(claim) {
  const text = String(claim ?? "").trim();
  if (!text) return { kind: "missing", sentence: "" };
  if (/^runs:/i.test(text)) return { kind: "runs", sentence: text.slice(5).trim() };
  if (/^source:/i.test(text)) return { kind: "source", sentence: text.slice(7).trim() };
  return { kind: "unprefixed", sentence: text };
}

/**
 * The first behaviour verb in a sentence, or null.
 *
 * Matched on word boundaries and case-insensitively, so "Closes" mid-sentence is
 * caught as well as "closes" at the start - the first version of this idea keyed
 * on lowercase words at the start of a phrase and let "Escape Closes the dock"
 * through.
 */
export function behaviourVerb(sentence) {
  const words = String(sentence ?? "").toLowerCase().match(/[a-z][a-z-]*/g) ?? [];
  for (const word of words) {
    if (BEHAVIOUR_VERBS.includes(word)) return word;
  }
  return null;
}

/**
 * Read the CLAIM constant out of a script's source text.
 *
 * Handles the shapes a claim is actually written in: a plain string, a template
 * literal, and a simple concatenation of literals. A concatenation that cannot
 * be resolved from literals alone is reported as UNRESOLVED rather than skipped,
 * because silently skipping it is how anyone escapes the rule by writing
 * `"cl" + "oses"`.
 *
 * Deliberately does not lint the file: only the claim string. A comment in the
 * same file may say anything - half the chain's header comments describe
 * behaviour, and a lint that greps the whole file would fail on them and be
 * switched off within a week.
 */
export function extractClaim(source) {
  const text = String(source ?? "");
  const marker = text.match(/\b(?:const|let|var)\s+CLAIM\s*=\s*/);
  if (!marker) return { kind: "missing", sentence: "", unresolved: null, count: 0 };

  // Every assignment, so two claims in one file cannot hide: the dirty one wins.
  const assignments = [];
  const re = /\b(?:const|let|var)\s+CLAIM\s*=\s*/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    const start = match.index + match[0].length;
    assignments.push(readExpression(text, start));
  }

  const unresolved = assignments.find((a) => a.unresolved);
  const claims = assignments.filter((a) => !a.unresolved).map((a) => a.value);
  const dirty = claims.map(classifyClaim).find((c) => c.kind === "source" && behaviourVerb(c.sentence));
  const chosen = dirty ?? claims.map(classifyClaim)[0] ?? { kind: "unresolved", sentence: "" };
  return {
    ...chosen,
    unresolved: unresolved ? unresolved.unresolved : null,
    count: assignments.length,
  };
}

/** Read one expression starting at `start`: a literal, a template, or a concatenation. */
function readExpression(text, start) {
  let i = start;
  const parts = [];
  let sawNonLiteral = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      let value = "";
      let j = i + 1;
      while (j < text.length && text[j] !== quote) {
        if (text[j] === "\\") {
          value += text[j + 1] ?? "";
          j += 2;
          continue;
        }
        // A template placeholder is a hole: the literal is known, the hole is not.
        if (quote === "`" && text[j] === "$" && text[j + 1] === "{") {
          let depth = 1;
          let k = j + 2;
          while (k < text.length && depth > 0) {
            if (text[k] === "{") depth += 1;
            else if (text[k] === "}") depth -= 1;
            k += 1;
          }
          value += `\u0000${text.slice(j + 2, k - 1)}\u0000`;
          j = k;
          continue;
        }
        value += text[j];
        j += 1;
      }
      parts.push({ literal: value, templated: quote === "`" });
      i = j + 1;
      // The expression ends at the first character that is not a `+` joining
      // another literal - otherwise the `;` that ends the statement reads as an
      // identifier and every claim in the repo comes back unresolved.
      let peek = i;
      while (peek < text.length && /\s/.test(text[peek])) peek += 1;
      if (text[peek] !== "+") break;
      continue;
    }
    if (ch === "+") {
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    // Anything else - an identifier, a call - is not a literal we can read.
    sawNonLiteral = true;
    break;
  }
  if (sawNonLiteral) {
    return { unresolved: text.slice(start, start + 60).split("\n")[0].trim(), value: null };
  }
  if (!parts.length) return { unresolved: text.slice(start, start + 60).split("\n")[0].trim(), value: null };
  // A template hole is a hole, not a literal: report it rather than pretend the
  // claim is fully known.
  const templated = parts.some((p) => p.templated && p.literal.includes("\u0000"));
  const value = parts.map((p) => p.literal).join("");
  return { value, templated, unresolved: null };
}

/**
 * The verdict for one file. `ok` is false with a reason a reader can act on.
 */
/**
 * Does this check execute the app's own code?
 *
 * A `source:` claim says "I read files and matched text". A script that imports
 * a module from the app (`@/…`, `src/…`) and CALLS it is not reading text any
 * more - it is running the thing - so its claim has to be `runs:`, whatever the
 * author wrote. test-admin-cohort-control is the case that made this rule: it
 * imports cohortAnswerFor and runs eight cases through it, one of them the exact
 * defect, and said `source:`.
 *
 * Scoped to the app's modules on purpose. `scripts/lib/*` helpers are the
 * harness's own plumbing (a claim parser, a source reader); calling one of those
 * does not mean the check observed behaviour, and treating it as such would
 * force every audit to overclaim - which is the failure this rule exists to
 * prevent, from the other side.
 */
export function executesAppCode(source) {
  const imports = [...String(source).matchAll(/import\s+([^;]+?)\s+from\s+["']([^"']+)["']/g)];
  const names = [];
  for (const [, clause, specifier] of imports) {
    const fromApp = specifier.startsWith("@/") || specifier.startsWith("src/") || specifier.startsWith("../src/") || specifier.startsWith("./src/");
    if (!fromApp) continue;
    const named = clause.match(/\{([^}]*)\}/);
    if (named) {
      for (const part of named[1].split(",")) {
        const local = part.trim().split(/\s+as\s+/).pop()?.trim();
        if (local) names.push(local);
      }
    }
    const dflt = clause.replace(/\{[^}]*\}/, "").split(",")[0].trim();
    if (dflt && /^[\w$]+$/.test(dflt)) names.push(dflt);
  }
  return names.some((name) => new RegExp(`\\b${name}\\s*\\(`).test(String(source)));
}

export function verdictFor(source) {
  const claim = extractClaim(source);
  if (claim.unresolved) {
    return {
      ok: false,
      kind: "unresolved",
      verb: null,
      message: `the CLAIM is built from something this rule cannot read (${claim.unresolved}); write it as a literal so the rule can check it`,
    };
  }
  if (claim.kind === "missing") {
    return {
      ok: false,
      kind: "missing",
      verb: null,
      message: "no CLAIM: every check says what it observes, starting with `source:` or `runs:`",
    };
  }
  if (claim.kind === "unprefixed") {
    return {
      ok: false,
      kind: "unprefixed",
      verb: null,
      message: `the CLAIM does not start with source: or runs: ("${claim.sentence.slice(0, 60)}")`,
    };
  }
  if (claim.kind === "runs") return { ok: true, kind: "runs", verb: null, message: "" };
  if (executesAppCode(source)) {
    return {
      ok: false,
      kind: "underclaim",
      verb: null,
      message: "the check imports and calls the app's own code, so it executes rather than reads - its claim has to start with runs:",
    };
  }
  const verb = behaviourVerb(claim.sentence);
  if (verb) {
    return {
      ok: false,
      kind: "behaviour",
      verb,
      message: `a source: claim cannot claim behaviour - it matched "${verb}". Say what it looked at, or make the check execute the thing and claim runs:`,
    };
  }
  return { ok: true, kind: "source", verb: null, message: "" };
}
