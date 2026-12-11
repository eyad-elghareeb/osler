// Run with: node --test tauri-admin/scripts/check-cloud-services-help.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkCloudServicesHelp } from "./check-cloud-services-help.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = {
  cloudServices: read("frontend/views/cloud-services.js"),
  i18n: read("frontend/i18n.js"),
};

test("every field says where its value comes from and whether it is optional", () => {
  assert.deepEqual(checkCloudServicesHelp(files), []);
});

test("a field that drops its help line is caught", () => {
  const broken = {
    ...files,
    cloudServices: files.cloudServices.replace(
      ', "text", t("services.health.workerUrlHelp"));',
      ");",
    ),
  };
  assert.match(checkCloudServicesHelp(broken).join("; "), /a field has no help line/);
});

test("a help line that only exists in English is caught", () => {
  const broken = {
    ...files,
    i18n: files.i18n.replace(/\n      "services\.email\.fromNameHelp": "اختياري[^"]*",/, ""),
  };
  assert.match(checkCloudServicesHelp(broken).join("; "), /services\.email\.fromNameHelp is missing a translation/);
});

test("a help line that never says required or optional is caught", () => {
  const broken = {
    ...files,
    i18n: files.i18n.replace(
      '"services.email.fromNameHelp": "Optional. Without it, mail shows the Gmail address instead of a name."',
      '"services.email.fromNameHelp": "Without it, mail shows the Gmail address instead of a name."',
    ),
  };
  assert.match(checkCloudServicesHelp(broken).join("; "), /does not say whether the value is required or optional/);
});
