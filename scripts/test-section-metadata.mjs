#!/usr/bin/env node
/**
 * Per-section link previews: `npm run test:section-metadata`.
 *
 * `section-metadata.ts` builds the static `<head>` for each top-level route,
 * and the app is a static export, so this is the only thing a crawler ever
 * sees for a section link. Every failure is silent and only shows up in
 * someone else's chat window: an og image path with no file behind it, a
 * missing twitter card, or a title without the site name.
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { runNpx } from "./lib/npx.mjs";

// The site config is read from disk on the server; the stub keeps this test
// about the metadata shape. `out/` is gitignored, so the stub is written here.
mkdirSync("out", { recursive: true });
writeFileSync("out/.stub-site-config.mjs",
  'export const getBuildTimeSiteConfig = () => ({ name: "Osler", shortName: "Osler", tagline: "t", organisation: "o", origin: "https://osler.example" });\n');

runNpx([
  "esbuild", "src/lib/osler/section-metadata.ts", "--bundle", "--platform=node", "--format=cjs",
  "--alias:@=./src",
  "--alias:@/lib/osler/config.server=./out/.stub-site-config.mjs",
  "--outfile=out/.section-metadata.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const { buildSectionMetadata } = requireBundle("../out/.section-metadata.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };

const section = (overrides = {}) => ({
  path: "/qbank",
  titleSuffix: "Question Bank",
  description: "Adaptive question bank with instant explanations.",
  ogType: "bank",
  ...overrides,
});

// --- the shape of one section ---------------------------------------------
const meta = buildSectionMetadata(section());
eq(meta.title, "Osler — Question Bank", "the title carries the site name and the section");
eq(meta.description, "Osler — Adaptive question bank with instant explanations.", "and so does the description");
eq(meta.openGraph.title, meta.title, "the Open Graph title matches the page title");
eq(meta.openGraph.description, meta.description, "and the description");
eq(meta.openGraph.siteName, "Osler", "the site name is published");
eq(meta.openGraph.type, "website", "sections are website-typed");
eq(meta.openGraph.images, [{
  url: "/assets/og/bank.png", width: 1200, height: 630, alt: "Osler — Question Bank", type: "image/png",
}], "the card image is the section's own 1200x630 png");
eq(meta.twitter, {
  card: "summary_large_image",
  title: meta.title,
  description: meta.description,
  images: ["/assets/og/bank.png"],
}, "the twitter card reuses the same title, description and image");

// --- every og type the app can ask for has an image behind it -------------
// The type is a union in the source, so a section can name one of these at any
// time; an image path with no file behind it is a broken preview everywhere
// the section is shared.
const OG_TYPES = ["quiz", "bank", "flashcard", "osce", "library", "video", "written"];
for (const ogType of OG_TYPES) {
  const built = buildSectionMetadata(section({ ogType }));
  const url = built.openGraph.images[0].url;
  eq(url, `/assets/og/${ogType}.png`, `${ogType}: the image path follows the type`);
  ok(existsSync(`public${url}`), `${ogType}: ${url} exists in public/`);
}

// --- the sections the app actually ships ----------------------------------
const SECTIONS = [
  ["/qbank", "Question Bank", "bank"],
  ["/osce", "OSCE Stations", "osce"],
  ["/library", "Clinical Library", "library"],
  ["/flashcards", "Flashcards", "flashcard"],
  ["/videos", "Video Lessons", "video"],
];
for (const [, titleSuffix, ogType] of SECTIONS) {
  const built = buildSectionMetadata(section({ titleSuffix, ogType }));
  ok(existsSync(`public${built.openGraph.images[0].url}`), `${titleSuffix}: its preview image exists`);
  ok(built.title.startsWith("Osler — "), `${titleSuffix}: the title is site-qualified`);
}

if (failures.length) {
  console.error(`test:section-metadata - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:section-metadata - ok");
