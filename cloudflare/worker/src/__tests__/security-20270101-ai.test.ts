import { describe, expect, it } from "vitest";
import {
  effectiveFeatures,
  readAiSettings,
  validateDecisionsBody,
} from "../ai-policy";
import { normalizeGatewayBase, validGatewayBaseUrl } from "../webhook-url";
import {
  base64DecodedBytes,
  readClientFrame,
  voiceAudioBudgetBytes,
  voiceTextBudgetChars,
} from "../voice-protocol";
import { judgeLegacyGeminiCall, legacyUsageFromText } from "../legacy-gemini";
import { gatewayHeaders } from "../../../ai-worker/src/headers.ts";

/**
 * Security lane 2027-01-01 (AI): the pure-policy halves of the fixes.
 * Route-level halves live in the route suites beside their routes.
 */

describe("gateway base URL", () => {
  it("rejects query, fragment and non-443 ports", () => {
    expect(validGatewayBaseUrl("https://gateway.example.com/v1?x=1").ok).toBe(false);
    expect(validGatewayBaseUrl("https://gateway.example.com/v1#frag").ok).toBe(false);
    expect(validGatewayBaseUrl("https://gateway.example.com:8443/v1").ok).toBe(false);
    expect(validGatewayBaseUrl("https://gateway.example.com:443/v1").ok).toBe(true);
    expect(validGatewayBaseUrl("https://gateway.example.com/v1").ok).toBe(true);
  });

  it("normalizes origin+path for the discovery key-scope comparison", () => {
    expect(normalizeGatewayBase("https://openrouter.ai/api/v1/")).toBe("https://openrouter.ai/api/v1");
    expect(normalizeGatewayBase("https://openrouter.ai/api/v1?key=1")).toBeNull();
    expect(normalizeGatewayBase("https://evil.example/api/v1")).not.toBe(
      normalizeGatewayBase("https://openrouter.ai/api/v1"),
    );
  });
});

describe("cf-aig headers", () => {
  const req = {
    userId: "u1", feature: "tutor", funding: "instance",
    cache: { enabled: true, ttlSec: 600 }, logPayloads: false,
  } as any;

  it("sends no cf-aig-* header to a non-gateway destination", () => {
    const headers = gatewayHeaders(req, "sk-provider", "gw-secret", false);
    expect(Object.keys(headers).filter((name) => name.startsWith("cf-aig-"))).toEqual([]);
    expect(headers.authorization).toBe("Bearer sk-provider");
  });

  it("sends the full set only via the gateway", () => {
    const headers = gatewayHeaders(req, "sk-provider", "gw-secret", true);
    expect(headers["cf-aig-authorization"]).toBe("Bearer gw-secret");
    expect(headers["cf-aig-no-wholesale"]).toBe("true");
    expect(headers["cf-aig-metadata"]).toContain("u1");
  });
});

describe("student effective features", () => {
  it("hides the admin feature from the student view only", () => {
    const settings = readAiSettings({});
    const student = effectiveFeatures(settings, { studentView: true }).map((f) => f.feature);
    const admin = effectiveFeatures(settings).map((f) => f.feature);
    expect(student).not.toContain("admin");
    expect(admin).toContain("admin");
    expect(student).toContain("voice");
  });
});

describe("decisions shape", () => {
  const valid = {
    model: "gemini-decision-2",
    input: "QUESTION: … STUDENT'S ANSWER: …",
    questions: {
      c0: {
        type: "noul",
        instructions: "Meets the criterion?",
        criteria: { true_description: "yes", false_description: "no" },
      },
      score: { type: "score", instructions: "How much?", criteria: ["none", "all"] },
    },
  };

  it("accepts the grading shape and drops the caller model", () => {
    const verdict = validateDecisionsBody(valid);
    expect(verdict.ok).toBe(true);
    if (verdict.ok) expect(Object.keys(verdict.body)).toEqual(["input", "questions"]);
  });

  it("refuses choice questions, extra fields and oversized input", () => {
    expect(validateDecisionsBody({
      input: "x",
      questions: { q: { type: "choice", criteria: { A: "a" } } },
    }).ok).toBe(false);
    expect(validateDecisionsBody({ ...valid, tools: [] }).ok).toBe(false);
    expect(validateDecisionsBody({ ...valid, input: "x".repeat(60_001) }).ok).toBe(false);
    expect(validateDecisionsBody({ input: "x", questions: {} }).ok).toBe(false);
  });

  it("caps the question count and the score count", () => {
    const many = Object.fromEntries(
      Array.from({ length: 65 }, (_, i) => [`c${i}`, { type: "noul" }]),
    );
    expect(validateDecisionsBody({ input: "x", questions: many }).ok).toBe(false);
    expect(validateDecisionsBody({
      input: "x",
      questions: { a: { type: "score" }, b: { type: "score" } },
    }).ok).toBe(false);
  });
});

describe("voice volume budgets", () => {
  it("sizes audio at 1.25x realtime plus slack, text above the setup caps", () => {
    // 600s at 16kHz PCM16: realtime is 19.2 MB.
    expect(voiceAudioBudgetBytes(600, 16_000)).toBe(16_000 * 2 * (750 + 10));
    expect(voiceTextBudgetChars(600)).toBeGreaterThan(80_000);
    expect(base64DecodedBytes("QUJD")).toBe(3);
    expect(base64DecodedBytes("QUE=")).toBe(2);
  });

  it("refuses a history whose total chars blow the cap, and an oversized audio frame", () => {
    const history = Array.from({ length: 10 }, () => ({ role: "user", text: "x".repeat(7_000) }));
    const setup = readClientFrame(JSON.stringify({
      type: "setup", systemPrompt: "p", transcripts: false, history,
    }));
    expect(setup.kind).toBe("reject");
    const bigAudio = Buffer.alloc(300_000).toString("base64");
    expect(readClientFrame(JSON.stringify({ type: "audio.in", audio: bigAudio })).kind).toBe("reject");
    const smallAudio = Buffer.alloc(4_096).toString("base64");
    expect(readClientFrame(JSON.stringify({ type: "audio.in", audio: smallAudio })).kind).toBe("frame");
  });
});

describe("legacy Gemini gate", () => {
  const settings = readAiSettings({});
  const call = (over: Record<string, unknown> = {}) => judgeLegacyGeminiCall({
    settings,
    endpoint: "generateContent",
    model: "gemini-3.5-flash-lite",
    feature: "grade",
    isStaff: false,
    body: { contents: [{ parts: [{ text: "hi" }] }] },
    ...over,
  } as any);

  it("allows an offered model on an enabled feature and clamps output", () => {
    const verdict = call({ body: { contents: [], generationConfig: { maxOutputTokens: 999_999 }, tools: [{}] } });
    expect(verdict.ok).toBe(true);
    if (verdict.ok) {
      expect((verdict.body.generationConfig as any).maxOutputTokens).toBe(8_192);
      expect(verdict.body.tools).toBeUndefined();
    }
  });

  it("refuses when Google is removed from studentKeyProviders", () => {
    const verdict = call({ settings: readAiSettings({ studentKeyProviders: ["deepseek"] }) });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.code).toBe("ai_student_key_off");
  });

  it("refuses an unlisted model, a disabled feature and admin for a student", () => {
    expect(call({ model: "gemini-ultra-video" }).ok).toBe(false);
    const off = call({ settings: readAiSettings({ features: { grade: { enabled: false } } }) });
    expect(off.ok).toBe(false);
    const admin = call({ feature: "admin" });
    expect(admin.ok).toBe(false);
    if (!admin.ok) expect(admin.status).toBe(403);
    expect(call({ feature: "admin", isStaff: true }).ok).toBe(true);
  });

  it("reads the final usageMetadata from a response", () => {
    const text = 'data: {"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":2}}\n' +
      'data: {"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":5,"cachedContentTokenCount":3}}';
    expect(legacyUsageFromText(text)).toEqual({ input: 12, output: 5, cachedInput: 3 });
  });
});
