/**
 * Osler Lite — local content API.
 *
 * Two modes:
 *
 *   1. **Local content** (default) — serves the repository's own
 *      `public/osler-content/qbank` tree through the exact routes the
 *      Cloudflare Worker exposes. Zero network traffic; ideal for UI work.
 *
 *   2. **Proxy to a live worker** (`--proxy <base-url>`) — forwards the
 *      same routes to a deployed worker, server-side. This exists because
 *      the worker pins CORS to a single `ALLOWED_ORIGIN` and answers any
 *      other browser origin with `403 Origin is not allowed`. A server-side
 *      forward carries no `Origin` header, so it is accepted — and the
 *      browser talks to `127.0.0.1` as usual.
 *
 *   node lite/scripts/mock-api.mjs [--port 8898]
 *   node lite/scripts/mock-api.mjs --proxy https://osler-cloud.example.workers.dev
 *
 * Then open the app with `?api=http://127.0.0.1:8898`.
 */

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");

const args = process.argv.slice(2);
const getArg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const PORT = Number(getArg("port", 8898));
const PROXY = getArg("proxy", null);
const CONTENT_ROOT = path.resolve(getArg("root", path.join(repoRoot, "public", "osler-content")));
const CATEGORY = "qbank";
const VERSION = String(Date.now());

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-allow-headers": "*",
  "access-control-max-age": "86400",
};

function send(res, status, body, type = "application/json") {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", ...CORS });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function readFile(filePath) {
  const full = path.join(CONTENT_ROOT, filePath);
  // Never let a crafted path escape the content root. A sibling directory
  // sharing the prefix (`osler-content-evil`) must not be readable either.
  const rel = path.relative(CONTENT_ROOT, full);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  try {
    return await fs.readFile(full);
  } catch {
    return null;
  }
}

/** Forward a request to the live worker (server-side: no Origin header). */
async function proxy(req, res, pathname, search) {
  const target = `${PROXY}${pathname}${search}`;
  try {
    const upstream = await fetch(target, {
      method: "GET",
      headers: { accept: "application/json, text/plain, */*" },
    });
    const type = upstream.headers.get("content-type") ?? "application/octet-stream";
    const body = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, { "content-type": type, "cache-control": "no-store", ...CORS });
    res.end(body);
  } catch (error) {
    send(res, 502, { error: `proxy failed: ${error.message}` });
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host}`);
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    send(res, 400, { error: "Invalid URL encoding" });
    return;
  }

  if (pathname === "/v1/health") {
    send(res, 200, { ok: true, mode: PROXY ? "proxy" : "local", target: PROXY ?? CONTENT_ROOT });
    return;
  }

  if (PROXY) {
    await proxy(req, res, pathname, url.search);
    return;
  }

  if (pathname === "/v1/content-version") {
    send(res, 200, { version: VERSION });
    return;
  }

  if (pathname === `/v1/content-manifests/${CATEGORY}/manifest.json`) {
    const body = await readFile(path.join(CATEGORY, "manifest.json"));
    if (!body) {
      send(res, 404, { error: "Not found" });
      return;
    }
    send(res, 200, body);
    return;
  }

  if (pathname.startsWith(`/v1/content/${CATEGORY}/`)) {
    const rel = pathname.slice(`/v1/content/${CATEGORY}/`.length);
    const body = await readFile(path.join(CATEGORY, rel));
    if (!body) {
      send(res, 404, { error: "Not found" });
      return;
    }
    const ext = path.extname(rel).toLowerCase();
    const type =
      ext === ".json"
        ? "application/json"
        : ext === ".svg"
          ? "image/svg+xml"
          : ext === ".png"
            ? "image/png"
            : "application/octet-stream";
    send(res, 200, body, type);
    return;
  }

  send(res, 404, { error: "Not found" });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(
    PROXY
      ? `[mock-api] http://127.0.0.1:${PORT}  → proxying ${PROXY}`
      : `[mock-api] http://127.0.0.1:${PORT}  (content root: ${CONTENT_ROOT})`,
  );
});
