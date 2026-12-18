import { describe, it, expect } from "vitest";
import source from "../index.ts?raw";

/**
 * A media token is the weakest credential the worker issues: it lives in a URL,
 * so it lands in logs and history, and it is minted for anyone with a session or
 * a guest credential. It must therefore open exactly one door — published
 * content — and nothing else. Sessions, sync, exams, account export and every
 * admin route stay behind a real session.
 *
 * These guards are structural on purpose: the risk is not that the check is
 * wrong today, it is that someone later adds `verifyMediaToken` to a route where
 * a URL-borne token is not good enough.
 */
/**
 * The body of `async function <name>(`, from its declaration to the closing
 * brace that sits in column 0.
 *
 * These guards used to slice a fixed character count from the declaration,
 * which stopped covering the function the moment it grew: a longer gate was
 * cut in half, so the guard failed for a reason that had nothing to do with the
 * credential ladder it exists to protect. Measuring the function itself keeps
 * the guard pointed at the thing it is about, however much the gate grows.
 */
function functionBody(name: string): string {
  const start = source.indexOf(`async function ${name}(`);
  if (start === -1) throw new Error(`index.ts has no async function ${name}`);
  // Nested blocks close with an indented brace; only the function's own end is
  // flush left, which is what the file's style guarantees.
  const end = source.indexOf("\n}\n", start);
  if (end === -1) throw new Error(`could not find the end of ${name} in index.ts`);
  return source.slice(start, end + 3);
}

describe("media token scope", () => {
  it("is accepted in exactly one place: the content access gate", () => {
    const calls = source.match(/verifyMediaToken\(/g) ?? [];
    // One call site (inside contentAccessGranted) plus the import line.
    expect(calls.length).toBe(1);
    expect(functionBody("contentAccessGranted")).toContain("verifyMediaToken(");
  });

  it("is minted by exactly one route", () => {
    const mints = source.match(/mintMediaToken\(/g) ?? [];
    expect(mints.length).toBe(1);
    expect(source).toContain('url.pathname === "/v1/media/token"');
  });

  it("never authorizes the edit feed's siblings: the gate is the only entry", () => {
    // contentAccessGranted itself must keep the credential ladder in the order
    // that keeps the cheap checks first: guest, media, session.
    const body = functionBody("contentAccessGranted");
    const guest = body.indexOf("verifyGuestToken(");
    const media = body.indexOf("verifyMediaToken(");
    const session = body.indexOf("requireUser(");
    expect(guest).toBeGreaterThan(-1);
    expect(media).toBeGreaterThan(guest);
    expect(session).toBeGreaterThan(media);
  });
});
