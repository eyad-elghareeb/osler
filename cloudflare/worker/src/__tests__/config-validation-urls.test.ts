import { describe, it, expect } from "vitest";
import { sensitiveConfigChanges, validateConfigDocument } from "../config-validation";

/**
 * Config fields that reach a navigable sink or carry a student's key:
 * site.githubRepo / site.url land in an `<a href>` in Settings,
 * site.supportEmail in a `mailto:` href, and defaults.ai.gatewayUrl is
 * the browser-direct Gemini base the student's own key is sent to.
 * The worker twin (worker.ai.gatewayUrl) already refused private /
 * credential / query-smuggling bases; these pin the same rule on every
 * spelling of the destination, plus the href fields. cloud.apiUrl is
 * the same class of field one level up: it is where the client sends
 * its session token and login password, and the stored value is
 * projected to students over the build-baked one.
 */
describe("config URL fields", () => {
  const doc = (patch: Record<string, unknown>) => ({ site: {}, ...patch });

  it("accepts plain https site links and a plain support address", () => {
    expect(validateConfigDocument(doc({
      site: {
        githubRepo: "https://github.com/eyad-elghareeb/osler",
        url: "https://osler.example.test",
        supportEmail: "support+osler@example.test",
      },
    })).ok).toBe(true);
    expect(validateConfigDocument(doc({
      site: { githubRepo: "", url: "", supportEmail: "" },
    })).ok).toBe(true);
  });

  it("refuses scriptable and credential-carrying site links", () => {
    for (const githubRepo of [
      "javascript:alert(1)",
      "java\tscript:alert(1)",
      "\u0001javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "https://user:pass@github.com/eyad-elghareeb/osler",
      "//github.com/eyad-elghareeb/osler",
      "not a url",
    ]) {
      const verdict = validateConfigDocument(doc({ site: { githubRepo } }));
      expect(verdict.ok, githubRepo).toBe(false);
    }
    expect(validateConfigDocument(doc({ site: { url: "javascript:alert(1)" } })).ok).toBe(false);
  });

  it("refuses a support address that smuggles mail headers", () => {
    for (const supportEmail of [
      "support@example.test?subject=hi&cc=evil@example.test",
      "support@example.test&cc=evil@example.test",
      "two words@example.test",
      "a@b@example.test",
      "support@localhost",
    ]) {
      const verdict = validateConfigDocument(doc({ site: { supportEmail } }));
      expect(verdict.ok, supportEmail).toBe(false);
    }
  });

  it("holds defaults.ai.gatewayUrl to the worker gateway rule", () => {
    const withGateway = (gatewayUrl: string) =>
      validateConfigDocument(doc({ defaults: { ai: { gatewayUrl } } }));
    expect(withGateway("").ok).toBe(true);
    expect(withGateway("https://gateway.example.test/v1beta").ok).toBe(true);
    for (const gatewayUrl of [
      "http://gateway.example.test/v1beta",
      "https://127.0.0.1/v1beta",
      "https://192.168.1.10/v1beta",
      "https://user:pass@gateway.example.test/v1beta",
      "https://gateway.example.test/v1beta?x=1",
      "https://gateway.example.test:8443/v1beta",
      "javascript:alert(1)",
    ]) {
      const verdict = withGateway(gatewayUrl);
      expect(verdict.ok, gatewayUrl).toBe(false);
      if (!verdict.ok) expect(verdict.code).toBe("invalid_gateway_url");
    }
  });

  it("holds cloud.apiUrl to the gateway rule, with same-origin and loopback spellings", () => {
    const withApiUrl = (apiUrl: string) =>
      validateConfigDocument(doc({ cloud: { enabled: true, apiUrl } }));
    for (const apiUrl of [
      "",
      "same-origin",
      " Same-Origin ",
      "https://osler-cloud.example.workers.dev",
      "https://api.example.test/osler",
      "http://localhost:8787",
      "http://127.0.0.1:8787",
      "http://[::1]:8787",
    ]) {
      expect(withApiUrl(apiUrl).ok, apiUrl).toBe(true);
    }
    for (const apiUrl of [
      "http://api.example.test",
      "http://192.168.1.10:8787",
      "https://127.0.0.1",
      "https://10.0.0.5",
      "https://user:pass@api.example.test",
      "https://api.example.test?next=/v1/config",
      "https://api.example.test#fragment",
      "https://api.example.test:8443",
      "javascript:alert(1)",
      "//api.example.test",
      "not a url",
    ]) {
      expect(withApiUrl(apiUrl).ok, apiUrl).toBe(false);
    }
  });

  it("names a cloud.apiUrl host change in the sensitive diff, by origin only", () => {
    expect(sensitiveConfigChanges(
      { cloud: { apiUrl: "same-origin" } },
      { cloud: { apiUrl: "https://api.example.net/osler" } },
    )).toEqual([
      { label: "cloud.apiUrl", before: "same-origin", after: "https://api.example.net", host: true },
    ]);
    expect(sensitiveConfigChanges(
      { cloud: { apiUrl: "https://api.example.test" } },
      { cloud: { apiUrl: "" } },
    )).toEqual([
      { label: "cloud.apiUrl", before: "https://api.example.test", after: null, host: true },
    ]);
    // A path-only move on the same host is not a host change.
    expect(sensitiveConfigChanges(
      { cloud: { apiUrl: "https://api.example.test/osler" } },
      { cloud: { apiUrl: "https://api.example.test/other" } },
    )).toEqual([]);
  });
});
