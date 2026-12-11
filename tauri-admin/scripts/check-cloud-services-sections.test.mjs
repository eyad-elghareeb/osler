// Run with: node --test tauri-admin/scripts/check-cloud-services-sections.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkCloudServicesSections } from "./check-cloud-services-sections.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = {
  cloudServices: read("frontend/views/cloud-services.js"),
  i18n: read("frontend/i18n.js"),
};

test("the page is groups of plain sentences with the technical name under each", () => {
  assert.deepEqual(checkCloudServicesSections(files), []);
});

test("a card that drops its plain sentence is caught", () => {
  const broken = {
    ...files,
    cloudServices: files.cloudServices.replace(
      'card(t("services.health.plain"), t("services.health.title"), t("services.health.desc"))',
      'card(t("services.health.title"), t("services.health.desc"))',
    ),
  };
  assert.match(checkCloudServicesSections(broken).join("; "), /does not pass a plain sentence/);
});

test("a card appended outside a group is caught", () => {
  const broken = { ...files, cloudServices: files.cloudServices.replace("aliveGroup.appendChild(healthCard);", "wrap.appendChild(healthCard);") };
  assert.match(checkCloudServicesSections(broken).join("; "), /instead of into a group/);
});

test("a step number creeping back into a title is caught", () => {
  const broken = {
    ...files,
    i18n: files.i18n.replace('"services.health.title": "Worker health check"', '"services.health.title": "1. Worker health check"'),
  };
  assert.match(checkCloudServicesSections(broken).join("; "), /carries a step number again/);
});

test("a group heading that only exists in English is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace(/\n      "services\.group\.who": "من يستطيع الدخول",/, "") };
  assert.match(checkCloudServicesSections(broken).join("; "), /services\.group\.who is missing a translation/);
});
