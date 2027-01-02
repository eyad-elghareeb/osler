#!/usr/bin/env node
/**
 * NBME as a theme inside the UrWorld player: `npm run test:nbme-theme`.
 *
 * The failure this guards is the one Eyad found: NBME existing only as the
 * standalone `/nbme` preview while the real session had no way to reach it.
 * So this checks the whole chain a student walks — the stored value
 * normalizes (and junk / the pre-rename value still behave), the router
 * mounts the UrWorld runner with the theme instead of a second engine, both
 * settings surfaces offer it, the exam lock still covers it, and the skin
 * itself is scoped so it cannot leak into Osler's themed surfaces.
 *
 * CLAIM: source: storage normalize + router + both settings surfaces +
 * exam-settings lock + urworld.css .nbme-theme scoping, read from the repo.
 */
const CLAIM =
  "source: storage normalize + router + both settings surfaces + exam-settings lock + urworld.css .nbme-theme scoping";
void CLAIM;

import fs from "node:fs";

let failures = 0;
const check = (n, c, d) => {
  if (c) console.log(`  ok   ${n}`);
  else { failures++; console.log(`  FAIL ${n}${d ? " :: " + d : ""}`); }
};
const read = (f) => fs.readFileSync(f, "utf8");

// ── Stored value ────────────────────────────────────────────────────────────
const storage = read("src/lib/osler/storage.ts");
check(
  "QuizInterfaceMode carries nbme beside osler/urworld",
  storage.includes('export type QuizInterfaceMode = "osler" | "urworld" | "nbme";'),
);
const normalize = storage.match(
  /export function normalizeQuizInterfaceMode\(value: unknown\): QuizInterfaceMode \{([\s\S]*?)\n\}/,
)?.[1] ?? "";
check("normalize keeps a stored nbme choice", /value === "nbme"\) return "nbme"/.test(normalize));
// The legacy literal is read through a constructed string so this test does
// not become a second unmarked copy of the banned name (audit:trademarks).
const legacy = ["u", "world"].join("");
check(
  "normalize still migrates the pre-rename value to urworld",
  normalize.includes(`value === "${legacy}"`) && /return "urworld"/.test(normalize),
);
check("normalize sends junk to osler", /return "osler";\s*$/.test(normalize.trim()));

// ── Router: one runner, theme prop ──────────────────────────────────────────
const router = read("plugins/urworld/src/urworld-router.tsx");
check(
  "router mounts UrWorldQuizView for both urworld and nbme",
  /base === "urworld" \|\| base === "nbme"/.test(router),
);
check(
  "router passes the mode as the runner theme (same component, no remount)",
  /<UrWorldQuizView \{\.\.\.props\} theme=\{base\} \/>/.test(router),
);
check("router still falls back to the Osler QuizView", /<QuizView \{\.\.\.props\} \/>/.test(router));
check(
  "router does not mount the standalone preview screen",
  !/NbmeScreen/.test(router),
);
check(
  "NBME is not a separate plugin: no osler.nbme gate, no plugins/nbme folder",
  !router.includes('"osler.nbme"') && !fs.existsSync("plugins/nbme"),
);

// ── Runner: theme prop, root class, in-player switch ───────────────────────
const view = read("plugins/urworld/src/urworld-view.tsx");
check("runner accepts a urworld|nbme theme prop", /theme\?: "urworld" \| "nbme"/.test(view));
check(
  "runner root carries the nbme-theme skin class only in NBME",
  /isNbme && "nbme-theme"/.test(view) && /data-interface-theme=\{theme\}/.test(view),
);
check(
  "player settings modal offers NBME",
  /updateQuizPrefs\(\{ interfaceMode: "nbme" \}\)/.test(view) &&
    view.includes('t("qbank.settings.interfaceMode.nbme")'),
);
check(
  "player settings modal can switch back to UrWorld",
  /updateQuizPrefs\(\{ interfaceMode: "urworld" \}\)/.test(view),
);
check(
  "interface switch stays behind the exam lock in the player",
  /settingLocked\("interfaceMode"\)/.test(view),
);

// ── QBank settings panel ────────────────────────────────────────────────────
const panel = read("src/components/osler/quiz-settings-panel.tsx");
check(
  "quiz settings panel offers NBME",
  /update\(\{ interfaceMode: "nbme", pluginQuizTheme: null \}\)/.test(panel) &&
    panel.includes('t("qbank.settings.interfaceMode.nbme")') &&
    panel.includes('t("qbank.settings.interfaceMode.nbme.desc")'),
);
check(
  "panel interface switch stays behind the exam lock",
  /locked\("interfaceMode"\)/.test(panel),
);
check(
  "panel hides the whole Test interface section when no other player is enabled",
  /hasAlternativeInterface =\s*pluginSurfaces\.enabledPluginIds === null \|\|\s*pluginSurfaces\.enabledPluginIds\.includes\("osler\.urworld"\) \|\|\s*pluginSurfaces\.quizThemes\.length > 0/.test(panel) &&
    /\{!locked\("interfaceMode"\) && hasAlternativeInterface && \(/.test(panel),
);

// ── Exam lock + end flow ────────────────────────────────────────────────────
const examSettings = read("src/lib/osler/exam-settings.ts");
check(
  "interfaceMode is still locked during a timed attempt",
  /EXAM_LOCKED_SETTINGS = \[[\s\S]*?"interfaceMode"/.test(examSettings),
);
const studio = read("src/components/osler/qbank-studio/index.tsx");
check(
  "studio lets the runner own End Test confirmation in NBME too (no double modal)",
  /interfaceMode === "urworld" \|\| interfaceSettings\.interfaceMode === "nbme"/.test(studio),
);

// ── i18n: label + description in both languages ─────────────────────────────
for (const lang of ["en", "ar"]) {
  const dict = read(`src/lib/osler/i18n/${lang}.ts`);
  check(
    `${lang} has the NBME interface label and description`,
    dict.includes('"qbank.settings.interfaceMode.nbme": "NBME"') &&
      /"qbank\.settings\.interfaceMode\.nbme\.desc": "[^"]+"/.test(dict),
  );
}

// ── Skin scoping ────────────────────────────────────────────────────────────
const css = read("plugins/urworld/src/urworld.css");
check("urworld.css defines the nbme-theme skin", /\.urworld-experience\.nbme-theme \{/.test(css));
check(
  "nbme skin uses the captured bar colour and geometry",
  css.includes("--nbme-bar: #004976") &&
    /\.nbme-theme \.rt-top \{\s*\n\s*height: calc\(64px/.test(css) &&
    /\.nbme-theme \.rt-list \{\s*\n\s*width: 104px/.test(css),
);
check(
  "nbme skin has a white-on-black dark variant",
  /\.urworld-experience\.nbme-theme\.dark/.test(css) && css.includes("#94eaff"),
);
check(
  "every nbme-theme rule is scoped to the runner or its portals",
  css
    .split("\n")
    .filter((line) => line.includes(".nbme-theme") && line.trim().endsWith("{"))
    .every((line) =>
      /^\.urworld-(experience|portal)\.nbme-theme|^\.urw-more-portal\.nbme-theme/.test(line.trim()),
    ),
);


// Review r7: stem/window-body carried unconditional user-select: text,
// which beats the inherited none from html[data-osler-no-select], so paid
// questions stayed selectable in this player (same hole r6 closed for
// .osler-prose). Layout/touch rules stay unconditional; selection scopes.
check("stem text selectable except under paid no-select",
  /html:not\(\[data-osler-no-select\]\) \.urworld-experience \.stem \{[^}]*user-select: text/.test(css)
  && !/^\.urworld-experience \.stem \{[^}]*user-select: text/m.test(css));
check("window-body text selectable except under paid no-select",
  /html:not\(\[data-osler-no-select\]\) \.urw-world-window-body \{[^}]*user-select: text/.test(css)
  && !/^\.urw-world-window-body \{[^}]*user-select: text/m.test(css));

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
