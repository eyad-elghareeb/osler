import { describe, it, expect } from "vitest";
import {
  cfSectionForStatus,
  sumD1Rows,
  summarizeWorkerErrors,
  summarizeTurnstile,
  pickPagesDeployment,
  pickWorkerDeployment,
  turnstilePlan,
  cfPagesProject,
  cfWorkerScript,
} from "../cloudflare-live";

/**
 * The four live sections beside the quota cards: D1 row metering, Worker
 * errors, Turnstile outcomes and deployments.
 *
 * The contract these pin is the same one the quota panel already promises -
 * a number is either measured or it is not shown - plus the one thing that
 * makes the difference visible to an admin: every failure names itself.
 * 401, 403, a missing token and a dataset the account's schema does not carry
 * are four different sentences, and each must survive to the payload as its
 * own state rather than collapsing into one grey "estimated".
 */

describe("failure states", () => {
  it("separates an expired token from a missing scope from a dead network", () => {
    expect(cfSectionForStatus(401)).toBe("unauthorized");
    expect(cfSectionForStatus(403)).toBe("forbidden");
    expect(cfSectionForStatus(500)).toBe("http_error");
    // A request that never completed has no status at all; that is a timeout,
    // not a server error, and the fix is different (reload vs add a scope).
    expect(cfSectionForStatus(null)).toBe("timeout");
  });
});

describe("D1 row metering", () => {
  it("sums every database-day row, because the quota is account-wide", () => {
    const groups = [
      { sum: { rowsRead: 1_200, rowsWritten: 40, readQueries: 90, writeQueries: 12 } },
      { sum: { rowsRead: 300, rowsWritten: 5, readQueries: 7, writeQueries: 2 } },
    ];
    expect(sumD1Rows(groups)).toEqual({ rowsRead: 1_500, rowsWritten: 45, readQueries: 97, writeQueries: 14 });
  });

  it("treats an empty result as a measured zero", () => {
    // Just after UTC midnight the dataset legitimately has no rows yet. That
    // is a real 0, not a missing reading - the same distinction the request
    // counter already makes.
    expect(sumD1Rows([])).toEqual({ rowsRead: 0, rowsWritten: 0, readQueries: 0, writeQueries: 0 });
  });

  it("refuses to invent numbers when the payload is not the promised shape", () => {
    // A dataset whose shape changed returns rows without `sum`. Reporting 0
    // here would render a green quota card for an account that may be at its
    // limit, which is the one outcome this counter must never produce.
    expect(sumD1Rows([{ dimensions: { date: "2026-12-21" } }])).toBeNull();
    expect(sumD1Rows(null)).toBeNull();
  });
});

describe("Worker errors", () => {
  it("counts errors from the same rows as requests, so the rate is honest", () => {
    const groups = [
      { sum: { requests: 900, errors: 0 }, dimensions: { status: "200" } },
      { sum: { requests: 80, errors: 80 }, dimensions: { status: "500" } },
      { sum: { requests: 20, errors: 12 }, dimensions: { status: "503" } },
    ];
    const out = summarizeWorkerErrors(groups);
    expect(out?.requests).toBe(1_000);
    expect(out?.errors).toBe(92);
    // Worst first: an admin scanning the row wants the status that is failing.
    expect(out?.byStatus[0]).toEqual({ status: "500", requests: 80, errors: 80 });
    expect(out?.byStatus[1]).toEqual({ status: "503", requests: 20, errors: 12 });
  });

  it("caps the status list instead of rendering a table of every code", () => {
    const groups = Array.from({ length: 12 }, (_, i) => ({
      sum: { requests: 10, errors: i },
      dimensions: { status: String(400 + i) },
    }));
    expect(summarizeWorkerErrors(groups)?.byStatus).toHaveLength(6);
  });

  it("reports a measured zero when nothing has run", () => {
    expect(summarizeWorkerErrors([])).toEqual({ requests: 0, errors: 0, byStatus: [] });
  });
});

describe("Turnstile", () => {
  it("classifies solves and issues from the label the beta dataset returns", () => {
    const groups = [
      { count: 980, dimensions: { eventType: "challenge_solved", action: "osler-guest" } },
      { count: 20, dimensions: { eventType: "challenge_issued", action: "osler-guest" } },
    ];
    const out = summarizeTurnstile(groups);
    expect(out?.classified).toBe(true);
    expect(out?.solved).toBe(980);
    expect(out?.issued).toBe(20);
    expect(out?.byAction[0]).toMatchObject({ action: "osler-guest", solved: 980 });
  });

  it("says it could not classify rather than guessing a rate", () => {
    // The dataset is beta. If its dimensions are renamed, every row lands in
    // the unknown bucket; a fabricated 100% solve rate is indistinguishable
    // from a healthy widget, so the caller must be told `classified: false`.
    const out = summarizeTurnstile([{ count: 5, dimensions: { somethingNew: "x" } }]);
    expect(out?.classified).toBe(false);
  });

  it("builds its query from the schema it found, not from a doc", () => {
    const group = ["count", "dimensions", "sum"];
    const dims = ["action", "eventType", "siteKey"];
    const plan = turnstilePlan(group, dims);
    expect(plan.usable).toBe(true);
    expect(plan.dimensions).toEqual(["eventType", "action", "siteKey"]);
    // No `count` to add up, or no dimension to label it by: not usable, and
    // the panel says so instead of querying a field that does not exist.
    expect(turnstilePlan(["sum", "dimensions"], dims).usable).toBe(false);
    expect(turnstilePlan(group, []).usable).toBe(false);
    expect(turnstilePlan(null, null).usable).toBe(false);
  });
});

describe("deployments", () => {
  it("prefers the production Pages deployment over a newer preview", () => {
    const result = [
      { id: "preview-2", environment: "preview", created_on: "2026-12-21T09:00:00Z", latest_stage: { name: "deploy", status: "success" } },
      {
        id: "prod-1",
        environment: "production",
        created_on: "2026-12-20T18:00:00Z",
        latest_stage: { name: "deploy", status: "success" },
        deployment_trigger: { metadata: { commit_hash: "abc1234def", commit_message: "feat: x", branch: "dev" } },
        url: "https://osler-mu61.pages.dev",
      },
    ];
    const picked = pickPagesDeployment(result);
    expect(picked?.id).toBe("prod-1");
    expect(picked?.commitHash).toBe("abc1234def");
    expect(picked?.stage).toBe("deploy: success");
  });

  it("returns null for a project that has never deployed", () => {
    expect(pickPagesDeployment([])).toBeNull();
    expect(pickWorkerDeployment(undefined)).toBeNull();
  });

  it("reads the live share of the newest Worker deployment", () => {
    const result = [{ id: "d1", created_on: "2026-12-21T08:00:00Z", versions: [{ version_id: "v1", percentage: 100 }] }];
    expect(pickWorkerDeployment(result)).toMatchObject({ id: "d1", stage: "100%" });
  });
});

describe("which project and script to ask about", () => {
  it("takes the explicit Pages project when one is set", () => {
    expect(cfPagesProject({ CF_PAGES_PROJECT: "osler-mu61", ALLOWED_ORIGIN: "https://other.example" } as any)).toBe("osler-mu61");
  });

  it("reads the project name off a pages.dev origin", () => {
    // On Cloudflare the subdomain of a pages.dev host IS the project name, so
    // the ordinary single-instance deploy needs no new setting.
    expect(cfPagesProject({ ALLOWED_ORIGIN: "https://osler-mu61.pages.dev" } as any)).toBe("osler-mu61");
  });

  it("does not invent a project from a custom domain", () => {
    // A custom domain says nothing about which project serves it; guessing
    // would ask Cloudflare about a project that may not exist and report the
    // 404 as if the deployment were broken.
    expect(cfPagesProject({ ALLOWED_ORIGIN: "https://osler.example.com" } as any)).toBeNull();
  });

  it("defaults the Worker script to the name wrangler.toml ships", () => {
    expect(cfWorkerScript({} as any)).toBe("osler-cloud");
    expect(cfWorkerScript({ CF_WORKER_SCRIPT: "osler-api" } as any)).toBe("osler-api");
  });
});
