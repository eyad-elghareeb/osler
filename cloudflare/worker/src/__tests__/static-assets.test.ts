import { describe, expect, it } from "vitest";
import { cohortShellPath, handleCohortShellRequest, handleRscAssetRequest, rscDotToSlashPath, serveNotFoundPage } from "../static-assets";

// Worker-only hosting means this Worker serves the static export, so three
// things that used to be Cloudflare's job are now code: rewriting the RSC
// dot-path the client prefetches onto the slash-path the export wrote,
// serving the prerendered cohort shell under any batch/semester scope, and
// answering a missing page with the export's own 404. All are tested here
// against a stub asset store, because the real one needs a Next build.

/** Minimal stand-in for the ASSETS binding: serves exactly the given paths. */
function stubAssets(files: Record<string, string>) {
  const calls: string[] = [];
  return {
    calls,
    binding: {
      fetch: async (input: Request | string) => {
        const url = new URL(typeof input === "string" ? input : input.url);
        calls.push(url.pathname + url.search);
        const body = files[url.pathname];
        if (body === undefined) return new Response("missing", { status: 404 });
        return new Response(body, { status: 200, headers: { "content-type": "text/plain", "cache-control": "public, max-age=3600" } });
      },
    } as unknown as Fetcher,
  };
}

describe("rscDotToSlashPath", () => {
  it("rewrites the plain dot-form payload the client prefetches", () => {
    expect(rscDotToSlashPath("/settings/__next.!KGFwcCk.settings.txt")).toBe("/settings/__next.!KGFwcCk/settings.txt");
  });

  it("rewrites the __PAGE__ variant", () => {
    expect(rscDotToSlashPath("/settings/__next.!KGFwcCk.settings.__PAGE__.txt")).toBe("/settings/__next.!KGFwcCk/settings/__PAGE__.txt");
  });

  it("rewrites nested routes, not only one segment deep", () => {
    expect(rscDotToSlashPath("/courses/anatomy/__next.!abc.lecture.txt")).toBe("/courses/anatomy/__next.!abc/lecture.txt");
  });

  it("leaves the slash-form path the export actually wrote alone", () => {
    expect(rscDotToSlashPath("/settings/__next.!KGFwcCk/settings.txt")).toBeNull();
  });

  it("ignores anything that is not an RSC payload", () => {
    for (const pathname of ["/settings/", "/", "/v1/health", "/_next/static/chunk.js", "/settings/__next.!abc.settings.js", "/__next.txt"]) {
      expect(rscDotToSlashPath(pathname)).toBeNull();
    }
  });
});

describe("handleRscAssetRequest", () => {
  it("serves the slash-form file under a revalidating cache policy", async () => {
    const assets = stubAssets({ "/settings/__next.!KGFwcCk/settings.txt": "0:page" });
    const response = await handleRscAssetRequest(new Request("https://osler.example/settings/__next.!KGFwcCk.settings.txt?_rsc=abc"), { ASSETS: assets.binding });
    expect(response).not.toBeNull();
    expect(await response!.text()).toBe("0:page");
    expect(response!.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(response!.headers.get("x-osler-rsc-rewrite")).toBe("1");
    // The query string is carried across: Next keys the payload on it.
    expect(assets.calls).toEqual(["/settings/__next.!KGFwcCk/settings.txt?_rsc=abc"]);
  });

  it("stays out of the way when the slash-form file is missing too", async () => {
    const assets = stubAssets({});
    const response = await handleRscAssetRequest(new Request("https://osler.example/settings/__next.!KGFwcCk.settings.txt"), { ASSETS: assets.binding });
    // Falling through beats inventing an empty payload: the caller's own 404
    // is honest, and the client's retry path stays the same as on Pages.
    expect(response).toBeNull();
  });

  it("does nothing without an assets binding (Pages-hosted instances)", async () => {
    const response = await handleRscAssetRequest(new Request("https://osler.example/settings/__next.!KGFwcCk.settings.txt"), {});
    expect(response).toBeNull();
  });

  it("only answers GET and HEAD", async () => {
    const assets = stubAssets({ "/settings/__next.!KGFwcCk/settings.txt": "0:page" });
    const response = await handleRscAssetRequest(new Request("https://osler.example/settings/__next.!KGFwcCk.settings.txt", { method: "POST" }), { ASSETS: assets.binding });
    expect(response).toBeNull();
    expect(assets.calls).toEqual([]);
  });
});

describe("serveNotFoundPage", () => {
  it("answers a page navigation with the export's 404 page", async () => {
    // The asset layer redirects /404.html to /404, so /404 is the path that
    // actually returns the page; it must be tried first.
    const assets = stubAssets({ "/404": "<h1>Not found</h1>" });
    const response = await serveNotFoundPage(new Request("https://osler.example/no-such-page/", { headers: { accept: "text/html,application/xhtml+xml" } }), { ASSETS: assets.binding });
    expect(response).not.toBeNull();
    expect(response!.status).toBe(404);
    expect(await response!.text()).toBe("<h1>Not found</h1>");
    expect(response!.headers.get("cache-control")).toBe("no-store");
    expect(assets.calls).toEqual(["/404"]);
  });

  it("tries /404.html as well, for an asset layer that serves it directly", async () => {
    const assets = stubAssets({ "/404.html": "<h1>Not found</h1>" });
    const response = await serveNotFoundPage(new Request("https://osler.example/nope/", { headers: { accept: "text/html" } }), { ASSETS: assets.binding });
    expect(response!.status).toBe(404);
    expect(await response!.text()).toBe("<h1>Not found</h1>");
    expect(assets.calls).toEqual(["/404", "/404.html"]);
  });

  it("keeps API misses out of the page path", async () => {
    const assets = stubAssets({ "/404": "<h1>Not found</h1>" });
    for (const path of ["/v1/nope", "/v1", "/v1/health/nope"]) {
      const response = await serveNotFoundPage(new Request(`https://osler.example${path}`, { headers: { accept: "text/html" } }), { ASSETS: assets.binding });
      expect(response).toBeNull();
    }
    expect(assets.calls).toEqual([]);
  });

  it("answers a page-like miss asked with no preference, not a 401", async () => {
    // curl / link previews send Accept: */* (or none). The path does not
    // exist either way; the auth gate must not turn it into a sign-in error.
    for (const headers of [{ accept: "*/*" }, {}]) {
      const response = await serveNotFoundPage(new Request("https://osler.example/no-such-page", { headers }), {});
      expect(response).not.toBeNull();
      expect(response!.status).toBe(404);
      expect(response!.headers.get("content-type")).toBe("text/html; charset=utf-8");
    }
    // A file-like miss with no preference stays a JSON 404.
    expect(await serveNotFoundPage(new Request("https://osler.example/missing.json", { headers: { accept: "*/*" } }), {})).toBeNull();
    // Cohort-scoped API misses stay API misses.
    expect(await serveNotFoundPage(new Request("https://osler.example/c/2027/v1/nope", { headers: { accept: "*/*" } }), {})).toBeNull();
    expect(await serveNotFoundPage(new Request("https://osler.example/c/2027/s/9/v1/nope", { headers: { accept: "text/html" } }), {})).toBeNull();
  });

  it("leaves a non-navigation miss to the JSON 404", async () => {
    const assets = stubAssets({ "/404": "<h1>Not found</h1>" });
    const response = await serveNotFoundPage(new Request("https://osler.example/missing.json", { headers: { accept: "application/json" } }), { ASSETS: assets.binding });
    expect(response).toBeNull();
  });

  it("still answers HTML when the export has no readable 404 page", async () => {
    // A deploy whose build output is missing should not turn a mistyped URL
    // into a JSON body a browser renders as text.
    const assets = stubAssets({});
    const response = await serveNotFoundPage(new Request("https://osler.example/nope/", { headers: { accept: "text/html" } }), { ASSETS: assets.binding });
    expect(response).not.toBeNull();
    expect(response!.status).toBe(404);
    expect(response!.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await response!.text()).toContain("Page not found");
  });

  it("still answers a real 404 page without an assets binding", async () => {
    // Pages-hosted (or a Worker deployed without its build): the navigation
    // matched no page either way, and answering null dropped it into the
    // auth gate's JSON 401 — a mistyped URL read as a sign-in problem.
    const response = await serveNotFoundPage(new Request("https://osler.example/nope/", { headers: { accept: "text/html" } }), {});
    expect(response).not.toBeNull();
    expect(response!.status).toBe(404);
    expect(response!.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await response!.text()).toContain("Page not found");
  });

  it("keeps API and non-navigation misses out even without an assets binding", async () => {
    for (const request of [
      new Request("https://osler.example/v1/nope", { headers: { accept: "text/html" } }),
      new Request("https://osler.example/missing.json", { headers: { accept: "application/json" } }),
      new Request("https://osler.example/nope/", { method: "POST", headers: { accept: "text/html" } }),
    ]) {
      expect(await serveNotFoundPage(request, {})).toBeNull();
    }
  });

  it("carries the full security header set on the inline 404", async () => {
    // Worker-generated, so public/_headers never applies: without these
    // the one HTML document the Worker itself writes was also the one
    // document with no frame/CSP/HSTS protection.
    const response = await serveNotFoundPage(new Request("https://osler.example/nope/", { headers: { accept: "text/html" } }), {});
    expect(response!.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response!.headers.get("x-frame-options")).toBe("DENY");
    expect(response!.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(response!.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(response!.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(response!.headers.get("strict-transport-security")).toContain("max-age=31536000");
    expect(response!.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response!.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it("answers HEAD with headers only", async () => {
    const response = await serveNotFoundPage(new Request("https://osler.example/nope/", { method: "HEAD", headers: { accept: "text/html" } }), {});
    expect(response!.status).toBe(404);
    expect(await response!.text()).toBe("");
  });
});

describe("cohortShellPath", () => {
  it("maps any batch home onto the prerendered shared shell", () => {
    // Switching cohorts hard-navigates to /c/<batch>/; only c/shared is
    // prerendered, so without this mapping the navigation is a 404.
    expect(cohortShellPath("/c/default/")).toBe("/c/shared/");
    expect(cohortShellPath("/c/2027")).toBe("/c/shared/");
    expect(cohortShellPath("/c/mrcp/")).toBe("/c/shared/");
  });

  it("maps any semester home onto the prerendered shared semester shell", () => {
    expect(cohortShellPath("/c/default/s/sem-9/")).toBe("/c/shared/s/shared/");
    expect(cohortShellPath("/c/2027/s/7")).toBe("/c/shared/s/shared/");
  });

  it("maps the shell's own RSC payloads, keeping the payload name", () => {
    expect(cohortShellPath("/c/default/index.txt")).toBe("/c/shared/index.txt");
    expect(cohortShellPath("/c/default/__next._tree.txt")).toBe("/c/shared/__next._tree.txt");
    expect(cohortShellPath("/c/default/s/sem-9/__next._full.txt")).toBe("/c/shared/s/shared/__next._full.txt");
    // Payload files are flat beside the shell's index.html, so the name
    // carries across unchanged; only the scope segments swap.
    expect(cohortShellPath("/c/default/__next.!KGFwcCk.c.$d$batch.__PAGE__.txt")).toBe(
      "/c/shared/__next.!KGFwcCk.c.$d$batch.__PAGE__.txt",
    );
  });

  it("leaves the API and everything else under a scope alone", () => {
    for (const pathname of [
      "/c/default/v1/health",
      "/c/default/s/sem-9/v1/content/qbank/x.json",
      "/c/default/qbank/",
      "/c/",
      "/c",
      "/qbank/",
      "/",
    ]) {
      expect(cohortShellPath(pathname)).toBeNull();
    }
  });

  it("leaves the prerendered shared shell to the asset layer", () => {
    expect(cohortShellPath("/c/shared/")).toBeNull();
    expect(cohortShellPath("/c/shared/s/shared/")).toBeNull();
  });
});

describe("handleCohortShellRequest", () => {
  it("serves the shared shell at the scoped address, revalidating", async () => {
    const assets = stubAssets({ "/c/shared/": "<h1>dashboard</h1>" });
    const response = await handleCohortShellRequest(
      new Request("https://osler.example/c/default/", { headers: { accept: "text/html" } }),
      { ASSETS: assets.binding },
    );
    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    expect(await response!.text()).toBe("<h1>dashboard</h1>");
    expect(response!.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(response!.headers.get("x-osler-cohort-shell")).toBe("1");
    expect(assets.calls).toEqual(["/c/shared/"]);
  });

  it("serves the semester shell for a semester scope", async () => {
    const assets = stubAssets({ "/c/shared/s/shared/": "<h1>semester</h1>" });
    const response = await handleCohortShellRequest(
      new Request("https://osler.example/c/default/s/sem-10/"),
      { ASSETS: assets.binding },
    );
    expect(response!.status).toBe(200);
    expect(assets.calls).toEqual(["/c/shared/s/shared/"]);
  });

  it("stays out of the way when the shell is missing too", async () => {
    const assets = stubAssets({});
    const response = await handleCohortShellRequest(new Request("https://osler.example/c/default/"), { ASSETS: assets.binding });
    expect(response).toBeNull();
  });

  it("does nothing without an assets binding (Pages-hosted instances)", async () => {
    const response = await handleCohortShellRequest(new Request("https://osler.example/c/default/"), {});
    expect(response).toBeNull();
  });

  it("only answers GET and HEAD", async () => {
    const assets = stubAssets({ "/c/shared/": "<h1>dashboard</h1>" });
    const response = await handleCohortShellRequest(
      new Request("https://osler.example/c/default/", { method: "POST" }),
      { ASSETS: assets.binding },
    );
    expect(response).toBeNull();
    expect(assets.calls).toEqual([]);
  });
});
