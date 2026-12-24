#!/usr/bin/env node
/**
 * What the plan card shows: `npm run test:plan-card`.
 *
 * The card used to render nothing whenever `plan` was null, which hid a lapsed
 * student's own pack and their real free allowance. The decision moved into
 * `src/lib/osler/plan-card-state.ts` so it can be asserted here, without a
 * browser. The pixels are not verified by this — the sentences and the numbers
 * are.
 */
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.plan-card.cjs";
runNpx(["esbuild", "src/lib/osler/plan-card-state.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"]);

const require = createRequire(import.meta.url);
const { planCardView } = require(`../${OUT}`);

const failures = [];
function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) failures.push(`${label}: expected ${e}, got ${a}`);
}

/* Nothing to say yet, and an instance that sells nothing: both stay silent. */
eq(planCardView(false, null), { kind: "hidden" }, "not loaded renders nothing");
eq(planCardView(true, null), { kind: "hidden" }, "no answer renders nothing");
eq(
  planCardView(true, { plan: null, ai: null, storage: null, packs: [] }),
  { kind: "hidden" },
  "an instance with no billing renders nothing",
);

/* A plan in force. */
eq(
  planCardView(true, {
    plan: { name: "Plus", answersPerDay: 200, voiceMinutesPerDay: 240, storageBytes: 200_000_000, expiresAt: 1_900_000_000_000 },
    ai: { answersPerDay: 200, answersUsedToday: 7, tokensPerDay: 360_000 },
    storage: { usedBytes: 12_000_000, limitBytes: 200_000_000 },
    packs: ["qbank/pack-a"],
  }),
  {
    kind: "plan",
    name: "Plus",
    answersPerDay: 200,
    answersUsed: 7,
    voiceMinutesPerDay: 240,
    storage: { usedBytes: 12_000_000, limitBytes: 200_000_000 },
    expiresAt: 1_900_000_000_000,
  },
  "a live plan renders its own numbers",
);

/* The case this exists for: no plan, but a pack the student bought. */
eq(
  planCardView(true, {
    plan: null,
    ai: { answersPerDay: 33, answersUsedToday: 4, tokensPerDay: 60_000 },
    storage: { usedBytes: 3_000_000, limitBytes: 25_600_000 },
    packs: ["qbank/pack-b", "qbank/pack-a"],
  }),
  {
    kind: "free",
    answersPerDay: 33,
    answersUsed: 4,
    storage: { usedBytes: 3_000_000, limitBytes: 25_600_000 },
    packs: ["qbank/pack-a", "qbank/pack-b"],
  },
  "a lapsed plan shows the free allowance and the packs still owned, sorted",
);

/* A pack on its own, with no allowance block at all. */
eq(
  planCardView(true, { plan: null, ai: null, storage: null, packs: ["qbank/pack-a"] }),
  { kind: "free", answersPerDay: 0, answersUsed: 0, storage: null, packs: ["qbank/pack-a"] },
  "a pack with no allowance still renders",
);

if (failures.length) {
  console.error(`test:plan-card FAILED (${failures.length})`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log("test:plan-card ok: hidden, live plan, lapsed plan with owned packs");
