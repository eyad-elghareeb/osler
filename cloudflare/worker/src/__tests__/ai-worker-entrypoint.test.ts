import { describe, expect, it } from "vitest";
import aiIndexSource from "../../../ai-worker/src/index.ts?raw";
import emailIndexSource from "../../../email-worker/src/index.ts?raw";

// A Worker entrypoint module may only export handlers (and Durable Object
// classes): workerd refuses to start otherwise. The AI worker shipped
// `export const DEFAULT_VOICE_SECONDS` beside its default handler, so it
// could not start at all — in `wrangler dev` or deployed — while every
// in-process test stayed green because none of them booted workerd. The
// local instance trial caught it by actually starting the worker; this
// guard keeps the shape from coming back between trial runs.
describe("side worker entrypoints export only handlers", () => {
  for (const [name, source] of [
    ["ai-worker", aiIndexSource],
    ["email-worker", emailIndexSource],
  ] as const) {
    it(`${name} has no non-handler named exports`, () => {
      const namedExports = source
        .split("\n")
        .filter((line) => /^export\s+(?!default\b|interface\b|type\b)/.test(line));
      expect(namedExports).toEqual([]);
      expect(source).toContain("export default");
    });
  }
});
