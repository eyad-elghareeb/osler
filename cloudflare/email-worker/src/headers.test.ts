import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanAddress, cleanSubject } from "./headers.ts";

test("cleanAddress accepts ordinary addresses and refuses header/SMTP smuggling shapes", () => {
  assert.equal(cleanAddress("student+tag@sub.example.com"), "student+tag@sub.example.com");
  assert.equal(cleanAddress("  a.b-c_d@example.co.uk "), "a.b-c_d@example.co.uk");
  for (const bad of [
    "a\u0001b@example.com", // C0 control: not whitespace, used to pass the old regex
    "a\u007fb@example.com",
    "a(comment)@example.com",
    "a@[127.0.0.1]",
    "a\\b@example.com",
    ".a@example.com",
    "a.@example.com",
    "a..b@example.com",
    "a@-example.com",
    "a@example-.com",
    "a@exa_mple.com",
    "a@example",
    "a b@example.com",
    "a@example.com\r\nBcc: evil@example.com",
    "طالب@example.com", // SMTPUTF8 is never negotiated with Gmail
    `${"a".repeat(250)}@example.com`,
    "",
    null,
    42,
  ]) {
    assert.equal(cleanAddress(bad), null, JSON.stringify(bad));
  }
});

test("cleanSubject strips line breaks and controls, caps length", () => {
  assert.equal(cleanSubject("Hi\r\nBcc: evil@example.com"), "Hi Bcc: evil@example.com");
  assert.equal(cleanSubject("a\u0000b\u001fc"), "a b c");
  // Bidi overrides / zero-width characters disguise a subject's real text
  // in the inbox list (an exam title or display name is admin-authored,
  // the reader is a student) — they are stripped, not encoded through.
  assert.equal(cleanSubject("Results \u202Eexe.gnp\u202C out"), "Results exe.gnp out");
  assert.equal(cleanSubject("a\u200Bb\uFEFFc\u2066d"), "abcd");
  assert.equal(cleanSubject("x".repeat(600)).length, 500);
  assert.equal(cleanSubject(42), "");
});
