/**
 * Every auth route that reads a request body must use readAuthJson and must
 * guard the null before dereferencing it.
 *
 * readJson THROWS on a malformed body. An auth route that uses it lets that
 * escape to the top-level catch and answers 500, which the login screen renders
 * as "our servers hiccuped — wait a moment and retry" for something that is a
 * bad request, will fail identically forever, and is not the server's fault.
 * That is exactly the class of report this audit exists to prevent, and the
 * risk is not the eight routes fixed today but the next one added.
 *
 * Also catches the subtle form: a guard that is present but placed AFTER a
 * dereference on the same statement, which throws before the check runs.
 */
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
const lines = src.split(/\r?\n/);

const AUTH_PREFIX = 'url.pathname === "/v1/auth/';

const failures = [];
let routes = 0;

for (let i = 0; i < lines.length; i++) {
  if (!lines[i].includes(AUTH_PREFIX)) continue;
  const route = /url\.pathname === "([^"]+)"/.exec(lines[i])?.[1];
  routes++;

  // Scan this route's handler body up to the next route or ~30 lines.
  const body = lines.slice(i, i + 30).join("\n");
  const stopAt = lines.slice(i + 1, i + 30).findIndex((l) => /url\.pathname === "\/v1\//.test(l));
  const handler = stopAt === -1 ? body : lines.slice(i, i + 1 + stopAt).join("\n");

  // A read is "safe" if it used readAuthJson, or if the caller attached its own
  // .catch() (logout does: the body is optional there).
  const usesThrowing = /await readJson\(request\)/.test(handler) && !/await readJson\(request\)\s*\.catch\(/.test(handler);
  if (usesThrowing) {
    failures.push(`${route} (L${i + 1}) uses the throwing readJson with no catch — a malformed body answers 500`);
    continue;
  }
  if (!/await readAuthJson\(request\)/.test(handler)) continue; // no body read, or an explicitly caught one
  if (!/await readAuthJson\(request\)/.test(handler)) continue; // no body read: fine

  const guardIdx = handler.indexOf("if (!body)");
  const derefIdx = Math.min(
    ...["body.identifier", "body.username", "body.email", "body.password", "body.token", "body.ticket", "body.displayName", "body.turnstileToken", "body.refreshToken", "body.code"]
      .map((p) => handler.indexOf(p))
      .filter((n) => n >= 0),
  );
  if (guardIdx < 0) {
    failures.push(`${route} (L${i + 1}) reads a body but never checks \`if (!body)\``);
  } else if (derefIdx >= 0 && derefIdx < guardIdx) {
    failures.push(`${route} (L${i + 1}) dereferences body before its null guard — the guard throws first`);
  }
}

if (failures.length) {
  console.error("audit:auth-bodies — FAILED\n");
  for (const f of failures) console.error(`  ${f}`);
  console.error(`\n${failures.length} failure(s)`);
  process.exit(1);
}
console.log(`OK  - ${routes} auth routes read bodies without a reachable 500`);