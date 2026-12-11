// Run with: node --test tauri-admin/scripts/check-config-field-help.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkConfigFieldHelp } from "./check-config-field-help.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = { configJs: read("frontend/views/config.js"), i18n: read("frontend/i18n.js") };

test("every site field says what it feeds and what happens when it is empty", () => {
  assert.deepEqual(checkConfigFieldHelp(files), []);
});

test("a field that loses its line is caught", () => {
  const broken = { ...files, configJs: files.configJs.replace(', t("config.site.urlHelp")', "") };
  assert.match(checkConfigFieldHelp(broken).join("; "), /config\.site\.urlHelp is not shown/);
});

test("a line that never says required or optional is caught", () => {
  const broken = {
    ...files,
    i18n: files.i18n.replace(/"config\.site\.taglineHelp": "One line under the name[^"]*"/, '"config.site.taglineHelp": "One line under the name, on the sign-in screen and in the header."'),
  };
  assert.match(checkConfigFieldHelp(broken).join("; "), /does not say whether it can be left empty/);
});

test("a line that hides what an empty value costs is caught", () => {
  const broken = {
    ...files,
    i18n: files.i18n.replace(
      /"config\.site\.urlHelp": "The public address of the site[^"]*"/,
      '"config.site.urlHelp": "The public address of the site, such as https://my-osler.pages.dev. Optional, and recommended for every deployment you run."',
    ),
  };
  assert.match(checkConfigFieldHelp(broken).join("; "), /does not say what happens when it is left empty/);
});

test("a line that only exists in English is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace(/^      "config\.site\.organisationHelp": .*$/m, "") };
  assert.match(checkConfigFieldHelp(broken).join("; "), /config\.site\.organisationHelp is missing a translation/);
});
