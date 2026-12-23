#!/usr/bin/env node
/**
 * Behaviour of the instance-config flags the client reads
 * (docs/feature-flags.md): theme resolution after the palettes moved out of
 * the config document, and the `defaults` section after its dead keys were
 * removed.
 *
 * The config under test is the build-baked one, so each case sets
 * NEXT_PUBLIC_OSLER_CONFIG and imports a fresh copy of the bundled loader
 * (its merge is memoized per module instance).
 *
 * Run: node scripts/test-config-flags.mjs  (or npm run test:config-flags)
 */
const CLAIM = "runs: the real config loader against baked documents and asserts the merged config";
void CLAIM;
import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BUNDLE = join(tmpdir(), "osler-config-loader.mjs");
const built = await build({
  entryPoints: [join(ROOT, "src", "lib", "osler", "config.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  alias: { "@": join(ROOT, "src") },
  logLevel: "silent",
});
writeFileSync(BUNDLE, built.outputFiles[0].text);

let seq = 0;
async function configFor(document) {
  process.env.NEXT_PUBLIC_OSLER_CONFIG = JSON.stringify(document);
  seq += 1;
  const mod = await import(`${pathToFileURL(BUNDLE).href}?case=${seq}`);
  return mod.getConfig();
}

test("no themes.custom renders the built-in palettes", async () => {
  const cfg = await configFor({ themes: { default: "dark" } });
  assert.equal(cfg.themes.custom.length, 14);
  assert.ok(cfg.themes.custom.some((t) => t.id === "midnight"));
  assert.ok(cfg.themes.custom.some((t) => t.id === "sky-blue-light"));
});

test("an empty themes.custom also renders the built-in palettes", async () => {
  // The native editor used to write `custom: []` for a file with no
  // palettes of its own; that must not drop every built-in theme.
  const cfg = await configFor({ themes: { default: "forest-rounds", custom: [] } });
  assert.equal(cfg.themes.default, "forest-rounds");
  assert.equal(cfg.themes.custom.length, 14);
});

test("a non-empty themes.custom replaces the built-in set (existing instances)", async () => {
  const mine = [{ id: "mine", name: "Mine", variant: "dark", primary: "oklch(0.6 0.1 20)" }];
  const cfg = await configFor({ themes: { default: "mine", custom: mine } });
  assert.deepEqual(cfg.themes.custom, mine);
});

test("defaults.language and defaults.ai reach the client", async () => {
  const cfg = await configFor({
    defaults: {
      language: { ui: "ar", content: "ar" },
      ai: { model: "gemini-x", gatewayUrl: "https://gw.example/v1beta", writtenGradeMode: "full" },
    },
  });
  assert.equal(cfg.defaults.language.ui, "ar");
  assert.equal(cfg.defaults.language.content, "ar");
  assert.equal(cfg.defaults.ai.model, "gemini-x");
  assert.equal(cfg.defaults.ai.gatewayUrl, "https://gw.example/v1beta");
  assert.equal(cfg.defaults.ai.writtenGradeMode, "full");
});

test("removed defaults keys in a legacy document are ignored, not fatal", async () => {
  const cfg = await configFor({
    defaults: {
      view: "qbank",
      quiz: { questionCount: 99, secondsPerQuestion: 5, tutorMode: true, shuffle: false },
      sync: { method: "file", defaultRoom: "legacy-room" },
      ai: { enabled: false, temperature: 0.9, writtenGradeMode: "sometimes" },
    },
  });
  assert.equal(cfg.defaults.view, undefined);
  assert.equal(cfg.defaults.quiz, undefined);
  assert.equal(cfg.defaults.sync, undefined);
  assert.equal(cfg.defaults.ai.enabled, undefined);
  assert.equal(cfg.defaults.ai.temperature, undefined);
  // A junk writtenGradeMode falls back to the built-in default.
  assert.equal(cfg.defaults.ai.writtenGradeMode, "decisions");
  assert.equal(cfg.defaults.ai.model, "gemini-3.5-flash-lite");
});

test("engine toggles: missing means on, exam is opt-in", async () => {
  const cfg = await configFor({ engines: { osce: { enabled: false } } });
  assert.equal(cfg.engines.osce.enabled, false);
  assert.equal(cfg.engines.bank.enabled, true);
  assert.equal(cfg.engines.exam.enabled, false);
  const withExam = await configFor({ engines: { exam: { enabled: true } } });
  assert.equal(withExam.engines.exam.enabled, true);
});
