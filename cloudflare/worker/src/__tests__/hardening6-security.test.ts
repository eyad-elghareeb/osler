import { describe, expect, it } from "vitest";
import { csvEscape, handleExamAssetRequest } from "../exams";
import { mintExamAssetTicket, verifyExamAssetTicket } from "../exam-asset-ticket";
import { readClientFrame } from "../voice-protocol";

/**
 * Round-6 security: exams integrity, realtime/DO frames, media/R2 serving.
 * Each case here was red before its fix.
 */

describe("exam CSV exports cannot carry spreadsheet formulas", () => {
  it("neutralises formula-leading student text but leaves numbers numeric", () => {
    // A written answer / display name is student-controlled text landing in
    // an admin's spreadsheet; a leading = + - @ (or tab/CR before one) is a
    // formula to Excel/Sheets, not text.
    expect(csvEscape("=2+2")).toBe(`"'=2+2"`);
    expect(csvEscape("+2+2")).toBe(`"'+2+2"`);
    expect(csvEscape("-2+2")).toBe(`"'-2+2"`);
    expect(csvEscape("@SUM(A1:A9)")).toBe(`"'@SUM(A1:A9)"`);
    expect(csvEscape("\t=2+2")).toBe(`"'\t=2+2"`);
    expect(csvEscape("  =2+2")).toBe(`"'  =2+2"`);
    // Pipe and percent starters, and a CR/LF blank run in front of a
    // starter, are formula-shaped to some spreadsheet readers too.
    expect(csvEscape("|2+2")).toBe(`"'|2+2"`);
    expect(csvEscape("%2+2")).toBe(`"'%2+2"`);
    expect(csvEscape("\r=2+2")).toBe(`"'\n=2+2"`);
    expect(csvEscape("\n@SUM(A1:A9)")).toBe(`"'\n@SUM(A1:A9)"`);
    // The whole whitespace class counts as the blank run, not just
    // space/tab/CR/LF: VT, FF, NBSP and BOM are trimmed by some reader
    // before it decides a cell is a formula.
    expect(csvEscape("\v=2+2")).toBe(`"'\v=2+2"`);
    expect(csvEscape("\f+2+2")).toBe(`"'\f+2+2"`);
    expect(csvEscape("\u00A0-2+2")).toBe(`"'\u00A0-2+2"`);
    expect(csvEscape("\uFEFF|2+2")).toBe(`"'\uFEFF|2+2"`);
    expect(csvEscape(" \t\n%2+2")).toBe(`"' \t\n%2+2"`);
    // Whitespace in front of ordinary text is not a formula.
    expect(csvEscape("\u00A0plain")).toBe(`"\u00A0plain"`);
    // Ordinary text and real numbers are untouched.
    expect(csvEscape("plain answer")).toBe(`"plain answer"`);
    expect(csvEscape(-5)).toBe(`"-5"`);
    expect(csvEscape(87.5)).toBe(`"87.5"`);
  });
});

describe("voice client frames are bounded at the prompt ceiling", () => {
  it("rejects a text turn past the 20,000-char ceiling the setup prompt already has", () => {
    const huge = "x".repeat(20_001);
    expect(readClientFrame(JSON.stringify({ type: "text.in", text: huge }))).toEqual({ kind: "reject" });
    expect(readClientFrame(JSON.stringify({ type: "text.in", text: "x".repeat(20_000) })).kind).toBe("frame");
  });

  it("rejects a setup whose history turns exceed the same ceiling", () => {
    const frame = {
      type: "setup",
      systemPrompt: "You are the patient.",
      transcripts: true,
      history: [{ role: "user", text: "x".repeat(20_001) }],
    };
    expect(readClientFrame(JSON.stringify(frame))).toEqual({ kind: "reject" });
  });
});

describe("exam asset serving refuses junk instead of faulting", () => {
  it("answers 404 for malformed percent-encoding in the asset name", async () => {
    const env = { EXAMS_DB: {}, DB: {}, JWT_SECRET: "test", CONTENT: {} } as any;
    const url = new URL("https://worker.test/v1/exams/exam-1/assets/%E0%A4%A?t=x");
    const response = await handleExamAssetRequest(
      env,
      new Request(url),
      url,
      "https://worker.test",
      () => true,
      () => "127.0.0.1",
    );
    expect(response?.status).toBe(404);
  });

  it("refuses an oversized asset ticket before hashing it", async () => {
    const env = { JWT_SECRET: "test-secret" };
    // A validly signed ticket whose payload is far past the 1024-char cap the
    // realtime ticket already enforces: verification used to HMAC the whole
    // attacker-supplied string and accept it.
    const ticket = await mintExamAssetTicket(env, "exam-1", "u".repeat(2000), Date.now() + 60_000, "attempt-1");
    expect(ticket.length).toBeGreaterThan(1024);
    expect(await verifyExamAssetTicket(env, ticket, "exam-1")).toBeNull();
    const normal = await mintExamAssetTicket(env, "exam-1", "user-1", Date.now() + 60_000, "attempt-1");
    expect(await verifyExamAssetTicket(env, normal, "exam-1")).toEqual({ userId: "user-1", attemptId: "attempt-1" });
  });

  it("serves a byte range of exam media instead of the whole object per seek", async () => {
    const bytes = "0123456789";
    const stmt = (sql: string): any => ({
      bind: () => stmt(sql),
      first: async () => {
        if (sql.includes("FROM exams")) return { id: "exam-1", content_id: "content-1" };
        if (sql.includes("FROM content_objects")) return { r2_key_base: "content/exam/content-1", origin_r2_key: null, published_r2_key: null };
        if (sql.includes("FROM exam_attempts")) return { ok: 1 };
        return null;
      },
      all: async () => ({ results: [] }),
      run: async () => ({ meta: { changes: 0 } }),
    });
    const db = { prepare: stmt, batch: async (s: unknown[]) => s } as any;
    const env = {
      DB: db,
      EXAMS_DB: db,
      JWT_SECRET: "test-secret",
      CONTENT: {
        head: async () => ({
          size: bytes.length,
          httpMetadata: { contentType: "video/mp4" },
          writeHttpMetadata: (h: Headers) => h.set("content-type", "video/mp4"),
        }),
        get: async (_key: string, opts?: { range?: { offset: number; length: number } }) => ({
          body: opts?.range ? bytes.slice(opts.range.offset, opts.range.offset + opts.range.length) : bytes,
          size: bytes.length,
          httpMetadata: { contentType: "video/mp4" },
          writeHttpMetadata: (h: Headers) => h.set("content-type", "video/mp4"),
        }),
      },
    } as any;
    const ticket = await mintExamAssetTicket(env, "exam-1", "user-1", Date.now() + 60_000, "attempt-range");
    const url = new URL(`https://worker.test/v1/exams/exam-1/assets/media/clip.mp4?t=${ticket}`);
    const response = await handleExamAssetRequest(
      env,
      new Request(url, { headers: { range: "bytes=2-5" } }),
      url,
      "https://worker.test",
      () => true,
      () => "127.0.0.1",
    );
    expect(response?.status).toBe(206);
    expect(response?.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(await response!.text()).toBe("2345");
  });
});
