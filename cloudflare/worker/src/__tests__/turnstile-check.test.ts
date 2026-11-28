import { describe, it, expect } from "vitest";
import { turnstileResponseValid } from "../turnstile-check";

describe("turnstileResponseValid", () => {
  it("rejects a failed siteverify", () => {
    expect(turnstileResponseValid({ success: false }, "osler-auth", "example.com")).toBe(false);
    expect(turnstileResponseValid({}, "osler-auth", "example.com")).toBe(false);
  });

  it("accepts a token whose widget omitted the action (older clients / test keys)", () => {
    expect(turnstileResponseValid({ success: true }, "osler-auth", "example.com")).toBe(true);
    expect(turnstileResponseValid({ success: true, action: "" }, "osler-auth", "example.com")).toBe(true);
    expect(turnstileResponseValid({ success: true, action: "   " }, "osler-auth", "example.com")).toBe(true);
  });

  it("rejects a non-empty action solved for a different widget", () => {
    expect(turnstileResponseValid({ success: true, action: "osler-guest" }, "osler-auth", "example.com")).toBe(false);
    expect(turnstileResponseValid({ success: true, action: "osler-auth" }, "osler-auth", "example.com")).toBe(true);
  });

  it("rejects a token solved on another hostname, and skips the check without an expected host", () => {
    expect(turnstileResponseValid({ success: true, hostname: "evil.example" }, "osler-auth", "good.example")).toBe(false);
    expect(turnstileResponseValid({ success: true, hostname: "evil.example" }, "osler-auth", null)).toBe(true);
    expect(turnstileResponseValid({ success: true, hostname: "good.example" }, "osler-auth", "good.example")).toBe(true);
  });
});
