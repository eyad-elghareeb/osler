/**
 * Email provider optimisation: fallback, idempotent retry, timeouts, dedupe.
 *
 * The defects these pin, all in the old single-provider path:
 *  - a service binding with no shared token counted as "ready" and then
 *    failed every send against the relay's auth check, shadowing a working
 *    Resend config behind it;
 *  - with several providers configured (and none explicitly selected) a
 *    transient failure of the first lost the message instead of trying the
 *    next configured provider;
 *  - Resend sends carried no Idempotency-Key, so a safe retry was impossible
 *    and a 429/5xx was final;
 *  - no fetch carried a timeout, so a hung provider hung the auth request;
 *  - identical messages in one batch were sent (and billed / rate-limited)
 *    once per copy;
 *  - enqueueing a cohort larger than one Queues sendBatch call (100) threw
 *    and dumped the whole fan-out back inline.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { resolveEmailProvider, emailProviderReady, sendEmail, sendEmailBatch } from "../email";
import { enqueueEmails } from "../queue";

const MSG = { to: "student@example.com", subject: "Reset", text: "t", html: "h" };
const RESEND = { RESEND_API_KEY: "re_test", EMAIL_FROM: "no-reply@example.com" };
const RELAY = { EMAIL_WORKER_URL: "https://relay.example.workers.dev///", EMAIL_WORKER_TOKEN: "tok" };

function db(): any {
  const rows: unknown[][] = [];
  return {
    rows,
    batch: vi.fn(async (stmts: any[]) => { rows.push(stmts.map((s) => s.__bind)); return []; }),
    prepare: vi.fn(() => ({ bind: vi.fn((...args: unknown[]) => ({ __bind: args, run: vi.fn(async () => { rows.push([args]); }) })) })),
  };
}

afterEach(() => vi.restoreAllMocks());

describe("provider resolution", () => {
  it("a binding without the shared token is not ready and does not shadow Resend", () => {
    const env = { EMAIL: { fetch: vi.fn() } as any, ...RESEND };
    expect(resolveEmailProvider(env)).toBe("resend");
    expect(emailProviderReady({ EMAIL: { fetch: vi.fn() } as any })).toBe(false);
    expect(resolveEmailProvider({ EMAIL: { fetch: vi.fn() } as any, EMAIL_WORKER_TOKEN: "tok", ...RESEND })).toBe("binding");
  });

  it("whitespace-only secrets do not count as configured", () => {
    expect(resolveEmailProvider({ RESEND_API_KEY: "  ", EMAIL_FROM: "no-reply@example.com" })).toBeNull();
    expect(resolveEmailProvider({ EMAIL_WORKER_URL: " https://relay.example.workers.dev/ ", EMAIL_WORKER_TOKEN: " tok " })).toBe("relay");
  });
});

describe("single send fallback + retry", () => {
  it("falls back to the next configured provider on a transient failure (auto mode)", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      String(url).includes("relay.example")
        ? new Response(JSON.stringify({ error: "smtp down" }), { status: 502 })
        : new Response(JSON.stringify({ id: "re-1" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const database = db();
    const res = await sendEmail({ ...RELAY, ...RESEND }, database, MSG);
    expect(res.ok).toBe(true);
    // relay tried (with one idempotent retry), then Resend carried it
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes("api.resend.com"))).toBe(true);
    // the log names the provider that actually sent
    const logged = database.rows.flat();
    expect(logged[0][3]).toBe("resend");
    expect(logged[0][4]).toBe("sent");
  });

  it("an explicit selection never falls back", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 502 }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await sendEmail({ ...RELAY, ...RESEND, EMAIL_PROVIDER: "relay" }, null, MSG);
    expect(res.status).toBe(502);
    expect(fetchMock.mock.calls.every((c) => String(c[0]).includes("relay.example"))).toBe(true);
  });

  it("does not fall back on a definitive 422 (invalid recipient)", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: "invalid" }), { status: 422 }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await sendEmail({ ...RELAY, ...RESEND }, null, MSG);
    expect(res.status).toBe(422);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("retries Resend once on 429 with the same Idempotency-Key and a timeout signal", async () => {
    const seen: any[] = [];
    const fetchMock = vi.fn(async (_url: string, init: any) => {
      seen.push(init);
      return seen.length === 1
        ? new Response("{}", { status: 429, headers: { "retry-after": "0" } })
        : new Response(JSON.stringify({ id: "re-2" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const res = await sendEmail({ ...RESEND }, null, MSG);
    expect(res.ok).toBe(true);
    expect(seen).toHaveLength(2);
    expect(seen[0].headers["idempotency-key"]).toBeTruthy();
    expect(seen[1].headers["idempotency-key"]).toBe(seen[0].headers["idempotency-key"]);
    expect(seen[0].signal).toBeInstanceOf(AbortSignal);
  });

  it("normalises a relay URL with trailing slashes and trims the token", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await sendEmail({ EMAIL_WORKER_URL: " https://relay.example.workers.dev/// ", EMAIL_WORKER_TOKEN: " tok " }, null, MSG);
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://relay.example.workers.dev/send");
    expect((fetchMock.mock.calls[0][1] as any).headers.authorization).toBe("Bearer tok");
  });
});

describe("batch sending", () => {
  it("dedupes identical messages in one batch", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: "1" }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const result: any = await sendEmailBatch({ ...RESEND }, null, [MSG, { ...MSG }, { ...MSG, to: "other@example.com" }]);
    const sent = JSON.parse((fetchMock.mock.calls[0][1] as any).body);
    expect(sent).toHaveLength(2);
    expect(result.sent).toBe(2);
    expect(result.failed).toHaveLength(0);
  });

  it("retries only the relay-failed messages through the fallback provider", async () => {
    const fetchMock = vi.fn(async (url: string, init: any) => {
      if (String(url).includes("relay.example")) {
        return new Response(JSON.stringify({
          sent: 1, total: 2,
          results: [
            { to: "a@example.com", sent: true },
            { to: "b@example.com", sent: false, error: "rate limited" },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: [{ id: "x" }] }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const database = db();
    const result: any = await sendEmailBatch({ ...RELAY, ...RESEND }, database, [
      { ...MSG, to: "a@example.com" }, { ...MSG, to: "b@example.com" },
    ]);
    expect(result.sent).toBe(2);
    expect(result.failed).toHaveLength(0);
    const resendCall = fetchMock.mock.calls.find((c) => String(c[0]).includes("api.resend.com"));
    const body = JSON.parse((resendCall![1] as any).body);
    expect(body).toHaveLength(1);
    expect(body[0].to).toEqual(["b@example.com"]);
    // one log row per message, provider = who actually carried it
    const logged = database.rows.flat();
    expect(logged.map((r: any) => [r[1], r[3], r[4]])).toEqual([
      ["a@example.com", "relay", "sent"],
      ["b@example.com", "resend", "sent"],
    ]);
  });

  it("reports failed messages so the queue consumer can retry just those", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    const result: any = await sendEmailBatch({ ...RESEND }, null, [MSG]);
    expect(result.sent).toBe(0);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0].to).toBe(MSG.to);
  });
});

describe("queue enqueue", () => {
  const envWith = (sendBatch: any) => ({
    CONTENT: { get: vi.fn(async () => ({ text: async () => JSON.stringify({ worker: { async: { emailQueue: true } } }) })) },
    EMAIL_QUEUE: { sendBatch },
  });

  it("chunks a cohort larger than one sendBatch call", async () => {
    const sendBatch = vi.fn(async () => {});
    const messages = Array.from({ length: 250 }, (_, i) => ({ ...MSG, to: `u${i}@example.com` }));
    const enqueued: any = await enqueueEmails(envWith(sendBatch) as any, messages);
    expect(enqueued).toBe(250);
    expect(sendBatch).toHaveBeenCalledTimes(3);
    for (const call of sendBatch.mock.calls) expect(call[0].length).toBeLessThanOrEqual(100);
  });

  it("reports how many were enqueued before a partial failure", async () => {
    let calls = 0;
    const sendBatch = vi.fn(async () => { calls += 1; if (calls === 2) throw new Error("queue down"); });
    const messages = Array.from({ length: 150 }, (_, i) => ({ ...MSG, to: `u${i}@example.com` }));
    const enqueued: any = await enqueueEmails(envWith(sendBatch) as any, messages);
    expect(enqueued).toBe(100);
  });
});
