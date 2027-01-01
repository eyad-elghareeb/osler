// Two browser-plane holes, each pinned by the property that closes it.
//
// 1. The webhook dispatcher followed redirects. The destination host is vetted
//    when the hook is SAVED (`validWebhookUrl` refuses localhost, private
//    ranges and numeric IP encodings), and a followed 302 re-targets the
//    request after that check — a public host can answer `Location:
//    http://169.254.169.254/` and the Worker would fetch it.
//
// 2. The Gemini proxy interpolated the caller's `endpoint` into the upstream
//    URL (`${gatewayBase}/models/${model}:${endpoint}`) with no allowlist, so
//    the caller chose the path the Worker fetched, with their key attached.

import { describe, expect, it } from "vitest";
import { GEMINI_ENDPOINTS, geminiEndpointAllowed } from "../ai-policy";
// Source as text, the same way media-token-scope.test.ts reads it: these are
// properties of the call site, not of a runtime import.
import indexSource from "../index.ts?raw";
import dispatchSource from "../webhook-dispatch.ts?raw";
import decisionsSource from "../ai-decisions.ts?raw";
import aiWorkerSource from "../../../ai-worker/src/index.ts?raw";
import qbankAnalysisSource from "../qbank-analysis.ts?raw";
import cloudflareLiveSource from "../cloudflare-live.ts?raw";
import cloudflareUsageSource from "../cloudflare-usage.ts?raw";
import aeAnalyticsSource from "../ae-analytics.ts?raw";
import questionQualityAeSource from "../question-quality-ae.ts?raw";

describe("webhook dispatch does not follow redirects", () => {
  it("passes redirect: \"manual\" to the hook fetch", () => {
    const call = dispatchSource.match(/await fetchFn\(String\(hook\.url\), \{[^}]*\}\)/s)?.[0] ?? "";
    expect(call).toContain('redirect: "manual"');
  });

  it("still retries and gives up the same way a non-ok answer does", () => {
    // A manual redirect surfaces as a 3xx Response, so the existing `!res.ok`
    // retry path is what handles it — no separate branch to drift.
    expect(dispatchSource).toContain("attempt < WEBHOOK_ATTEMPTS");
  });
});

describe("the Gemini proxy endpoint is an allowlist", () => {
  it("accepts exactly the endpoints the app calls", () => {
    for (const endpoint of ["generateContent", "streamGenerateContent", "countTokens", "models", "decisions"]) {
      expect(geminiEndpointAllowed(endpoint)).toBe(true);
    }
    // The count is pinned on purpose: this list is the whole set a caller may
    // reach upstream with a user's key attached, so growing it has to be a
    // deliberate edit that changes this line. `decisions` was added for the
    // Decisions API, which is `POST {base}/decisions` with the model in the
    // body - a different upstream shape, not a different model name.
    expect([...GEMINI_ENDPOINTS]).toEqual([
      "generateContent",
      "streamGenerateContent",
      "countTokens",
      "models",
      "decisions",
    ]);
  });

  it("refuses anything that could aim the fetch at another path", () => {
    for (const bad of [
      "",
      "generateContent/../../../admin",
      "generateContent?key=x",
      "../models/other:generateContent",
      "https://evil.example/x",
      "constructor",
      "__proto__",
      "toString",
      null,
      undefined,
      42,
      { endpoint: "generateContent" },
    ]) {
      expect(geminiEndpointAllowed(bad as never)).toBe(false);
    }
  });

  it("routes decisions to the gateway grading handler, not the models list", () => {
    // The allowlist alone does not reach the upstream: the route decides
    // which endpoints are forwarded and everything else falls into the
    // GET /models branch. `decisions` sat on the allowlist while that guard
    // still excluded it, so a decisions call came back as a model list. It
    // now leaves the proxy entirely, into the admin-configured decisions
    // feature (funding, caps, ledger), before the models branch can see it.
    expect(indexSource).toContain('body.endpoint === "decisions"');
    expect(indexSource).toContain("handleDecisionsGrading({");
    expect(decisionsSource).toContain('callAiWorker(env, "/decisions"');
  });

  it("pins the decisions model server-side, since the body names it", () => {
    // The model regex guards `body.model`, but a decisions call names its
    // model inside `body.body`, where the regex never looks. The AI worker
    // overwrites it with the admin-configured catalog model's own name, so
    // the reachable model is the one the admin chose for grading.
    expect(aiWorkerSource).toContain("model: entry.model");
    expect(decisionsSource).toContain('featureConfig(settings, "decisions")');
  });

  it("is the check the route actually uses", () => {
    // A route that reads body.endpoint without the guard is the regression
    // this pins; an unknown value refuses rather than falling back to a
    // generation call the caller never asked for.
    expect(indexSource).toContain("if (!geminiEndpointAllowed(body.endpoint))");
  });
});

describe("credential-bearing upstream fetches do not follow redirects", () => {
  // The webhook and email paths already refuse to follow a redirect with a
  // credential attached; the AI and Cloudflare-token paths did not. A 307/308
  // from a configured gateway (or a compromised upstream) re-sends the body
  // and the custom key header to wherever Location points - the vetting of
  // the first host says nothing about the second. A 3xx now surfaces as the
  // non-ok answer every caller already handles.
  it.each([
    ["gemini proxy + google token exchange", indexSource, 2],
    ["webhook dispatch", dispatchSource, 2], // the fetch and its comment
    ["decisions grading", decisionsSource, 1],
    ["qbank analysis", qbankAnalysisSource, 1],
    ["ai-worker decisions + chat + model discovery", aiWorkerSource, 3],
    ["cloudflare live probes", cloudflareLiveSource, 1],
    ["cloudflare usage", cloudflareUsageSource, 2],
    ["analytics engine", aeAnalyticsSource, 1],
    ["question quality analytics", questionQualityAeSource, 1],
  ])("%s pins redirect: manual on its key-bearing fetch", (_name, source, count) => {
    expect(source.match(/redirect: "manual"/g)).toHaveLength(count);
  });
});
