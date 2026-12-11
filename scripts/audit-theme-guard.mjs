/**
 * Verify the theme-provider's CSS-injection guard still rejects breakout
 * attempts after the character blacklist was narrowed.
 *
 * Run: node scripts/audit-theme-guard.mjs
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
const provider = readFileSync(join(root, "src/components/osler/theme-provider.tsx"), "utf8");

/* take the real guard out of the provider and strip its TS annotations */
const i = provider.indexOf("function isSafeThemeColor");
const end = provider.indexOf("\n}", provider.indexOf("return (", i)) + 2;
const js = provider
  .slice(i, end)
  .replace(/function isSafeThemeColor\(value: string\): boolean/, "function guard(value)")
  .replace(/\n\}$/, "\n}");
const guard = new Function(`${js}; return guard;`)();

/* [value, should be accepted] */
const CASES = [
  // legitimate palette values — must be accepted
  ["oklch(1 0 0 / 8%)", true],
  ["oklch(0.7 0.18 145)", true],
  ["oklch(0.5 0.1 200 / 0.5)", true],
  ["oklch(0.99 0.005 95)", true],
  ["#fff", true],
  ["#0f172a", true],
  ["#0f172a80", true],
  ["red", true],
  ["transparent", true],
  ["rgb(1 2 3 / 0.4)", true],
  ["hsl(210 40% 50%)", true],
  // breakout attempts — must be rejected
  ["red;} body{background:url(x)", false],
  ["ok);}html{display:none", false],
  ["url(evil)", false],
  ["expression(alert(1))", false],
  ["oklch(0.5 0.1 200) ; * {display:none}", false],
  ["a}b{c:d", false],
  ['@import "x"', false],
  ["oklch(0.5,0.1,200) ) ;}", false],
  ["oklch(0.5)/*", false],
  ["\\75rl(x)", false],
  ["oklch(1 0 0 / 8%);--evil:1", false],
  ["red\n;}html{display:none", false],
  ["oklch(0.5 0.1 200)\n}\nbody{color:red", false],
  ["}*/body{display:none}/*", false],
  ["a".repeat(101), false],
];

let bad = 0;
for (const [value, shouldAccept] of CASES) {
  const got = guard(value);
  const ok = got === shouldAccept;
  if (!ok) bad++;
  const shown = value.length > 44 ? value.slice(0, 41) + "..." : value;
  console.log(
    `${ok ? "ok  " : "FAIL"}  want=${String(shouldAccept).padEnd(5)} got=${String(got).padEnd(5)}  ${JSON.stringify(shown)}`,
  );
}

console.log(bad ? `\n${bad} case(s) behaved unexpectedly` : `\nall ${CASES.length} cases behave as expected`);
process.exit(bad ? 1 : 0);
