/**
 * The relay's bearer check.
 *
 * These cases are the whole authentication surface of the mail relay: a missing
 * secret, a wrong bearer, a right bearer. They run without a socket and without
 * a Workers runtime, because the check was extracted from the SMTP code for
 * exactly that reason — the package had no tests at all before this file.
 *
 * Run: npm test (node --test --experimental-strip-types src/auth.test.ts)
 */
import assert from "node:assert/strict";
import test from "node:test";
import { relayAuthFailure, tokenMatches } from "./auth.ts";

const send = (headers: Record<string, string> = {}) =>
  new Request("https://relay.example/send", { method: "POST", headers });

test("an unset secret refuses the send, whatever the caller presents", async () => {
  const logged: string[] = [];
  const refused = relayAuthFailure(send({ authorization: "Bearer undefined" }), {}, (m) => logged.push(m));
  assert.ok(refused, "a relay with no token must not accept anything");
  assert.equal(refused.status, 500);
  assert.deepEqual(await refused.json(), { error: "Relay is not configured" });
  assert.match(logged.join(" "), /EMAIL_TOKEN is not configured/);
});

test("a whitespace-only secret counts as unset", () => {
  const refused = relayAuthFailure(send({ authorization: "Bearer   " }), { EMAIL_TOKEN: "   " }, () => {});
  assert.equal(refused?.status, 500);
});

test("a wrong bearer is 401", async () => {
  const refused = relayAuthFailure(send({ authorization: "Bearer nope" }), { EMAIL_TOKEN: "s3cret-s3cret-s3cret" }, () => {});
  assert.ok(refused);
  assert.equal(refused.status, 401);
  assert.deepEqual(await refused.json(), { error: "Unauthorized" });
});

test("no Authorization header at all is 401, not 500", () => {
  const refused = relayAuthFailure(send(), { EMAIL_TOKEN: "s3cret-s3cret-s3cret" }, () => {});
  assert.equal(refused?.status, 401);
});

test("the historic open-relay string is refused once a secret is set", () => {
  // The old code compared against "Bearer " + undefined, so this exact header
  // authenticated against an instance with no token. It must never pass again.
  const refused = relayAuthFailure(send({ authorization: "Bearer undefined" }), { EMAIL_TOKEN: "s3cret-s3cret-s3cret" }, () => {});
  assert.equal(refused?.status, 401);
});

test("the right bearer passes", () => {
  assert.equal(relayAuthFailure(send({ authorization: "Bearer s3cret-s3cret-s3cret" }), { EMAIL_TOKEN: "s3cret-s3cret-s3cret" }, () => {}), null);
});

test("surrounding whitespace in the configured secret is trimmed", () => {
  assert.equal(relayAuthFailure(send({ authorization: "Bearer s3cret-s3cret-s3cret" }), { EMAIL_TOKEN: "  s3cret-s3cret-s3cret\n" }, () => {}), null);
});

test("tokenMatches compares the whole string", () => {
  assert.equal(tokenMatches("Bearer s3cret-s3cret-s3cret", "Bearer s3cret-s3cret-s3cret"), true);
  assert.equal(tokenMatches("Bearer s3cret-s3cret-s3cret", "Bearer s3creT"), false);
  assert.equal(tokenMatches("Bearer s3cret-s3cret-s3cret ", "Bearer s3cret-s3cret-s3cret"), false);
  assert.equal(tokenMatches("", ""), true);
});

test("a token shorter than 16 characters counts as unconfigured", () => {
  const refused = relayAuthFailure(send({ authorization: "Bearer short" }), { EMAIL_TOKEN: "short" }, () => {});
  assert.equal(refused?.status, 500);
});
