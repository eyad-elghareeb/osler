#!/usr/bin/env node
// A minimal static server for the exported site (`out/`), for the Lighthouse
// job and for hand runs. It serves the artifact the way Cloudflare Pages does:
// a directory URL resolves to its index.html, `_next/static` is immutable, and
// text responses are gzipped (Pages compresses at the edge; serving raw here
// would inflate every byte number Lighthouse reports).
//
// Not a production server and not imported by the app.
//
//   node scripts/perf/serve-out.mjs --root out --port 3000

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";

const args = process.argv.slice(2);
function flag(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const ROOT = path.resolve(flag("root", "out"));
const PORT = Number(flag("port", "3000"));
const HOST = flag("host", "127.0.0.1");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".pdf": "application/pdf",
  ".wasm": "application/wasm",
  ".map": "application/json; charset=utf-8",
};

const COMPRESSIBLE = /^(text\/|application\/(javascript|json|xml)|image\/svg\+xml)/;

function resolveFile(urlPath) {
  let clean;
  try {
    clean = decodeURIComponent(urlPath.split("?")[0].split("#")[0]);
  } catch {
    return null;
  }
  const full = path.join(ROOT, clean);
  // Refuse anything that escapes the export directory.
  if (full !== ROOT && !full.startsWith(ROOT + path.sep)) return null;
  const candidates = [full, path.join(full, "index.html"), `${full}.html`];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

function headersFor(file, urlPath) {
  const type = MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream";
  const immutable = urlPath.startsWith("/_next/static/");
  return {
    "Content-Type": type,
    "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
    "X-Content-Type-Options": "nosniff",
  };
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  const file = resolveFile(urlPath);
  const notFound = path.join(ROOT, "404.html");

  if (!file) {
    const hasPage = fs.existsSync(notFound);
    res.writeHead(404, { "Content-Type": hasPage ? MIME[".html"] : "text/plain; charset=utf-8" });
    res.end(hasPage ? fs.readFileSync(notFound) : "Not found");
    return;
  }

  const headers = headersFor(file, urlPath);
  let body = fs.readFileSync(file);
  const accepts = String(req.headers["accept-encoding"] || "");
  if (COMPRESSIBLE.test(headers["Content-Type"]) && /\bgzip\b/.test(accepts) && body.length > 1024) {
    body = zlib.gzipSync(body, { level: 9 });
    headers["Content-Encoding"] = "gzip";
    headers["Vary"] = "Accept-Encoding";
  }
  headers["Content-Length"] = String(body.length);
  res.writeHead(200, headers);
  res.end(req.method === "HEAD" ? undefined : body);
});

if (!fs.existsSync(path.join(ROOT, "index.html"))) {
  console.error(`serve-out: ${path.join(ROOT, "index.html")} is missing — run \`npm run build\` first.`);
  process.exit(1);
}

server.listen(PORT, HOST, () => {
  console.log(`serve-out: ${ROOT} on http://${HOST}:${PORT}/`);
});
