#!/usr/bin/env node
/**
 * Id and Gemini base-URL guards: `npm run test:helper-guards`.
 *
 * Two small helpers whose failure mode is a broken user action rather than a
 * wrong pixel:
 *   - `randomId` (`src/lib/osler/random.ts`) is the only path to an id, and
 *     the modules that use it run on user actions (open the assistant, save a
 *     note, highlight text, file a ticket). On an iOS older than 15.4
 *     `crypto.randomUUID` does not exist; calling the global directly throws
 *     and takes the action down. The fallback must stay UUID-shaped: the
 *     analytics worker only honours a UUID event id, so a merely-unique
 *     fallback made every re-queued batch on an old device store and
 *     charge its events again.
 *   - `geminiApiBase` (`src/lib/osler/gemini-url.ts`) picks the base URL for
 *     browser-direct Gemini calls. A malformed admin gateway URL silently
 *     sends every AI request to a path that 404s.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/random.ts", "--bundle", "--platform=node", "--format=cjs", "--outfile=out/.random.cjs", "--log-level=error"],
);

// The Gemini helper reads the instance config through a relative import, which
// esbuild cannot alias, so the test bundles the real module with only that
// import rewritten to a stub. The copy is generated from the source on every
// run, so it cannot drift from it.
fs.writeFileSync("out/.gemini-config-stub.js", `
export function getConfig() { return globalThis.__config; }
`);
const geminiSource = fs
  .readFileSync("src/lib/osler/gemini-url.ts", "utf8")
  .replace('from "./config"', 'from "./.gemini-config-stub.js"');
if (!geminiSource.includes(".gemini-config-stub.js")) {
  console.error("test:helper-guards - could not stub the config import; the source line changed");
  process.exit(1);
}
fs.writeFileSync("out/.gemini-url-src.ts", geminiSource);
runNpx(
  ["esbuild", "out/.gemini-url-src.ts", "--bundle", "--platform=node", "--format=cjs", "--outfile=out/.gemini-url.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const { randomId } = requireBundle("../out/.random.cjs");
const { geminiApiBase, GEMINI_DIRECT_BASE } = requireBundle("../out/.gemini-url.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };

const realCrypto = globalThis.crypto;
const setCrypto = (value) => Object.defineProperty(globalThis, "crypto", { value, configurable: true, writable: true });

// --- randomId: the modern path --------------------------------------------
setCrypto({ randomUUID: () => "11111111-2222-3333-4444-555555555555" });
eq(randomId(), "11111111-2222-3333-4444-555555555555", "a browser with randomUUID uses it directly");

// --- randomId: the fallbacks ----------------------------------------------
// Every fallback path returns a well-formed v4 UUID — the shape server
// boundaries (the analytics event id) check before honouring the id.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
setCrypto({});
const noUuid = randomId();
ok(UUID_RE.test(noUuid), "a browser without randomUUID still returns a UUID-shaped id");

setCrypto({ getRandomValues: (bytes) => { bytes.fill(0xab); return bytes; } });
eq(randomId(), "abababab-abab-4bab-abab-abababababab", "getRandomValues bytes are formatted as a v4 UUID");

setCrypto({ getRandomValues: () => { throw new Error("locked down"); } });
ok(UUID_RE.test(randomId()), "a getRandomValues that throws still returns a UUID-shaped id");

setCrypto({ randomUUID: () => { throw new Error("locked down"); } });
let threw = null;
let fromThrow = "";
try {
  fromThrow = randomId();
} catch (error) {
  threw = error;
}
eq(threw, null, "a randomUUID that throws never escapes");
ok(UUID_RE.test(fromThrow), "and the fallback id is still UUID-shaped");

setCrypto(undefined);
const noCrypto = randomId();
ok(UUID_RE.test(noCrypto), "a browser with no crypto object at all still returns a UUID-shaped id");

// The helper is the only path: no other client module may call the global
// (analytics, annotations and epub highlights each carried a copy, and
// the analytics copy's fallback was the non-UUID shape above).
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = `${dir}/${entry.name}`;
  return entry.isDirectory() ? walk(path) : [path];
});
const directCallers = walk("src")
  .filter((path) => /\.tsx?$/.test(path) && path !== "src/lib/osler/random.ts")
  .filter((path) => fs.readFileSync(path, "utf8").includes("randomUUID"));
eq(directCallers, [], "no client module outside random.ts touches crypto.randomUUID directly");

// Uniqueness: two ids made in the same millisecond must not collide.
setCrypto({});
const ids = new Set();
for (let i = 0; i < 5000; i += 1) ids.add(randomId());
eq(ids.size, 5000, "five thousand ids made in a tight loop are all distinct");

setCrypto(realCrypto);
eq(randomId().length, 36, "and the real environment still returns a UUID");

// --- geminiApiBase ---------------------------------------------------------
globalThis.__config = undefined;
eq(geminiApiBase(), GEMINI_DIRECT_BASE, "with no instance config the call goes straight to Google");
eq(GEMINI_DIRECT_BASE, "https://generativelanguage.googleapis.com/v1beta", "and the direct base is the documented v1beta endpoint");

globalThis.__config = { defaults: { ai: {} } };
eq(geminiApiBase(), GEMINI_DIRECT_BASE, "an instance with no gateway configured also goes direct");

globalThis.__config = { defaults: { ai: { gatewayUrl: "" } } };
eq(geminiApiBase(), GEMINI_DIRECT_BASE, "an empty gateway URL means direct");

globalThis.__config = { defaults: { ai: { gatewayUrl: "   " } } };
eq(geminiApiBase(), GEMINI_DIRECT_BASE, "and so does a whitespace-only one");

globalThis.__config = { defaults: { ai: { gatewayUrl: "  https://gateway.example.com/gemini  " } } };
eq(geminiApiBase(), "https://gateway.example.com/gemini", "a configured gateway is used, trimmed of surrounding spaces");

globalThis.__config = { defaults: { ai: { gatewayUrl: "https://gateway.example.com/gemini/" } } };
eq(geminiApiBase(), "https://gateway.example.com/gemini", "and its trailing slashes are stripped so paths join cleanly");

globalThis.__config = { defaults: { ai: { gatewayUrl: "https://gateway.example.com///" } } };
eq(geminiApiBase(), "https://gateway.example.com", "however many trailing slashes there are");

globalThis.__config = { defaults: {} };
eq(geminiApiBase(), GEMINI_DIRECT_BASE, "a config with no ai block goes direct rather than throwing");

globalThis.__config = { defaults: { ai: { gatewayUrl: "https://gateway.example.com/v1beta" } } };
eq(`${geminiApiBase()}/models`, "https://gateway.example.com/v1beta/models", "so a path appended to the base has exactly one slash");

globalThis.__config = undefined;

if (failures.length) {
  console.error(`test:helper-guards - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:helper-guards - ok");
