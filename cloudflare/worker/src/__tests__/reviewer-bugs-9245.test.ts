import { describe, expect, it } from "vitest";
import { readClientFrame } from "../voice-protocol";

/**
 * Reviewer round at dev 9245bd9f: the voice setup frame was the one
 * client boundary still reading present-but-invalid fields as absent.
 * `transcripts: "true"` negotiated transcripts OFF, a non-array
 * `history` (or a turn with a misspelled role) silently dropped the
 * conversation the reconnect was meant to restore, and a non-base64
 * audio payload was forwarded to the provider, whose error then
 * ended the student's session. Absent stays absent; present and
 * unreadable refuses, like every other body reader since round 62.
 */
describe("voice setup frame refuses present-but-invalid fields", () => {
  const setup = (extra: Record<string, unknown>) =>
    readClientFrame(JSON.stringify({ type: "setup", systemPrompt: "hi", ...extra }));

  it("keeps the valid shapes exactly as before", () => {
    expect(setup({})).toEqual({
      kind: "frame",
      frame: { type: "setup", systemPrompt: "hi", transcripts: false, history: [] },
    });
    expect(setup({ transcripts: true, history: [{ role: "user", text: "hello" }] })).toEqual({
      kind: "frame",
      frame: {
        type: "setup",
        systemPrompt: "hi",
        transcripts: true,
        history: [{ role: "user", text: "hello" }],
      },
    });
  });

  it("refuses a transcripts flag that is not a boolean", () => {
    for (const transcripts of ["true", 1, null, {}]) {
      expect(setup({ transcripts })).toEqual({ kind: "reject" });
    }
  });

  it("refuses a history that is not an array of turns", () => {
    for (const history of ["hello", {}, null, 42]) {
      expect(setup({ history })).toEqual({ kind: "reject" });
    }
  });

  it("refuses a history turn it cannot read instead of dropping it", () => {
    for (const turn of [
      null,
      "hello",
      { role: "assistant", text: "hello" },
      { role: "user" },
      { text: "hello" },
      { role: "user", text: 42 },
    ]) {
      expect(setup({ history: [{ role: "model", text: "ok" }, turn] })).toEqual({ kind: "reject" });
    }
  });

  it("refuses audio that is not base64 instead of forwarding it", () => {
    for (const audio of ["not base64!", "   ", "AAECAwQ", "AA=A", "data:audio/pcm;base64,AAEC"]) {
      expect(readClientFrame(JSON.stringify({ type: "audio.in", audio }))).toEqual({ kind: "reject" });
    }
    expect(readClientFrame(JSON.stringify({ type: "audio.in", audio: "AAECAwQ=" })).kind).toBe("frame");
    expect(readClientFrame(JSON.stringify({ type: "audio.in", audio: "" }))).toEqual({ kind: "drop" });
  });
});
