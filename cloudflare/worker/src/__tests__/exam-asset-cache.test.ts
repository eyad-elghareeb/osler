import { describe, it, expect } from "vitest";
import { handleExamAssetRequest, mintExamAssetTicket } from "../exams";

// Exam pack assets are the same bytes for every student of an exam, so they
// are held in the edge cache keyed on the path — the ticket is deliberately
// NOT part of the key. These tests pin the two halves of that trade: a hit
// costs no R2 read, and authorization still runs before the hit (a cache
// entry must never be a way around the ticket or the attempt check).

const SECRET = "test-secret";

function makeEnv() {
  let reads = 0;
  const stmt = (sql: string) => ({
    bind: (..._args: unknown[]) => stmt(sql),
    first: async () => {
      if (sql.includes("FROM exams")) return { id: "exam-1", content_id: "content-1" };
      if (sql.includes("FROM content_objects")) {
        return { r2_key_base: "content/exam/content-1", origin_r2_key: null, published_r2_key: null };
      }
      if (sql.includes("FROM exam_attempts")) return { ok: 1 };
      return null;
    },
    all: async () => ({ results: [] }),
    run: async () => ({ meta: { changes: 0 } }),
  });
  const db = { prepare: stmt, batch: async (statements: unknown[]) => statements } as unknown as D1Database;
  const env = {
    DB: db,
    EXAMS_DB: db,
    JWT_SECRET: SECRET,
    CONTENT: {
      get: async () => {
        reads += 1;
        return {
          body: "PNG-BYTES",
          etag: "exam-etag-1",
          httpMetadata: { contentType: "image/png" },
          writeHttpMetadata: (headers: Headers) => headers.set("content-type", "image/png"),
        };
      },
    },
  } as unknown as Parameters<typeof handleExamAssetRequest>[0];
  return { env, reads: () => reads };
}

async function bodyText(response: Response): Promise<string> {
  return new TextDecoder().decode(await response.arrayBuffer());
}

function makeCtx() {
  const pending: Promise<unknown>[] = [];
  return { ctx: { waitUntil: (p: Promise<unknown>) => void pending.push(p) }, settle: async () => void (await Promise.all(pending)) };
}

async function ticketFor(env: Parameters<typeof handleExamAssetRequest>[0], attemptId: string) {
  return mintExamAssetTicket(env, "exam-1", "user-1", Date.now() + 60_000, attemptId);
}

describe("exam asset edge cache", () => {
  it("serves a second student's read from the edge without touching R2", async () => {
    const { env, reads } = makeEnv();
    const { ctx, settle } = makeCtx();
    const first = await ticketFor(env, "attempt-1");
    const second = await ticketFor(env, "attempt-2");

    const one = await handleExamAssetRequest(
      env,
      new Request(`https://host/v1/exams/exam-1/assets/images/fig.png?t=${first}`),
      new URL(`https://host/v1/exams/exam-1/assets/images/fig.png?t=${first}`),
      "https://site.example",
      () => true,
      () => "1.2.3.4",
      ctx,
    );
    await settle();
    expect(one!.status).toBe(200);
    expect(await bodyText(one!)).toBe("PNG-BYTES");
    expect(reads()).toBe(1);

    // A different student's ticket, same object: the key drops the ticket, so
    // this is a hit and costs no second read.
    const two = await handleExamAssetRequest(
      env,
      new Request(`https://host/v1/exams/exam-1/assets/images/fig.png?t=${second}`),
      new URL(`https://host/v1/exams/exam-1/assets/images/fig.png?t=${second}`),
      "https://site.example",
      () => true,
      () => "5.6.7.8",
      ctx,
    );
    expect(two!.status).toBe(200);
    expect(await bodyText(two!)).toBe("PNG-BYTES");
    expect(reads()).toBe(1);
  });

  it("a hit answers the browser with private, not the public header the edge entry needed", async () => {
    const { env } = makeEnv();
    const { ctx, settle } = makeCtx();
    const ticket = await ticketFor(env, "attempt-5");
    const url = new URL(`https://host/v1/exams/exam-1/assets/images/privacy.png?t=${ticket}`);
    const first = await handleExamAssetRequest(env, new Request(url), url, "https://site.example", () => true, () => "1.1.1.1", ctx);
    await settle();
    expect(first!.headers.get("cache-control")).toBe("private, max-age=600");
    const second = await handleExamAssetRequest(env, new Request(url), url, "https://site.example", () => true, () => "1.1.1.1", ctx);
    expect(second!.headers.get("cache-control")).toBe("private, max-age=600");
  });

  it("re-stamps the CORS origin on a hit, because the entry was keyed on the path", async () => {
    const { env } = makeEnv();
    const { ctx, settle } = makeCtx();
    const ticket = await ticketFor(env, "attempt-3");
    const url = new URL(`https://host/v1/exams/exam-1/assets/images/other.png?t=${ticket}`);
    const first = await handleExamAssetRequest(env, new Request(url), url, "https://one.example", () => true, () => "1.1.1.1", ctx);
    await settle();
    expect(first!.headers.get("access-control-allow-origin")).toBe("https://one.example");

    const second = await handleExamAssetRequest(env, new Request(url), url, "https://two.example", () => true, () => "1.1.1.1", ctx);
    expect(second!.status).toBe(200);
    expect(second!.headers.get("access-control-allow-origin")).toBe("https://two.example");
  });

  it("refuses an invalid ticket even when the object is already cached", async () => {
    const { env, reads } = makeEnv();
    const { ctx, settle } = makeCtx();
    const ticket = await ticketFor(env, "attempt-4");
    const good = new URL(`https://host/v1/exams/exam-1/assets/images/secret.png?t=${ticket}`);
    await handleExamAssetRequest(env, new Request(good), good, "https://site.example", () => true, () => "1.1.1.1", ctx);
    await settle();
    expect(reads()).toBe(1);

    // Authorization runs BEFORE the cache lookup: a warm entry is not a pass.
    const bad = new URL("https://host/v1/exams/exam-1/assets/images/secret.png?t=junk");
    const refused = await handleExamAssetRequest(env, new Request(bad), bad, "https://site.example", () => true, () => "1.1.1.1", ctx);
    expect(refused!.status).toBe(401);
    expect(await bodyText(refused!)).not.toContain("PNG-BYTES");
  });

  it("answers 401 without a ticket at all, and never reads R2", async () => {
    const { env, reads } = makeEnv();
    const url = new URL("https://host/v1/exams/exam-1/assets/images/fig.png");
    const res = await handleExamAssetRequest(env, new Request(url), url, "https://site.example", () => true, () => "1.1.1.1");
    expect(res!.status).toBe(401);
    expect(reads()).toBe(0);
  });
});

describe("exam asset conditional requests", () => {
  it("answers 304 on an edge hit when the client holds the entry's ETag", async () => {
    const { env, reads } = makeEnv();
    const { ctx, settle } = makeCtx();
    const ticket = await ticketFor(env, "attempt-6");
    const url = new URL(`https://host/v1/exams/exam-1/assets/images/conditional.png?t=${ticket}`);
    const first = await handleExamAssetRequest(env, new Request(url), url, "https://site.example", () => true, () => "1.1.1.1", ctx);
    await settle();
    expect(first!.status).toBe(200);
    const etag = first!.headers.get("etag");
    expect(etag).toBe('"exam-etag-1"');
    expect(reads()).toBe(1);

    // Revalidation against the warm entry: 304, no body, no R2 read.
    const revalidated = await handleExamAssetRequest(
      env,
      new Request(url, { headers: { "if-none-match": etag! } }),
      url,
      "https://site.example",
      () => true,
      () => "1.1.1.1",
      ctx,
    );
    expect(revalidated!.status).toBe(304);
    expect(await bodyText(revalidated!)).toBe("");
    expect(revalidated!.headers.get("etag")).toBe(etag);
    expect(revalidated!.headers.get("cache-control")).toBe("private, max-age=600");
    expect(reads()).toBe(1);

    // A stale tag still gets the bytes from the hit.
    const stale = await handleExamAssetRequest(
      env,
      new Request(url, { headers: { "if-none-match": '"someone-elses"' } }),
      url,
      "https://site.example",
      () => true,
      () => "1.1.1.1",
      ctx,
    );
    expect(stale!.status).toBe(200);
    expect(await bodyText(stale!)).toBe("PNG-BYTES");
    expect(reads()).toBe(1);
  });
});
