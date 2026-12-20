#!/usr/bin/env node
/**
 * The pre-hydration first-run card must stay the wizard's first frame.
 * Run: npm run test:first-paint-card
 *
 * The card is a string in `src/lib/osler/first-paint-card.ts`, the wizard is JSX
 * in two other files, and the whole point is that they agree: same text, same
 * classes, same mark art. If they drift the card still paints (so no test of the
 * app fails) and the real step then appears at a different size or position,
 * which is the reflow this change exists to avoid. Nothing else would notice, so
 * the agreement is checked here, on the sources.
 *
 * The gate is checked for the same reason: showing the card over a password-reset
 * link, or to a device that already finished onboarding, is a visible bug that no
 * build or route test can see.
 */
import { readFileSync } from "node:fs";

const card = readFileSync("src/lib/osler/first-paint-card.ts", "utf8");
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

/* ── the mark art is the component's art ─────────────────────────── */

const pathData = /d="(M -160 0 L -90 0 L -50 -80 L -10 80 L 30 -40 L 70 0 L 160 0)"/;
const markPath = pathData.exec(mark)?.[1];
const cardPath = pathData.exec(card)?.[1];
ok("the pulse path is the component's path", !!markPath && markPath === cardPath, `${markPath} vs ${cardPath}`);
ok("the tile gradient stops match", /#1e3a8a/.test(mark) && /#1e3a8a/.test(card) && /#0f172a/.test(card));
ok("the accent gradient stops match", /#60a5fa/.test(mark) && /#60a5fa/.test(card) && /#3b82f6/.test(card));
ok("the tile radius matches", /rx="112"/.test(mark) && /rx="112"/.test(card));

/* ── the typography and box of the step ──────────────────────────── */

for (const cls of [
  "text-2xl font-bold tracking-tight",
  "text-sm text-muted-foreground mt-2",
  "text-xs font-semibold uppercase tracking-wider text-muted-foreground mt-6 mb-2.5",
  "w-14 h-14 rounded-xl shadow-e2 mx-auto mb-4",
  "inline-flex items-center gap-1.5 rounded-full bg-muted/60 px-3 py-1.5 text-xs font-medium text-muted-foreground",
  "flex flex-wrap justify-center gap-1.5",
]) {
  ok(`card carries "${cls}"`, card.includes(cls));
  ok(`welcome-step still uses "${cls}"`, step.includes(cls) || wizard.includes(cls));
}

// The frame above the step decides the subtitle's y, so it has to be present too.
for (const cls of [
  "flex items-center justify-between mb-6",
  "flex items-center gap-3 mb-4",
  "bg-card border border-border rounded-xl p-6 shadow-e1",
  "min-h-full flex items-center justify-center px-4 py-6 sm:p-4",
  "w-full max-w-lg relative",
]) {
  ok(`frame class "${cls}" is in both the card and the wizard`, card.includes(cls) && wizard.includes(cls));
}

// Every chip the wizard lists must be in the card, in the same order: the wrap
// count is what sets the chip row's height.
const chipKeys = [...step.matchAll(/t\("(onboarding\.welcome\.chip\.[a-z]+)"\)/g)].map((m) => m[1]);
ok("the wizard's chip list was found", chipKeys.length === 8, `${chipKeys.length} chips`);
for (const key of chipKeys) ok(`card carries chip ${key}`, card.includes(`"${key}"`));

/* ── the gate ───────────────────────────────────────────────────── */

for (const key of [
  "osler-onboarding-complete",
  "osler-local-session",
  "osler-cloud-refresh-v1",
  "osler-cloud-session-v1",
]) {
  ok(`gate reads ${key}`, card.includes(key));
}
ok("gate skips a reset link", /reset\|verify\|cloudAuthError/.test(card));
ok("gate skips a cloud auth ticket", card.includes("#cloudAuth"));
ok("gate only runs on / and /login", card.includes("p!=='/'&&p!=='/login'"));
ok("card cannot be tapped through", /pointer-events:none/.test(card));
ok("card is hidden from assistive tech", card.includes("aria-hidden"));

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
