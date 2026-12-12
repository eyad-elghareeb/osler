// Run with: node --test tauri-admin/scripts/check-partial-writes.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkPartialWrites } from "./check-partial-writes.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
// The cutter lives inside the view, so lift its own source out and run it: a
// copy kept here could drift from the one the app actually calls.
function cutterFrom(source) {
  const start = source.indexOf("function reasonWithoutLead");
  assert.notEqual(start, -1, "reasonWithoutLead is gone from cloud-services.js");
  let depth = 0;
  for (let i = source.indexOf("{", start); i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return new Function(`${source.slice(start, i + 1)}; return reasonWithoutLead;`)();
    }
  }
  throw new Error("reasonWithoutLead has no closing brace");
}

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

test("a reason that repeats the step is cut to the part that is new", () => {
  const cut = cutterFrom(files.cloudServices);
  const step = "The Worker redeploy did not complete";
  assert.equal(cut(step, [step]), "");
  assert.equal(cut(`${step}: no network`, [step]), "no network");
  assert.equal(cut("The Worker redeploy did not complete.", [step]), "");
  assert.equal(cut("redeploy failed: no network", [step]), "redeploy failed: no network");
  assert.equal(cut(null, [step]), "");
});

test("a handler that stops cutting the reason is caught", () => {
  const broken = { ...files, cloudServices: files.cloudServices.replace(/reasonWithoutLead\(error,/g, "String(error,") };
  assert.match(checkPartialWrites(broken).join("; "), /of the three handlers cut a reason that repeats the step/);
});
