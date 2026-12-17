// Run with: node --test tauri-admin/scripts/check-app-update.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkAppUpdate } from "./check-app-update.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = {
  settingsJs: read("frontend/views/settings.js"),
  i18n: read("frontend/i18n.js"),
  libRs: read("src/lib.rs"),
  commandsRs: read("src/commands.rs"),
  cargoToml: read("Cargo.toml"),
  appUpdateRs: read("src/app_update.rs"),
  tauriConf: read("tauri.conf.json"),
};

test("the About card asks, reports and points at the release page", () => {
  assert.deepEqual(checkAppUpdate(files), []);
});

test("a card that stops asking is caught", () => {
  const broken = { ...files, settingsJs: files.settingsJs.replace('invoke("update_check")', 'invoke("ping")') };
  assert.match(checkAppUpdate(broken).join("; "), /no longer asks the backend/);
});

test("a missing release-page link is caught", () => {
  const broken = { ...files, settingsJs: files.settingsJs.replace('target: "_blank"', 'target: "_self"') };
  assert.match(checkAppUpdate(broken).join("; "), /release page as a link/);
});

test("dropping the disclaimer is caught", () => {
  const broken = {
    ...files,
    i18n: files.i18n.replace(/This window does not install updates by itself\./, "Updates are handled for you."),
  };
  assert.match(checkAppUpdate(broken).join("; "), /no longer says the window does not install/);
});

test("a card that hands the backend a url is caught", () => {
  const broken = {
    ...files,
    settingsJs: files.settingsJs.replace(
      'invoke("app_update_install", {})',
      'invoke("app_update_install", { url: fetched.url })',
    ),
  };
  const found = checkAppUpdate(broken).join("; ");
  assert.match(found, /hands the backend a name or a url/);
  assert.match(found, /no longer asks the backend to install the update/);
});

test("a card that builds its own download url is caught", () => {
  const broken = {
    ...files,
    settingsJs: files.settingsJs.replace(
      'invoke("app_update_install", {})',
      'invoke("app_update_install", { name: fetched.name, url: "https://github.com/x/y/releases/download/v1/setup.exe" })',
    ),
  };
  assert.match(checkAppUpdate(broken).join("; "), /builds a download url itself/);
});

test("dropping the digest check is caught", () => {
  const broken = { ...files, appUpdateRs: files.appUpdateRs.replaceAll("verify_asset", "check_asset") };
  assert.match(checkAppUpdate(broken).join("; "), /nothing decides whether the download is the file GitHub described/);
});

test("downloading without verifying is caught", () => {
  const broken = { ...files, appUpdateRs: files.appUpdateRs.replaceAll("download_verified", "download_asset") };
  assert.match(checkAppUpdate(broken).join("; "), /no longer the verified one/);
});

test("fetching by asset id instead of a supplied url is caught", () => {
  // replaceAll, not replace: the app builds that asset URL in two places now,
  // one for the picked asset and one for the signature beside it. Replacing the
  // first left the second in place, so the checker still found what it looks for
  // and this test asserted against an empty list of problems instead of a
  // failure. Caught by dev's CI on 17 Dec, not by the test.
  const broken = { ...files, appUpdateRs: files.appUpdateRs.replaceAll("releases/assets/{}", "releases/download/tag/file") };
  assert.match(checkAppUpdate(broken).join("; "), /no longer fetched by its asset id/);
});

test("dropping the asset picker is caught", () => {
  const broken = { ...files, appUpdateRs: files.appUpdateRs.replaceAll("pick_asset", "choose") };
  const found = checkAppUpdate(broken).join("; ");
  assert.match(found, /no longer picks the asset for this platform/);
  assert.match(found, /no longer reports which asset/);
});

test("a macOS line that stops saying unsigned is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace("This Mac build is not signed, so unpack it", "Unpack it") };
  assert.match(checkAppUpdate(broken).join("; "), /no longer says the build is unsigned/);
});

test("switching to the Tauri updater plugin is caught", () => {
  const broken = { ...files, cargoToml: files.cargoToml.replace('[dependencies]', '[dependencies]\ntauri-plugin-updater = "2"') };
  assert.match(checkAppUpdate(broken).join("; "), /updater plugin is in the build/);
});

test("an updater block in the config is caught", () => {
  const withUpdater = { ...JSON.parse(files.tauriConf), plugins: { updater: { pubkey: "x", endpoints: ["https://example/latest.json"] } } };
  const broken = { ...files, tauriConf: JSON.stringify(withUpdater, null, 2) };
  assert.match(checkAppUpdate(broken).join("; "), /configures the Tauri updater/);
});
