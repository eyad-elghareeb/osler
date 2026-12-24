import { describe, it, expect, vi } from "vitest";
import { emailProviderReady, emailProviderName, sendEmailBatch, passwordResetEmail } from "../email";

function db(): any {
  const batched: unknown[][] = [];
  return {
    batch: vi.fn(async (stmts: unknown[]) => { batched.push(stmts); return []; }),
    prepare: vi.fn(() => ({ bind: vi.fn(() => ({})) })),
    __batched: batched,
  };
}

describe("native Cloudflare Email Sending provider", () => {
  const base = { EMAIL_SEND: { send: vi.fn(async () => ({ messageId: "m-1" })) }, EMAIL_FROM: "no-reply@example.com" };

  it("is selected only with both binding and from address", () => {
    expect(emailProviderReady(base)).toBe(true);
    expect(emailProviderName(base)).toBe("cloudflare");
    expect(emailProviderReady({ EMAIL_SEND: base.EMAIL_SEND })).toBe(false);
    expect(emailProviderName({ EMAIL_SEND: base.EMAIL_SEND })).not.toBe("cloudflare");
  });

  it("sends each message via the binding and logs in D1 batches of 50", async () => {
    const send = vi.fn(async () => ({ messageId: "m-1" }));
    const database = db();
    const messages = Array.from({ length: 26 }, (_, i) => ({ to: `u${i}@example.com`, subject: "s", text: "t", html: "h" }));
    await sendEmailBatch({ EMAIL_SEND: { send }, EMAIL_FROM: "no-reply@example.com" }, database, messages);
    expect(send).toHaveBeenCalledTimes(26);
    expect(send.mock.calls[0][0]).toMatchObject({ from: "no-reply@example.com", to: "u0@example.com" });
    expect(database.batch).toHaveBeenCalledTimes(1);
  });

  it("a provider failure is logged per message and does not throw", async () => {
    const send = vi.fn(async () => { throw new Error("quota"); });
    const database = db();
    const rendered = passwordResetEmail("https://example.com/reset");
    const msg = { to: "u@example.com", subject: "Reset your password", text: rendered.text, html: rendered.html };
    const result = await sendEmailBatch({ EMAIL_SEND: { send }, EMAIL_FROM: "no-reply@example.com" }, database, [msg]);
    expect(result.sent).toBe(0);
    expect(result.failed).toEqual([msg]);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toMatchObject({ to: "u@example.com", subject: "Reset your password", from: "no-reply@example.com" });
    expect(database.batch).toHaveBeenCalledOnce();
  });
});
