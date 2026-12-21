import { describe, it, expect } from "vitest";
import rawIndexSource from "../index.ts?raw";
import rawAccessSource from "../pack-access.ts?raw";
import { sourceMap, sourceText } from "./source-text";

const indexSource = sourceText(rawIndexSource);
const accessSource = sourceText(rawAccessSource);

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
 *
 * The credential ladder moved out of the content handler and into
 * `requestReader` (pack-access.ts) when the paid verdict started needing the
 * same identity the gate does. That is a move, not a widening: there is still
 * exactly one place in the Worker that accepts a media token, and it is still
 * the ladder that decides who may read content. These tests follow the ladder
 * to its new home rather than pinning it to a file name.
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
function functionBody(source: string, name: string): string {
  const start = source.indexOf(`async function ${name}(`);
  if (start === -1) throw new Error(`no async function ${name}`);
  // Nested blocks close with an indented brace; only the function's own end is
  // flush left, which is what the file's style guarantees.
  const end = source.indexOf("\n}\n", start);
  if (end === -1) throw new Error(`could not find the end of ${name}`);
  return source.slice(start, end + 3);
}

/** Every Worker source file that could plausibly carry a credential check —
 *  the route handlers and the MCP server. Test files are excluded: they drive
 *  the verifier directly to prove it works, which is not an acceptance path. */
const workerSources = sourceMap(import.meta.glob(["../*.ts", "../mcp/*.ts", "../shared/*.ts"], { query: "?raw", import: "default", eager: true }));

function filesMatching(needle: RegExp): string[] {
  return Object.entries(workerSources)
    .filter(([, text]) => needle.test(text))
    .map(([path]) => path.replace("../", ""))
    .sort();
}

describe("media token scope", () => {
  it("is accepted in exactly one place: the reader resolver", () => {
    // Two files mention the verifier at all: the module that defines it and the
    // one place that accepts it. A third file appearing here is the bug this
    // test exists for.
    expect(filesMatching(/verifyMediaToken\(/)).toEqual(["guest-credential.ts", "pack-access.ts"]);
    expect(functionBody(accessSource, "resolveReader")).toContain("verifyMediaToken(");
    // And the content handler no longer reaches for a credential itself: it
    // asks for the reader, so there is one answer per request.
    expect(indexSource).not.toContain("verifyMediaToken(");
  });

  it("is minted by exactly one route", () => {
    // The module that defines the minter, and the one route that calls it.
    expect(filesMatching(/mintMediaToken\(/)).toEqual(["guest-credential.ts", "index.ts"]);
    const mints = indexSource.match(/mintMediaToken\(/g) ?? [];
    expect(mints.length).toBe(1);
    expect(indexSource).toContain('url.pathname === "/v1/media/token"');
  });

  it("keeps the credential ladder in the order that puts the cheap checks first", () => {
    const body = functionBody(accessSource, "resolveReader");
    const guest = body.indexOf("verifyGuestToken(");
    const media = body.indexOf("verifyMediaToken(");
    const session = body.indexOf("args.session(");
    expect(guest).toBeGreaterThan(-1);
    expect(media).toBeGreaterThan(guest);
    expect(session).toBeGreaterThan(media);
  });

  it("keeps the content gate asking the resolver rather than a credential", () => {
    // The gate moved to shared/access.ts when the seams were split, so the
    // guard follows the function rather than a file name - a guard pinned to
    // index.ts would have gone green on an empty slice, or thrown, and either
    // way stopped protecting the ladder it exists for.
    // `find` would take the first of two and pass, so the count is asserted
    // rather than described: a second copy of the gate is exactly the state
    // this guard exists to prevent.
    const holders = filesMatching(/async function contentAccessGranted\(/);
    expect(holders, "contentAccessGranted should exist in exactly one worker source").toHaveLength(1);
    const body = functionBody(workerSources["../" + holders[0]], "contentAccessGranted");
    expect(body).toContain("requestReader(");
    expect(body).not.toContain("verifyGuestToken(");
    expect(body).not.toContain("verifyMediaToken(");
    // The session resolver is handed TO requestReader rather than consulted
    // here, which is what keeps one identity per request.
    expect(body).toContain("session: () => requireUser(request, env, ctx)");
  });
});
