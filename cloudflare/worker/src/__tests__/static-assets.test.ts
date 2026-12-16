import { describe, expect, it } from "vitest";
import { handleRscAssetRequest, rscDotToSlashPath, serveNotFoundPage } from "../static-assets";

// Worker-only hosting means this Worker serves the static export, so two
// things that used to be Cloudflare's job are now code: rewriting the RSC
// dot-path the client prefetches onto the slash-path the export wrote, and
// answering a missing page with the export's own 404. Both are tested here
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

  it("does nothing without an assets binding (Pages-hosted instances)", async () => {
    const response = await serveNotFoundPage(new Request("https://osler.example/nope/", { headers: { accept: "text/html" } }), {});
    expect(response).toBeNull();
  });
});
