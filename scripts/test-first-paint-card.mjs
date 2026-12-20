#!/usr/bin/env node
/**
 * The pre-hydration first-run card must stay the wizard's first frame.
 * Run: npm run test:first-paint-card
 *
 * The card is markup built in `src/lib/osler/first-paint-card.ts`, the wizard is
 * JSX in two other files, and the whole point is that they agree: same text, same
 * classes, same mark art. If they drift the card still paints (so no test of the
 * app fails) and the real step then appears at a different size or position,
 * which is the reflow this change exists to avoid. Nothing else would notice, so
 * the agreement is checked here.
 *
 * Two rules for how this file asserts, because a guard that greps a whole source
 * for a string proves the string exists somewhere, not that the rule it protects
 * is intact:
 *
 *   1. A property that belongs to one element is read from THAT element's rule,
 *      out of the resolved stylesheet, never grepped from the file. The card root
 *      and the glow both carry `pointer-events:none`; a file-level grep stays
 *      green if the root's copy is deleted and the card starts swallowing taps.
 *   2. A value that legitimately appears more than once is compared structurally
 *      (per gradient, per rule), not by "the string is in the file".
 *
 * The CSS and the script are read from a bundled build of the module, not from
 * its source text: the source interpolates the id and the i18n strings, and the
 * thing that ships is the resolved output.
 */
import { createRequire } from "node:module";
import { mkdirSync, readFileSync } from "node:fs";
import esbuild from "esbuild";

const OUT = ".first-paint-card-build/card.cjs";
mkdirSync(".first-paint-card-build", { recursive: true });
await esbuild.build({
  entryPoints: ["src/lib/osler/first-paint-card.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: OUT,
  logLevel: "error",
});

const require = createRequire(import.meta.url);
const { FIRST_PAINT_CARD_CSS: css, FIRST_PAINT_CARD_SCRIPT: script } = require(`../${OUT}`);

const cardSrc = readFileSync("src/lib/osler/first-paint-card.ts", "utf8");
const step = readFileSync("src/components/osler/onboarding/welcome-step.tsx", "utf8");
const wizard = readFileSync("src/components/osler/onboarding/onboarding-wizard.tsx", "utf8");
const mark = readFileSync("src/components/osler/osler-mark.tsx", "utf8");
const layout = readFileSync("src/app/layout.tsx", "utf8");
const login = readFileSync("src/app/login/page.tsx", "utf8");

let failures = 0;
const ok = (name, condition, detail = "") => {
  if (condition) {
    console.log(`  ok   ${name}`);
  } else {
    failures++;
    console.error(`  FAIL ${name}${detail ? ` :: ${detail}` : ""}`);
  }
};

/** Split a stylesheet into `{ selector, body }` rules. */
function rules(sheet) {
  return sheet
    .split("}")
    .filter((part) => part.includes("{"))
    .map((part) => {
      const at = part.indexOf("{");
      return { selector: part.slice(0, at).trim(), body: part.slice(at + 1).trim() };
    });
}
const declared = (body, prop) =>
  new RegExp(`(^|;)${prop.replace(/[-]/g, "\\-")}\\s*:\\s*([^;]+)`).exec(body)?.[2]?.trim() ?? null;

const sheet = rules(css);
const ruleFor = (selector) => sheet.find((r) => r.selector === selector) ?? null;

/* ── the card root's own rule ────────────────────────────────────── */

const root = ruleFor("#osler-first-paint-card");
ok("the card root has its own rule", !!root, "no rule whose selector is exactly #osler-first-paint-card");
if (root) {
  // Load-bearing: fixed positioning is why removing the card cannot shift any
  // element, and pointer-events is why it cannot swallow the first tap. Both are
  // copied on the glow rule below, so each is read from the root's rule only.
  ok("the card root is fixed-positioned (removal cannot shift anything)", declared(root.body, "position") === "fixed", declared(root.body, "position"));
  ok("the card root covers the viewport", declared(root.body, "inset") === "0", declared(root.body, "inset"));
  ok("the card root cannot be tapped through", declared(root.body, "pointer-events") === "none", declared(root.body, "pointer-events"));
  ok("the card root sits above the page but under the boot gate", declared(root.body, "z-index") === "5", declared(root.body, "z-index"));
}

const glow = ruleFor("#osler-first-paint-card .fpc-glow");
ok("the glow has its own rule", !!glow);
if (glow) {
  ok("the glow is absolutely positioned", declared(glow.body, "position") === "absolute");
  ok("the glow cannot be tapped through", declared(glow.body, "pointer-events") === "none");
}

/* ── the language toggle ─────────────────────────────────────────── */

ok("both languages are hidden by default", declared(ruleFor("#osler-first-paint-card .fpc-lang")?.body ?? "", "display") === "none");
ok("english shows when the document is not arabic", !!ruleFor('html:not([lang="ar"]) #osler-first-paint-card .fpc-lang[lang="en"]'));
ok("arabic shows when the document is arabic", !!ruleFor('html[lang="ar"] #osler-first-paint-card .fpc-lang[lang="ar"]'));

/* ── the script ─────────────────────────────────────────────────── */

ok("the script creates the card element itself", /el\.id='osler-first-paint-card'/.test(script));
ok(
  "the card element is hidden from assistive tech (set on the element, not on a sibling)",
  /el\.setAttribute\('aria-hidden','true'\)/.test(script),
);
ok("the card is appended to the body", /appendChild\(el\)/.test(script));
for (const key of ["osler-onboarding-complete", "osler-local-session", "osler-cloud-refresh-v1", "osler-cloud-session-v1"]) {
  ok(`gate reads ${key}`, script.includes(key));
}
ok("gate skips a reset, verify or cloud-auth-error link", /reset\|verify\|cloudAuthError/.test(script));
ok("gate skips a cloud auth ticket", script.includes("#cloudAuth"));
ok("gate only runs on / and /login", script.includes("p!=='/'&&p!=='/login'"));

/* ── the mark art is the component's art ─────────────────────────── */

const pathData = /d="(M -160 0 L -90 0 L -50 -80 L -10 80 L 30 -40 L 70 0 L 160 0)"/;
ok(
  "the pulse path is the component's path",
  !!pathData.exec(mark)?.[1] && pathData.exec(mark)?.[1] === pathData.exec(cardSrc)?.[1],
);

/**
 * Gradient stops per gradient, in order. `#60a5fa` is also the cross's fill, so a
 * file-level grep would survive the accent gradient being changed; comparing the
 * two gradients structurally does not.
 */
const gradients = (src) =>
  [...src.matchAll(/<linearGradient[^>]*>([\s\S]*?)<\/linearGradient>/g)].map((m) =>
    // The component writes JSX (`stopColor`), the card writes HTML (`stop-color`).
    [...m[1].matchAll(/stop(?:-c|C)olor="([^"]+)"/g)].map((s) => s[1]),
  );
ok(
  "both gradients carry the component's stops, in order",
  JSON.stringify(gradients(cardSrc)) === JSON.stringify(gradients(mark)),
  `${JSON.stringify(gradients(cardSrc))} vs ${JSON.stringify(gradients(mark))}`,
);

const tile = /<rect x="0" y="0" width="512" height="512" rx="112" ry="112"/;
ok("the tile is the same square with the same radius", tile.test(mark) && tile.test(cardSrc));

/* ── the typography and box of the step ──────────────────────────── */

// What these class pins check, exactly: the class string appears in the card's
// source and in the wizard's. They do NOT prove the class sits on the same
// element - a class moved to a sibling would still pass - and they do not prove
// the rendered box. Proving element identity and geometry needs a rendered DOM;
// the probe recorded in docs/onboarding-first-paint.md (subtitle within 2 px of
// the wizard's, same width and height) is what covers that, not this file.

for (const cls of [
  "text-2xl font-bold tracking-tight",
  "text-sm text-muted-foreground mt-2",
  "text-xs font-semibold uppercase tracking-wider text-muted-foreground mt-6 mb-2.5",
  "w-14 h-14 rounded-xl shadow-e2 mx-auto mb-4",
  "inline-flex items-center gap-1.5 rounded-full bg-muted/60 px-3 py-1.5 text-xs font-medium text-muted-foreground",
  "flex flex-wrap justify-center gap-1.5",
]) {
  ok(`card carries "${cls}"`, cardSrc.includes(cls));
  ok(`the wizard still uses "${cls}"`, step.includes(cls) || wizard.includes(cls));
}

// The frame above the step decides the subtitle's y, so it has to be present too.
for (const cls of [
  "flex items-center justify-between mb-6",
  "flex items-center gap-3 mb-4",
  "bg-card border border-border rounded-xl p-6 shadow-e1",
  "min-h-full flex items-center justify-center px-4 py-6 sm:p-4",
  "w-full max-w-lg relative",
]) {
  ok(`frame class "${cls}" is in both the card and the wizard`, cardSrc.includes(cls) && wizard.includes(cls));
}

// Every chip the wizard lists must be in the card, in the same order: the wrap
// count is what sets the chip row's height.
const chipKeys = [...step.matchAll(/t\("(onboarding\.welcome\.chip\.[a-z]+)"\)/g)].map((m) => m[1]);
ok("the wizard's chip list was found", chipKeys.length === 8, `${chipKeys.length} chips`);
for (const key of chipKeys) ok(`card carries chip ${key}`, cardSrc.includes(`"${key}"`));

/* ── wiring ─────────────────────────────────────────────────────── */

ok("the layout renders the card style", layout.includes("FIRST_PAINT_CARD_CSS"));
ok("the layout renders the card script", layout.includes("FIRST_PAINT_CARD_SCRIPT"));
ok("the login page removes the card", login.includes("FIRST_PAINT_CARD_ID"));
ok(
  "the login page removes it before paint (layout effect, not a plain effect)",
  /useIsoLayoutEffect/.test(login) && /React\.useLayoutEffect/.test(login),
);

if (failures) {
  console.error(`\ntest-first-paint-card: ${failures} failure${failures === 1 ? "" : "s"}.`);
  process.exit(1);
}
console.log("\ntest-first-paint-card: the card is the wizard's first frame.");
