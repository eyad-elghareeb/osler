#!/usr/bin/env node
/**
 * PDF branding merge: `npm run test:pdf-branding`.
 *
 * Every PDF generator funnels its cover through `applyPdfBranding`, and a wrong
 * merge is silent: a caller-supplied logo that loses to the built-in mark, or a
 * footer note dropped on the way to the page, only shows up on the finished
 * document.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/pdf/branding.ts", "--bundle", "--platform=node", "--format=cjs", "--outfile=out/.pdf-branding.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const { applyPdfBranding } = requireBundle("../out/.pdf-branding.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };

const cover = () => ({ title: "Cardiology", subtitle: "Week 3", logoDataUrl: "data:image/png;base64,DEFAULT", footerNote: "Default footer" });

// No branding at all: the cover comes back unchanged. (Whether it is the same
// object or a copy is not part of the contract, so the test compares values.)
const plain = cover();
eq(applyPdfBranding(plain), plain, "a missing branding object leaves the cover unchanged");
eq(applyPdfBranding(plain, undefined), plain, "and so does an explicit undefined");

// An explicit logo wins over the built-in mark.
const branded = applyPdfBranding(cover(), { logoDataUrl: "data:image/png;base64,CUSTOM" });
eq(branded.logoDataUrl, "data:image/png;base64,CUSTOM", "a supplied logo replaces the default mark");
eq(branded.title, "Cardiology", "and the rest of the cover survives");

// A branding object that leaves a field out must not erase the cover's value.
const partial = applyPdfBranding(cover(), { footerNote: "Prepared by the study group" });
eq(partial.footerNote, "Prepared by the study group", "a supplied footer note replaces the default");
eq(partial.logoDataUrl, "data:image/png;base64,DEFAULT", "while an absent logo leaves the default mark alone");

// Empty strings are absent, not empty overrides: a settings form that clears a
// field sends "" and must fall back to the default rather than blank the page.
const blanked = applyPdfBranding(cover(), { logoDataUrl: "", footerNote: "", collaborationText: "" });
eq(blanked.logoDataUrl, "data:image/png;base64,DEFAULT", "an empty logo does not blank the default mark");
eq(blanked.footerNote, "Default footer", "nor does an empty footer note blank the default");
ok(!("collaborationText" in blanked), "and an empty collaboration text adds no key at all");

// All three at once.
const full = applyPdfBranding(cover(), {
  logoDataUrl: "data:image/png;base64,LOGO",
  footerNote: "Made with the Osler study group",
  collaborationText: "Ahmed, Sara, Omar",
});
eq(
  { logo: full.logoDataUrl, footer: full.footerNote, collab: full.collaborationText },
  { logo: "data:image/png;base64,LOGO", footer: "Made with the Osler study group", collab: "Ahmed, Sara, Omar" },
  "every supplied field lands on the cover",
);

// The merge must not write through to the caller's cover: the generators reuse
// one cover config across several documents in a batch.
const original = cover();
applyPdfBranding(original, { logoDataUrl: "data:image/png;base64,CUSTOM", footerNote: "Custom" });
eq(original, cover(), "the caller's cover is not mutated");

if (failures.length) {
  console.error(`test:pdf-branding - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:pdf-branding - ok");
