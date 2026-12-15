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
describe("media token scope", () => {
  it("is accepted in exactly one place: the content access gate", () => {
    const calls = source.match(/verifyMediaToken\(/g) ?? [];
    // One call site (inside contentAccessGranted) plus the import line.
    expect(calls.length).toBe(1);
    const gate = source.slice(source.indexOf("async function contentAccessGranted"), source.indexOf("async function contentAccessGranted") + 1200);
    expect(gate).toContain("verifyMediaToken(");
  });

  it("is minted by exactly one route", () => {
    const mints = source.match(/mintMediaToken\(/g) ?? [];
    expect(mints.length).toBe(1);
    expect(source).toContain('url.pathname === "/v1/media/token"');
  });

  it("never authorizes the edit feed's siblings: the gate is the only entry", () => {
    // contentAccessGranted itself must keep the credential ladder in the order
    // that keeps the cheap checks first: guest, media, session.
    const start = source.indexOf("async function contentAccessGranted");
    const body = source.slice(start, start + 1400);
    const guest = body.indexOf("verifyGuestToken(");
    const media = body.indexOf("verifyMediaToken(");
    const session = body.indexOf("requireUser(");
    expect(guest).toBeGreaterThan(-1);
    expect(media).toBeGreaterThan(guest);
    expect(session).toBeGreaterThan(media);
  });
});
