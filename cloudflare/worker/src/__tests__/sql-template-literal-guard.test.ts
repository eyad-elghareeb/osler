import { describe, expect, it } from "vitest";

/**
 * Round 32 P0: six session/refresh SQL statements carried the deletion
 * guard as a string literal inside the template literal — an interpolation
 * whose whole body was a quoted `${...}` — so the SQL sent to D1 contained
 * the literal text and every login/refresh failed with a syntax error.
 * Stub-DB tests pattern-matched the SQL and never executed it, so nothing
 * caught it. This scan pins the shape: that form is never intended.
 */
const sources = import.meta.glob("../**/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

describe("SQL template literals", () => {
  it("never interpolate a quoted ${...} string", () => {
    const offenders = Object.entries(sources)
      .filter(([path]) => !path.includes("__tests__"))
      .filter(([, src]) => /\$\{"\$\{/.test(src) || /\$\{'\$\{/.test(src))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });
});
