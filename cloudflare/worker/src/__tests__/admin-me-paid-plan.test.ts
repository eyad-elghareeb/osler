import { afterEach, describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";
import { __setWorkerPlanForTests, invalidateWorkerPlan } from "../worker-plan";

/**
 * `GET /v1/admin/me` projects exactly one `worker.*` fact to signed-in
 * staff: `instance.paidPlan`, so the panel can auto-load deferred admin
 * sections on a paid instance. The namespace gate (isAdminOrContent in
 * index.ts) is what keeps students and anonymous callers from ever
 * reaching this handler; here we pin the shape both staff roles receive
 * and that nothing else from `worker` rides along.
 */
function session(role: string) {
  return {
    sessionId: "s1",
    user: {
      id: "u1",
      username: "eyad",
      display_name: "Eyad",
      email: null,
      role,
      cohort_id: null,
      created_at: 0,
      updated_at: 0,
    },
  } as never;
}

async function me(role: string) {
  const request = new Request("https://example.test/v1/admin/me");
  const url = new URL(request.url);
  const log = { requestId: "test", info() {}, warn() {}, error() {} } as never;
  const res = await handleAdmin(request, {} as never, session(role), url, "", log, {} as never);
  expect(res).not.toBeNull();
  return { status: res!.status, body: (await res!.json()) as Record<string, any> };
}

afterEach(() => invalidateWorkerPlan());

describe("GET /v1/admin/me instance.paidPlan", () => {
  it("reports paidPlan true on a paid instance, for admin and content_admin", async () => {
    __setWorkerPlanForTests(true, 0);
    for (const role of ["admin", "content_admin"]) {
      const { status, body } = await me(role);
      expect(status).toBe(200);
      expect(body.instance).toEqual({ paidPlan: true });
      expect(body.worker).toBeUndefined();
    }
  });

  it("reports paidPlan false on a free instance", async () => {
    __setWorkerPlanForTests(false, 0);
    const { body } = await me("admin");
    expect(body.instance).toEqual({ paidPlan: false });
  });

  it("defaults to free before any config read", async () => {
    invalidateWorkerPlan();
    const { body } = await me("admin");
    expect(body.instance).toEqual({ paidPlan: false });
  });
});
