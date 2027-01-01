import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanAddress, cleanSubject, encodeHeaderValue } from "./headers.ts";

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

test("encodeHeaderValue never lets a value break out of its header", () => {
  assert.equal(encodeHeaderValue("Osler"), "Osler");
  assert.equal(encodeHeaderValue("Reset your password"), "Reset your password");
  for (const hostile of [
    "Osler\r\nBcc: evil@example.com",
    "Osler\nBcc: evil@example.com",
    "Osler <evil@example.com>",
    '"Osler" <evil@example.com>',
    "=?UTF-8?B?U3Bvb2ZlZA==?=",
    "Osler\u0000admin",
  ]) {
    const encoded = encodeHeaderValue(hostile);
    assert.ok(!/[\r\n\u0000]/.test(encoded), JSON.stringify(encoded));
    assert.ok(!encoded.includes("<evil@"), JSON.stringify(encoded));
    assert.ok(encoded.startsWith("=?UTF-8?B?"), JSON.stringify(encoded));
  }
  assert.ok(encodeHeaderValue("إعادة تعيين كلمة المرور").startsWith("=?UTF-8?B?"));
});

test("cleanSubject strips line breaks and controls, caps length", () => {
  assert.equal(cleanSubject("Hi\r\nBcc: evil@example.com"), "Hi Bcc: evil@example.com");
  assert.equal(cleanSubject("a\u0000b\u001fc"), "a b c");
  assert.equal(cleanSubject("x".repeat(600)).length, 500);
  assert.equal(cleanSubject(42), "");
});
