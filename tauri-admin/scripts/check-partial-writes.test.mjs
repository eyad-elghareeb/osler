// Run with: node --test tauri-admin/scripts/check-partial-writes.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkPartialWrites } from "./check-partial-writes.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = {
  cloudServices: read("frontend/views/cloud-services.js"),
  i18n: read("frontend/i18n.js"),
};

test("a two-step write says which half landed", () => {
  assert.deepEqual(checkPartialWrites(files), []);
});

test("forgetting that the first step landed is caught", () => {
  const broken = { ...files, cloudServices: files.cloudServices.replace("originSaved = true;", "") };
  assert.match(checkPartialWrites(broken).join("; "), /never records that its first step succeeded/);
});

test("one message for both outcomes is caught", () => {
  const broken = { ...files, cloudServices: files.cloudServices.replace(/originSaved\s*\?/, "false ?") };
  assert.match(checkPartialWrites(broken).join("; "), /reports one message whether or not the first step landed/);
});

test("a sentence that only exists in English is caught", () => {
  const broken = {
    ...files,
    i18n: files.i18n.replace('"services.turnstile.secretRemovedConfigFailed": "أُزيل السر من الـ Worker، لكن مفتاح الموقع ما زال في إعدادات التطبيق: {msg}. احفظ مرة أخرى لإكمال إيقاف الحماية.",', ""),
  };
  assert.match(checkPartialWrites(broken).join("; "), /missing a translation/);
});

test("a sentence that drops the reason is caught", () => {
  const broken = {
    ...files,
    i18n: files.i18n.replace(
      '"services.worker.originNotSaved": "Nothing was saved. The origin could not be written: {msg}"',
      '"services.worker.originNotSaved": "Nothing was saved."',
    ),
  };
  assert.match(checkPartialWrites(broken).join("; "), /drops the reason the first step failed/);
});
