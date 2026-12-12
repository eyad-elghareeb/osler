// Run with: node --test tauri-admin/scripts/check-network-errors.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkNetworkErrors } from "./check-network-errors.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const files = {
  githubRs: read("src/github.rs"),
  mainJs: read("frontend/main.js"),
  deployJs: read("frontend/views/deploy.js"),
  migrationsJs: read("frontend/views/migrations.js"),
  i18n: read("frontend/i18n.js"),
};

test("a lost connection reads as a lost connection, in both languages", () => {
  assert.deepEqual(checkNetworkErrors(files), []);
});

test("letting ureq's text back into a request helper is caught", () => {
  const broken = {
    ...files,
    githubRs: files.githubRs.replace(
      '.map_err(|e| request_failure("GET", e))',
      '.map_err(|e| format!("GitHub GET failed: {}", e))',
    ),
  };
  assert.match(checkNetworkErrors(broken).join("; "), /still format ureq's own error text/);
});

test("dropping the transport branch is caught", () => {
  const broken = { ...files, githubRs: files.githubRs.replace("ureq::Error::Transport(_) => NETWORK_ERROR", "ureq::Error::Transport(_) => String::new()") };
  assert.match(checkNetworkErrors(broken).join("; "), /no longer maps to that sentence/);
});

test("a card that prints the raw error again is caught", () => {
  const broken = { ...files, deployJs: files.deployJs.replace("msg: errorText(e)", "msg: String(e)") };
  const found = checkNetworkErrors(broken).join("; ");
  assert.match(found, /still prints a raw backend error/);
});

test("a refusal that stops naming the permission is caught", () => {
  const broken = {
    ...files,
    githubRs: files.githubRs.replace("a fine-grained token needs Actions write and Contents read on this repository, and a classic token needs the workflow scope", "check your permissions"),
  };
  assert.match(checkNetworkErrors(broken).join("; "), /no longer says which permission to check/);
});

test("a missing Arabic sentence is caught", () => {
  const broken = { ...files, i18n: files.i18n.replace('"error.githubUnreachable": "مش عارف أوصل لـ GitHub. اتأكد من اتصال الجهاز وجرّب تاني.",', "") };
  assert.match(checkNetworkErrors(broken).join("; "), /error\.githubUnreachable is missing a translation/);
});

test("a sentence left in English in both languages is caught", () => {
  const broken = {
    ...files,
    i18n: files.i18n.replace(
      '"error.githubNotSignedIn": "الشاشة دي مش مسجّلة دخول على GitHub. افتح Run & Publish، تبويب GitHub، وسجّل الدخول وجرّب تاني.",',
      '"error.githubNotSignedIn": "This window is not signed in to GitHub. Open Run & Publish, GitHub, and sign in, then try again.",',
    ),
  };
  assert.match(checkNetworkErrors(broken).join("; "), /error\.githubNotSignedIn is the same in both languages/);
});
