// Tests for check-deploy-order.mjs. Run with: node --test tauri-admin/scripts/check-deploy-order.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkDeployOrder } from "./check-deploy-order.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const view = readFileSync(join(here, "..", "frontend", "views", "deploy.js"), "utf8");

test("the real Deploy view leads with the GitHub path", () => {
  assert.deepEqual(checkDeployOrder(view), []);
});

test("putting the local commands back on the page is caught", () => {
  const broken = view.replace("localSection.appendChild(cliCard);", "wrap.appendChild(cliCard);");
  assert.match(checkDeployOrder(broken).join("; "), /local command card is added to the page/);
});

test("a disclosure that cannot be closed is caught", () => {
  const broken = view.replace('el("details", { class: "card"', 'el("div", { class: "card"');
  assert.match(checkDeployOrder(broken).join("; "), /not a details element/);
});
