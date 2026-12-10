#!/usr/bin/env node
/**
 * Gemini model choices: `npm run test:gemini-models`.
 *
 * `gemini-models.ts` is the single source of the model ids the app offers and
 * the defaults it falls back to; the worker keeps no allowlist of its own, so
 * whatever is here is what gets called. A default that is not in the list is
 * silent: the Settings selector shows nothing selected, and a fresh install
 * asks for a model the picker cannot display.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild", "src/lib/osler/gemini-models.ts", "--bundle", "--platform=node", "--format=cjs",
  "--outfile=out/.gemini-models.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const {
  DEFAULT_GEMINI_MODEL, DEFAULT_GEMINI_LIVE_MODEL, GEMINI_MODELS, GEMINI_LIVE_MODELS,
} = requireBundle("../out/.gemini-models.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };

const checkList = (name, models) => {
  ok(models.length > 0, `${name}: is not empty`);
  const ids = models.map(([id]) => id);
  const labels = models.map(([, label]) => label);
  eq(new Set(ids).size, ids.length, `${name}: every id appears once`);
  eq(new Set(labels).size, labels.length, `${name}: every label appears once`);
  for (const [id, label] of models) {
    eq(id, id.toLowerCase(), `${id}: is lower case`);
    ok(!/\s/.test(id), `${id}: has no whitespace`);
    ok(/^(gemini|gemma)-/.test(id), `${id}: is a Gemini or Gemma model id`);
    ok(typeof label === "string" && label.trim() === label && label.length > 0, `${id}: has a trimmed label`);
  }
  return ids;
};

const textIds = checkList("the text model list", GEMINI_MODELS);
const liveIds = checkList("the live model list", GEMINI_LIVE_MODELS);

// --- the defaults are choices the app actually offers ---------------------
ok(textIds.includes(DEFAULT_GEMINI_MODEL), `the default text model (${DEFAULT_GEMINI_MODEL}) is in the list`);
ok(liveIds.includes(DEFAULT_GEMINI_LIVE_MODEL), `the default live model (${DEFAULT_GEMINI_LIVE_MODEL}) is in the list`);

// --- the labels say what the default is ----------------------------------
const defaultLabel = GEMINI_MODELS.find(([id]) => id === DEFAULT_GEMINI_MODEL)?.[1] ?? "";
ok(/default/i.test(defaultLabel), "the default model's label says it is the default");
const defaultLiveLabel = GEMINI_LIVE_MODELS.find(([id]) => id === DEFAULT_GEMINI_LIVE_MODEL)?.[1] ?? "";
ok(/default/i.test(defaultLiveLabel), "and so does the default live model's label");

// --- no id is in both lists ----------------------------------------------
const shared = textIds.filter((id) => liveIds.includes(id));
eq(shared, [], "no model id appears in both lists");

if (failures.length) {
  console.error(`test:gemini-models - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:gemini-models - ok");
