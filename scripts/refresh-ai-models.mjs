#!/usr/bin/env node
/**
 * Refresh config/ai-models.json — the one model catalog file every surface
 * reads (AI worker chat/voice, frontend fallback, Gemini lists).
 *
 * What it does, safely:
 *  - Pulls each provider's live model list where a key is in the env
 *    (GOOGLE_API_KEY/GEMINI_API_KEY, OPENAI_API_KEY, DEEPSEEK_API_KEY),
 *    plus OpenRouter's public list (no key) for discovery.
 *  - Reports which curated rows the providers still list, and which new
 *    ids look like successors, so a human can promote them deliberately.
 *  - Stamps lastCheckedAt and the sources that answered.
 *
 * What it never does: drop a curated row, invent a price, or overwrite
 * the file with an empty/partial pull. A model missing from a provider
 * list is a warning in the output, not a deletion — adapters and prices
 * are curated decisions, and a silent swap could break a feature or
 * misprice every call. Settings' Refresh button is the live counterpart:
 * it re-pulls the catalog from the AI worker without a deploy.
 *
 * Usage: npm run refresh:ai-models [-- --dry-run]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CONFIG = fileURLToPath(new URL("../config/ai-models.json", import.meta.url));
const dryRun = process.argv.includes("--dry-run");

const config = JSON.parse(readFileSync(CONFIG, "utf8"));
const curated = [
  ...(config.chat ?? []).map((row) => row.model),
  ...(config.voice ?? []).map((row) => row.model),
  ...(config.geminiText ?? []).map((row) => row[0]),
  ...(config.geminiLive ?? []).map((row) => row[0]),
];

async function pull(name, url, headers, pick) {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return { name, ok: false, detail: `HTTP ${res.status}` };
    const ids = pick(await res.json());
    return { name, ok: true, ids: [...new Set(ids.filter(Boolean))] };
  } catch (error) {
    return { name, ok: false, detail: String(error?.message ?? error) };
  }
}

const sources = [];
const googleKey = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY;
if (googleKey) {
  sources.push(await pull(
    "google",
    `https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=${encodeURIComponent(googleKey)}`,
    {},
    (body) => (body.models ?? []).map((m) => String(m.name ?? "").replace(/^models\//, "")),
  ));
}
if (process.env.OPENAI_API_KEY) {
  sources.push(await pull(
    "openai",
    "https://api.openai.com/v1/models",
    { authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    (body) => (body.data ?? []).map((m) => m.id),
  ));
}
if (process.env.DEEPSEEK_API_KEY) {
  sources.push(await pull(
    "deepseek",
    "https://api.deepseek.com/models",
    { authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}` },
    (body) => (body.data ?? []).map((m) => m.id),
  ));
}
// Public, keyless: discovery only. OpenRouter ids are namespaced
// (google/gemini-…), so compare on the model segment too.
sources.push(await pull(
  "openrouter",
  "https://openrouter.ai/api/v1/models",
  {},
  (body) => (body.data ?? []).flatMap((m) => [m.id, String(m.id ?? "").split("/").slice(1).join("/")]),
));

const answered = sources.filter((s) => s.ok);
for (const source of sources) {
  console.log(source.ok
    ? `${source.name}: ${source.ids.length} models listed`
    : `${source.name}: did not answer (${source.detail}) — keeping curated rows`);
}
if (!answered.length) {
  console.error("No source answered; config left untouched.");
  process.exit(1);
}

const listed = new Set(answered.flatMap((s) => s.ids));
const missing = [...new Set(curated)].filter((id) => !listed.has(id));
if (missing.length) {
  console.log(`\nCurated models no answering source listed (kept — check by hand):`);
  for (const id of missing) console.log(`  - ${id}`);
}
// Successor candidates: listed ids sharing a curated family's stem.
const stems = [...new Set(curated.map((id) => id.replace(/[-.]?\d.*$/, "")))].filter((s) => s.length > 3);
const candidates = [...listed].filter(
  (id) => !curated.includes(id) && stems.some((stem) => id.startsWith(stem)),
).sort();
if (candidates.length) {
  console.log(`\nNewer-looking ids from the same families (not added automatically):`);
  for (const id of candidates.slice(0, 40)) console.log(`  + ${id}`);
}

config.lastCheckedAt = new Date().toISOString().slice(0, 10);
config.lastCheckedSources = answered.map((s) => s.name);
if (dryRun) {
  console.log("\n--dry-run: config not written.");
} else {
  writeFileSync(CONFIG, `${JSON.stringify(config, null, 2)}\n`);
  console.log(`\nWrote ${CONFIG} (lastCheckedAt ${config.lastCheckedAt}).`);
}
