#!/usr/bin/env node
/**
 * The CSP assertions the app's own safety now depends on.
 *
 * Run by `prebuild`. Fails when:
 *   - the app's policy re-acquires 'unsafe-eval' (Mermaid is the only library
 *     that needed it, and it now runs inside a sandboxed frame);
 *   - the app's policy loses 'wasm-unsafe-eval' (the official scientific
 *     calculator compiles its same-origin emulator core in the page; the
 *     keyword admits no remote code) or script-src grows a remote source
 *     beyond the two named hosts;
 *   - the frame loses its scoped 'unsafe-eval', its opaque-origin sandbox, or
 *     its `connect-src 'none'` — that combination is what makes the eval
 *     harmless, so losing any part of it is a real regression;
 *   - connect-src / frame-src / media-src grow a bare `https:` source (a
 *     scheme source admits every host);
 *   - public/_headers is out of date with what the generator would write.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCspPolicy, renderGeneratedBlocks, BEGIN_MARKER, END_MARKER } from "./build-csp-headers.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const headersText = readFileSync(join(root, "public/_headers"), "utf8").replaceAll("\r\n", "\n");

let failures = 0;
function check(ok, label, detail = "") {
  if (ok) {
    console.log(`OK  - ${label}`);
  } else {
    failures += 1;
    console.error(`FAIL - ${label}${detail ? `\n       ${detail}` : ""}`);
  }
}

/** Directives of the policy in the `/*` block (the app's policy). */
function appPolicy() {
  const line = headersText
    .split("\n")
    .find((l) => l.trim().startsWith("Content-Security-Policy:") && l.includes("default-src 'self'"));
  return line ? line.slice(line.indexOf("Content-Security-Policy:") + "Content-Security-Policy:".length).trim() : "";
}
function directive(policy, name) {
  const found = policy
    .split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith(`${name} `));
  return found ? found.slice(name.length).trim().split(/\s+/) : [];
}

const policy = appPolicy();
check(!!policy, "public/_headers carries the app Content-Security-Policy");

const scriptSrc = directive(policy, "script-src");
check(scriptSrc.length > 0, "and it has a script-src list");
check(!scriptSrc.includes("'unsafe-eval'"), "script-src has no 'unsafe-eval'", `script-src is: ${scriptSrc.join(" ")}`);
check(
  JSON.stringify(scriptSrc) === JSON.stringify([
    "'self'", "'unsafe-inline'", "'wasm-unsafe-eval'",
    "https://challenges.cloudflare.com", "https://www.youtube.com",
  ]),
  "script-src is exactly the five approved sources",
  `script-src is: ${scriptSrc.join(" ")}`,
);
check(
  scriptSrc.includes("'wasm-unsafe-eval'"),
  "script-src carries 'wasm-unsafe-eval' (official calculator's same-origin core)",
  `script-src is: ${scriptSrc.join(" ")}`,
);
check(
  scriptSrc.includes("'unsafe-inline'"),
  "script-src keeps 'unsafe-inline' (Next's per-route RSC payload cannot be hashed in a static _headers)",
);

for (const name of ["connect-src", "frame-src", "media-src"]) {
  const sources = directive(policy, name);
  check(sources.length > 0, `${name} is present`);
  check(
    !sources.includes("https:") && !sources.includes("wss:"),
    `${name} names hosts rather than admitting the whole scheme`,
    `${name} is: ${sources.join(" ")}`,
  );
}

// The Worker origin: pinned when the instance configures one, wildcard only as
// the documented fallback for a runtime-enabled cloud.
const connect = directive(policy, "connect-src");
check(
  connect.some((s) => s.includes("workers.dev") || s.startsWith("https://")),
  "connect-src admits the Worker origin",
);
// AnkiConnect: exactly the loopback origin the official Anki plugin
// talks to, and no other http:/loopback source sneaks in with it.
check(
  connect.filter((s) => s === "http://127.0.0.1:8765").length === 1,
  "connect-src admits exactly http://127.0.0.1:8765 for AnkiConnect",
  `connect-src is: ${connect.join(" ")}`,
);
check(
  !connect.some((s) => s.startsWith("http:") && s !== "http://127.0.0.1:8765"),
  "connect-src admits no other http: source",
  `connect-src is: ${connect.join(" ")}`,
);

// The diagram frame: the one document allowed to eval.
const headerLines = headersText.split("\n");
const framePathIndex = headerLines.findIndex((l) => l.trim() === "/mermaid-frame.html");
const frameLine = framePathIndex === -1
  ? undefined
  : headerLines.slice(framePathIndex + 1).find((l) => l.includes("Content-Security-Policy:"));
check(!!frameLine, "the diagram frame has its own CSP block");
if (frameLine) {
  check(frameLine.includes("'unsafe-eval'"), "and it is the only place eval is allowed");
  check(frameLine.includes("connect-src 'none'"), "and it has no network at all");
  check(frameLine.includes("default-src 'none'"), "and no default sources");
  check(frameLine.includes("frame-ancestors 'self'"), "and only this site may frame it");
}

// Strip HTML comments first: the frame's own documentation names the attribute
// it must NOT have, and a check that reads prose is a check that lies.
const frameHtml = readFileSync(join(root, "public/mermaid-frame.html"), "utf8").replace(/<!--[\s\S]*?-->/g, "");
check(
  !/allow-same-origin/.test(frameHtml),
  "the frame document never grants itself same-origin (its origin must stay opaque)",
);
const helper = readFileSync(join(root, "src/lib/osler/mermaid-frame.ts"), "utf8");
check(helper.includes('setAttribute("sandbox", "allow-scripts")'), "the app creates the frame with sandbox=allow-scripts only");
check(helper.includes("event.source !== created.iframe.contentWindow"), "and checks the answer's source before trusting it");

// Generated blocks must match what the generator would write now.
const blocks = renderGeneratedBlocks({
  apiUrl: JSON.parse(readFileSync(join(root, "public/osler.config.json"), "utf8"))?.cloud?.apiUrl ?? "",
  invidiousHost: process.env.NEXT_PUBLIC_INVIDIOUS_HOST ?? "",
  imageHosts: (() => { const c = JSON.parse(readFileSync(join(root, "public/osler.config.json"), "utf8")); return c?.cloud?.imageHosts ?? c?.content?.imageHosts ?? []; })(),
});
const begin = headersText.indexOf(BEGIN_MARKER);
const end = headersText.indexOf(END_MARKER);
check(begin !== -1 && end > begin, "public/_headers has the generated region markers");
if (begin !== -1 && end > begin) {
  const current = headersText.slice(begin, end + END_MARKER.length);
  check(
    current.trim() === blocks.trim(),
    "and its contents match the generator (run scripts/build-csp-headers.mjs after editing config)",
  );
}

// The policy the generator builds from a configured instance pins the exact
// Worker host — this is the assertion that stops the wildcard creeping back in
// for deployments that DO know their host.
const pinned = buildCspPolicy({ apiUrl: "https://osler-cloud.example.workers.dev" });
check(
  pinned.includes("https://osler-cloud.example.workers.dev") && !pinned.includes("*.workers.dev"),
  "a configured cloud.apiUrl pins the exact Worker host, with no wildcard",
);
const declared = buildCspPolicy({ apiUrl: "https://osler-cloud.example.workers.dev", imageHosts: ["https://cdn.example.org"] });
check(!directive(declared, "img-src").includes("https:"), "declaring content.imageHosts drops the img-src scheme fallback");

if (failures) {
  console.error(`\ntest-csp-headers: ${failures} failure(s)`);
  process.exit(1);
}
console.log("test-csp-headers: all assertions hold");
