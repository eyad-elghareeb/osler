#!/usr/bin/env node
/**
 * The CSP the site ships: `npm run test:csp-connect`.
 *
 * This exists because of a bug that no unit test could see and that only the
 * deployed site showed: the PDF reader fetches the document itself, a PDF the
 * student imported lives in the browser as a blob URL, and the shipped CSP's
 * connect-src did not list `blob:` — so every locally held document was
 * refused before a byte was read and the reader said "This PDF did not open".
 *
 * The test reads the real `public/_headers` rather than restating it, so the
 * rule it checks is the rule the site serves. It then answers the only
 * question that matters: would the browser allow the reader's fetch?
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

const failures = [];
const check = (pass, label, detail = "") => {
  if (!pass) failures.push(`${label}${detail ? `: ${detail}` : ""}`);
  console.log(`${pass ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
};

/** The headers of the `/*` block, which Cloudflare Pages applies to every
 *  response. Read from the file, never copied: a test that restates the
 *  headers cannot catch the headers changing. */
/**
 * The headers a browser gets for a page, from every `/*` block in the file.
 *
 * There is more than one now: the generated CSP block lives at the end of
 * public/_headers (scripts/build-csp-headers.mjs writes it there), and Pages
 * applies every matching block. Reading only the first one is how this test
 * missed the policy entirely once it moved.
 */
export function globalHeaders(text) {
  const headers = {};
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== "/*") continue;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (!line.trim()) continue;
      if (!/^\s/.test(line)) break; // the next block's selector
      if (line.trim().startsWith("#")) continue;
      const match = /^\s+([A-Za-z-]+):\s*(.+)$/.exec(line);
      if (match) headers[match[1].toLowerCase()] = match[2].trim();
    }
  }
  return headers;
}

/** The source list of one CSP directive, lowercased. */
export function directiveSources(csp, directive) {
  const found = csp
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.split(/\s+/)[0].toLowerCase() === directive.toLowerCase());
  return found ? found.split(/\s+/).slice(1) : [];
}

/**
 * Whether a CSP source list admits a URL, for the subset of the grammar this
 * site uses: 'self', a scheme with a colon (`blob:`), a host with an optional
 * wildcard, and the scheme of a host source.
 *
 * Deliberately small. It is not a CSP implementation; it answers "would this
 * one fetch be allowed", which is the question the reader asks of it.
 */
export function allows(sources, target, selfOrigin) {
  const url = new URL(target);
  for (const source of sources) {
    const s = source.toLowerCase();
    if (s === "'self'") {
      // 'self' is the page's own origin, and a blob URL is NOT it: a blob
      // carries its creator's origin inside the URL, but the browser still
      // refuses to fetch one under 'self'. That distinction is the bug this
      // file exists for, so it is spelled out rather than left to URL.origin.
      const scheme = url.protocol.toLowerCase();
      if ((scheme === "http:" || scheme === "https:") && url.origin === selfOrigin) return true;
      continue;
    }
    if (s === "*") return true;
    if (s.endsWith(":")) {
      // A scheme source: `blob:`, `https:`, `wss:`. It admits any URL of that
      // scheme, and a scheme source only matches its own scheme.
      if (url.protocol.toLowerCase() === s) return true;
      continue;
    }
    // A host source. `https://*.workers.dev` also stands for its own scheme.
    const host = s.replace(/^[a-z]+:\/\//, "");
    const scheme = s.includes("://") ? s.split("://")[0] + ":" : null;
    if (scheme && url.protocol.toLowerCase() !== scheme) continue;
    const pattern = host.startsWith("*.") ? host.slice(2) : host;
    const bare = url.hostname.toLowerCase();
    if (host.startsWith("*.") ? bare === pattern || bare.endsWith(`.${pattern}`) : bare === pattern) return true;
  }
  return false;
}

// Normalise CRLF (Windows autocrlf checkout): the parser splits on \n and a
// trailing \r defeats the header-line regex, so no header is ever captured.
const text = readFileSync(join(root, "public/_headers"), "utf8").replaceAll("\r\n", "\n");
const headers = globalHeaders(text);
const csp = headers["content-security-policy"];

check(!!csp, "the site ships a Content-Security-Policy on every response");
if (csp) {
  const connect = directiveSources(csp, "connect-src");
  check(connect.length > 0, "and it has a connect-src list", connect.join(" "));

  // The bug: a PDF the student imported is a blob URL, and the reader fetches
  // it. This is the assertion that would have caught it.
  const blobUrl = "blob:https://osler.example/pdffile-1";
  check(
    allows(connect, blobUrl, "https://osler.example"),
    "the reader may fetch a document it holds as a blob",
    allows(connect, blobUrl, "https://osler.example") ? "" : `connect-src is: ${connect.join(" ")}`,
  );

  // And the allowances that were already there must stay.
  check(allows(connect, "https://osler.example/osler-content/a.pdf", "https://osler.example"), "the site may fetch its own files");
  check(allows(connect, "https://osler-cloud.example.workers.dev/v1/sync", "https://osler.example"), "and reach the worker");
  check(!allows(connect, "https://not-ours.example/steal", "https://osler.example"), "but not an origin nobody listed");
  check(!allows(connect, "wss://not-ours.example/socket", "https://osler.example"), "nor an unlisted websocket");

  // The framing rule for PDF responses is a separate change on purpose; this
  // test should fail if someone quietly relaxes framing for the whole site.
  check(
    directiveSources(csp, "frame-ancestors").includes("'none'"),
    "and the site still refuses to be framed by anyone",
  );
}

if (failures.length) {
  console.error(`test-csp-connect: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test-csp-connect: all checks passed");
