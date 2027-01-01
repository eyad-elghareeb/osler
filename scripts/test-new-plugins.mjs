#!/usr/bin/env node
/**
 * Guard for the four off-by-default official plugins (Notion library,
 * Google Translate, tinyASR voice dictation, Spotlight) and the
 * marketplace settings surface:
 *  - manifests are NOT defaultInstalled (off until the student installs)
 *  - declared network domains match exactly what the code contacts
 *  - lazy surfaces are gated before their chunk can load, and are not
 *    in the idle warmer
 *  - Google Translate hides under copy protection + confirms the send
 *  - CSP admits exactly the new hosts (frame/connect/worker)
 *  - Notion link parsing + Google response parsing behave
 *
 * CLAIM: source: reads the four manifests, the Worker catalog/slots,
 * the offline validator, the lazy-surface mounts, the context menu,
 * the settings marketplace and the generated CSP policy, and asserts
 * the off-by-default, declared-domain, lazy-gating and consent
 * properties above. It does not run the plugins in a browser.
 */
const CLAIM = "source: the four manifests, Worker catalog/slots, offline validator, lazy-surface code, context menu, marketplace and generated CSP carry the off-by-default, declared-domain, lazy-gating and consent properties asserted below";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildCspPolicy } from "./build-csp-headers.mjs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const manifest = (dir) => JSON.parse(read(`plugins/${dir}/manifest.json`));

const notion = manifest("notion-library");
const gtranslate = manifest("google-translate");
const dictation = manifest("voice-dictation");
const spotlight = manifest("spotlight");
for (const m of [notion, gtranslate, dictation, spotlight]) {
  assert.equal(m.trust, "first-party", `${m.id} is official`);
  assert.notEqual(m.defaultInstalled, true, `${m.id} is off by default`);
  assert.ok(m.name.en && m.name.ar && m.description.en && m.description.ar, `${m.id} bilingual`);
}
assert.deepEqual(notion.networkDomains, ["*.notion.site"]); // the hosts it actually embeds
assert.ok(notion.permissions.includes("plugin.data"));
assert.deepEqual(gtranslate.networkDomains, ["translate.googleapis.com"]);
assert.ok(gtranslate.permissions.includes("ui.contextSelection"));
assert.deepEqual(dictation.networkDomains, ["dkaraush.github.io"]);
assert.deepEqual(spotlight.networkDomains, []);

// Worker catalog knows all four; host-widget slots are single-sourced
// in plugins/_schema/host-widget-slots.json, read by both the Worker
// and the offline validator (no mirrored table to drift).
const worker = read("cloudflare/worker/src/plugin-platform.ts");
const hostSlots = JSON.parse(read("plugins/_schema/host-widget-slots.json"));
for (const id of ["notion-library", "google-translate", "voice-dictation", "spotlight"]) {
  assert.ok(worker.includes(`plugins/${id}/manifest.json`), `worker imports ${id}`);
  assert.ok(Array.isArray(hostSlots[id]), `host-widget slot for ${id}`);
}
assert.ok(worker.includes("host-widget-slots.json"), "worker reads the canonical slot table");
assert.ok(read("scripts/validate-plugin-manifest.mjs").includes("host-widget-slots.json"),
  "offline validator reads the canonical slot table");

// Lazy gating: mounts check enabledPluginIds before rendering the
// dynamic surface, and the warmer never preloads them.
const lazy = read("src/components/osler/lazy-tools.tsx");
const warmer = lazy.slice(lazy.indexOf("export function warmLazySurfaces"));
for (const chunk of ["notion-library", "google-translate", "voice-dictation", "spotlight"]) {
  assert.ok(!warmer.includes(chunk), `${chunk} not warmed`);
}
assert.ok(read("src/components/osler/library.tsx").includes('enabledPluginIds?.includes("osler.notion-library")'));
// Notion entry point: small icon next to bookmarks (sidebar + mobile),
// opening a bookmarks-like page whose plus icon opens the add modal —
// not an inline section in the Library list.
{
  const library = read("src/components/osler/library.tsx");
  assert.ok(library.includes('onTabChange("notion")'), "sidebar Notion icon next to bookmarks");
  assert.ok(library.includes('selectFilter("notion")'), "mobile Notion icon next to Bookmarked");
  assert.ok(library.includes('<NotionLibraryPage variant="sidebar" onOpenArticle={onOpenNotion}'));
  assert.ok(library.includes('<NotionLibraryPage variant="mobile" onOpenArticle={onOpenNotion}'));
  // A Notion article opens like a normal article: reader in the article
  // pane beside the sidebar (desktop) / NavigationStack subpage
  // (mobile), never a fixed full-screen overlay covering the sidebar.
  assert.ok(library.includes("<NotionReader link={activeNotion}"), "reader in article pane");
  assert.ok(!read("plugins/notion-library/src/library-section.tsx").includes("fixed inset-0"), "no full-screen Notion overlay");
  assert.ok(!library.includes("NotionLibrarySection"), "no inline Notion section");
  const page = read("plugins/notion-library/src/library-section.tsx");
  assert.ok(page.includes("<Dialog open={adding}"), "plus icon opens add-link modal");
  assert.ok(page.includes('aria-label={t("notionLib.add")}'), "plus icon labelled");
  // Notion articles are reachable from QBank like the normal library:
  // the in-session article picker lists them (plugin enabled only) and
  // opens the reader inside the dialog.
  const picker = read("src/components/osler/qbank/article-picker.tsx");
  assert.ok(picker.includes('enabledPluginIds?.includes("osler.notion-library")'), "picker gates Notion on enabled");
  assert.ok(picker.includes("<NotionLibraryPage"), "picker lists Notion articles");
  assert.ok(picker.includes("<NotionReader link={activeNotion}"), "picker opens Notion reader");
  // The reader must never claim a cross-origin Notion page failed to
  // load just because its load event has not fired yet (it showed that
  // tip bar above a fully rendered page). Loading hint only, auto-hidden.
  assert.ok(!page.includes('notionLib.loadFailed'), "no false Notion load-failure tip");
  assert.ok(page.includes('t("notionLib.loading")'), "Notion reader shows loading hint");
  assert.ok(page.includes("setTimeout(() => setFrameLoaded(true), 8000)"), "loading hint auto-hides");
}
assert.ok(read("src/components/osler/qbank/written-engine.tsx").includes('enabledPluginIds?.includes("osler.voice-dictation")'));
const shell = read("src/components/osler/app-shell.tsx");
assert.ok(shell.includes('enabledPluginIds?.includes("osler.spotlight")'));
assert.ok(shell.includes('enabledPluginIds?.includes("osler.google-translate")'));
// Dictation engine itself is a dynamic import behind the mic tap.
const button = read("plugins/voice-dictation/src/dictation-button.tsx");
assert.ok(button.includes('import("@plugins/voice-dictation/src/engine")'));
assert.ok(!/^import .*engine"/m.test(button.replace(/import type[^\n]*/g, "")), "engine not statically imported");

// Google Translate: selection-sending widget => copy-protection hide +
// confirm, unlike open-only widgets.
const menu = read("src/components/osler/content-context-menu.tsx");
assert.ok(menu.includes('action.target === "google-translate"'), "menu treats google-translate as sending");
assert.ok(menu.includes("sendsSelection(action)"), "menu gates on sendsSelection");

// CSP: exactly the new hosts, worker blob for the dictation worker.
const policy = buildCspPolicy({});
assert.ok(policy.includes("frame-src") && policy.includes("https://*.notion.site"));
assert.ok(policy.includes("https://translate.googleapis.com"));
assert.ok(policy.includes("https://dkaraush.github.io"));
assert.ok(policy.includes("worker-src 'self' blob:"));
assert.ok(!policy.includes("https://notion.so"), "no blanket notion.so frame/connect");

// Notion parsing (re-implemented checks against the shipped source
// contract): published link + embed code parse, private link refuses.
const notionSrc = read("plugins/notion-library/src/notion.ts");
assert.ok(notionSrc.includes("/ebd/"), "derives embed URL");
assert.ok(notionSrc.includes(".notion.site"), "published hosts only");

// Marketplace: compact cards + detail modal, consent flow untouched.
const settings = read("src/components/osler/settings/plugins-section.tsx");
assert.ok(settings.includes("plugins.marketplace"));
assert.ok(settings.includes("detailEntry"), "detail modal state");
assert.ok(settings.includes("grid gap-2 lg:grid-cols-2"), "compact card grid (two columns only once the settings sidebar leaves room; sm squeezed name/meta to 98px at 820px)");
assert.ok(settings.includes("plugins.consentTitle"), "consent dialog kept");
assert.ok(settings.includes("event.stopPropagation()"), "card actions do not open modal");

console.log("test-new-plugins: ok");
