#!/usr/bin/env node
/**
 * The first-run card's gate, executed rather than grepped.
 * Run: npm run test:first-paint-card-gate
 *
 * The pin test (`test-first-paint-card.mjs`) proves the gate's keys are present
 * in the script. Presence is not behaviour: `if (done) return` can be inverted
 * and every string it names is still there. An inverted gate does not fail
 * quietly, either - it shows the onboarding card to a signed-in student, on a
 * page they did not ask for, and the only report is a complaint.
 *
 * So this runs the shipped script string against hand-rolled stubs and checks
 * the one thing that matters: is the node created. No jsdom, no browser, no new
 * dependency in the test path - six cases fit in a stub object, and a stub
 * cannot rot the way a DOM shim does.
 */
import { createRequire } from "node:module";
import { mkdirSync, readFileSync } from "node:fs";
import esbuild from "esbuild";

const OUT = ".first-paint-card-build/gate.cjs";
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
const { FIRST_PAINT_CARD_SCRIPT: script, FIRST_PAINT_CARD_ID: id } = require(`../${OUT}`);

/** Just enough document for the script: create, look up, append. */
function stubDocument() {
  const nodes = [];
  return {
    nodes,
    getElementById: (wanted) => nodes.find((n) => n.id === wanted) ?? null,
    createElement: () => ({
      id: "",
      attrs: {},
      innerHTML: "",
      setAttribute(name, value) {
        this.attrs[name] = value;
      },
    }),
    body: {
      appendChild(node) {
        nodes.push(node);
        return node;
      },
    },
    documentElement: {
      appendChild(node) {
        nodes.push(node);
        return node;
      },
    },
  };
}

const stubStorage = (entries = {}) => ({
  getItem: (key) => (key in entries ? entries[key] : null),
});

/**
 * Run the shipped script once and report whether it created the card, plus the
 * node when it did.
 */
function run({ pathname = "/", search = "", hash = "", local = {}, session = {} } = {}) {
  const document = stubDocument();
  const fn = new Function("location", "localStorage", "sessionStorage", "document", script);
  fn({ pathname, search, hash }, stubStorage(local), stubStorage(session), document);
  const node = document.nodes.find((n) => n.id === id) ?? null;
  return { created: !!node, node, count: document.nodes.length };
}

let failures = 0;
const ok = (name, condition, detail = "") => {
  if (condition) {
    console.log(`  ok   ${name}`);
  } else {
    failures++;
    console.error(`  FAIL ${name}${detail ? ` :: ${detail}` : ""}`);
  }
};

/* ── the six cases ───────────────────────────────────────────────── */

{
  const r = run({ pathname: "/" });
  ok("a first run on / gets the card", r.created);
  ok("the card is created once, not twice", r.count === 1, `${r.count} nodes`);
  if (r.node) {
    ok("the card is hidden from assistive tech", r.node.attrs["aria-hidden"] === "true", JSON.stringify(r.node.attrs));
    ok("the card carries the wizard's markup", String(r.node.innerHTML).includes("Set up"));
  }
}
{
  const r = run({ pathname: "/login" });
  ok("a first run on /login gets the card", r.created);
}
{
  const r = run({ pathname: "/", local: { "osler-onboarding-complete": "1" } });
  ok("a device that finished onboarding gets no card", !r.created);
}
for (const [key, where] of [
  ["osler-local-session", "local"],
  ["osler-cloud-refresh-v1", "local"],
  ["osler-cloud-session-v1", "session"],
]) {
  const r = run({ pathname: "/", local: where === "local" ? { [key]: "x" } : {}, session: where === "session" ? { [key]: "x" } : {} });
  ok(`a session marker (${key}) suppresses the card`, !r.created);
}
for (const [label, args] of [
  ["?reset=", { search: "?reset=abc" }],
  ["?verify=", { search: "?verify=abc" }],
  ["?cloudAuthError=", { search: "?cloudAuthError=google" }],
  ["#cloudAuth", { hash: "#cloudAuth=ticket" }],
]) {
  const r = run({ pathname: "/login", ...args });
  ok(`a bearer link (${label}) suppresses the card`, !r.created);
}
{
  const r = run({ pathname: "/qbank" });
  ok("a route that is not / or /login gets no card", !r.created);
}
{
  // Storage that throws (private mode) reads as "already onboarded", the same
  // rule `isOnboardingComplete()` uses: never trap a user in the wizard.
  const document = stubDocument();
  const fn = new Function("location", "localStorage", "sessionStorage", "document", script);
  fn({ pathname: "/", search: "", hash: "" }, { getItem() { throw new Error("blocked"); } }, stubStorage(), document);
  ok("blocked storage gets no card", document.nodes.length === 0);
}

if (failures) {
  console.error(`\ntest-first-paint-card-gate: ${failures} failure${failures === 1 ? "" : "s"}.`);
  process.exit(1);
}
console.log("\ntest-first-paint-card-gate: the card appears exactly when it should.");
