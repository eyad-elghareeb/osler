/**
 * Stage-2 service gating: Analytics Engine + Queues are optional and off by
 * default. These tests pin the "absent binding OR absent flag = no-op" contract
 * so a free-tier instance can never be changed by deploying the paid code.
 */

import { describe, it, expect, vi } from "vitest";
import { emailQueueEnabled, enqueueEmails } from "../queue";
import { telemetryAnalyticsEnabled, writeAeEvents } from "../telemetry-ae";

function envWithConfig(config: unknown): any {
  return {
    CONTENT: { get: vi.fn(async () => ({ text: async () => JSON.stringify(config) })) },
    CONFIG_CACHE: undefined,
  };
}

describe("telemetryAnalyticsEnabled", () => {
  it("is false without the AE binding, regardless of config", async () => {
    expect(await telemetryAnalyticsEnabled({ ...envWithConfig({ worker: { telemetry: { analyticsEngine: true } } }) })).toBe(false);
  });

  it("is false with the binding but no opt-in flag", async () => {
    expect(await telemetryAnalyticsEnabled({ ...envWithConfig({}), TELEMETRY_AE: { writeDataPoint: vi.fn() } })).toBe(false);
  });

  it("is true only with both the binding and the flag", async () => {
    const env = { ...envWithConfig({ worker: { telemetry: { analyticsEngine: true } } }), TELEMETRY_AE: { writeDataPoint: vi.fn() } };
    expect(await telemetryAnalyticsEnabled(env)).toBe(true);
  });

  it("writeAeEvents is a no-op without a binding and never throws", () => {
    expect(() => writeAeEvents({}, [{ eventType: "x", path: "", metricName: "", value: 1, browser: "", device: "", connection: "", createdAt: 1, sessionId: "s" }])).not.toThrow();
  });
});

describe("emailQueueEnabled", () => {
  it("is false without the queue binding", async () => {
    expect(await emailQueueEnabled(envWithConfig({ worker: { async: { emailQueue: true } } }))).toBe(false);
  });

  it("is false with the binding but no flag", async () => {
    expect(await emailQueueEnabled({ ...envWithConfig({}), EMAIL_QUEUE: { sendBatch: vi.fn() } })).toBe(false);
  });

  it("is true with both, and enqueues one body-wrapped job per message", async () => {
    const sendBatch = vi.fn(async () => {});
    const env = { ...envWithConfig({ worker: { async: { emailQueue: true } } }), EMAIL_QUEUE: { sendBatch } };
    expect(await emailQueueEnabled(env)).toBe(true);
    const enqueued = await enqueueEmails(env, [
      { to: "a@example.com", subject: "s", text: "t", html: "h" },
      { to: "b@example.com", subject: "s2", text: "t2", html: "h2" },
    ]);
    expect(enqueued).toBe(2);
    expect(sendBatch).toHaveBeenCalledOnce();
    const bodies = sendBatch.mock.calls[0][0];
    expect(bodies).toHaveLength(2);
    expect(bodies[0].body.kind).toBe("email");
    expect(bodies[0].body.message.to).toBe("a@example.com");
    expect(bodies[1].body.message.to).toBe("b@example.com");
    expect(bodies[0].body.message.idempotencyKey).toBeTruthy();
    expect(bodies[1].body.message.idempotencyKey).not.toBe(bodies[0].body.message.idempotencyKey);
  });

  it("enqueue failure returns 0 so the caller falls back to inline delivery", async () => {
    const env = {
      ...envWithConfig({ worker: { async: { emailQueue: true } } }),
      EMAIL_QUEUE: { sendBatch: vi.fn(async () => { throw new Error("queue down"); }) },
    };
    expect(await enqueueEmails(env, [{ to: "a@example.com", subject: "s", text: "t", html: "h" }])).toBe(0);
  });
});
