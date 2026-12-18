/**
 * How many questions a bank holds, in words that fit the number.
 *
 * Arabic does not take one plural for every count: zero has its own form, one
 * and two are their own words, three to ten take a plural, and eleven and up go
 * back to the singular accusative. A single "{n} سؤالًا" template reads wrong at
 * 0, 1, 2 and 5 - which is exactly where a new bank starts.
 *
 * Pure so the rule can be tested without a browser.
 */
export type QuestionCountForm = "zero" | "one" | "two" | "few" | "many";

export function questionCountForm(n: number, lang: "en" | "ar"): QuestionCountForm {
  if (!Number.isFinite(n) || n <= 0) return "zero";
  if (lang !== "ar") return n === 1 ? "one" : "many";
  if (n === 1) return "one";
  if (n === 2) return "two";
  if (n <= 10) return "few";
  return "many";
}

export type QuestionCountKey =
  | "admin.banks.questionCount.zero"
  | "admin.banks.questionCount.one"
  | "admin.banks.questionCount.two"
  | "admin.banks.questionCount.few"
  | "admin.banks.questionCount.many";

/** The dictionary key for a count. The `zero`/`one`/`two` keys carry no
 *  placeholder; `few`/`many` carry {n}. Typed so a missing key is a compile
 *  error rather than a raw key on screen. */
export function questionCountKey(n: number, lang: "en" | "ar"): QuestionCountKey {
  return `admin.banks.questionCount.${questionCountForm(n, lang)}` as QuestionCountKey;
}
