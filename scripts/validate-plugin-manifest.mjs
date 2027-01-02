#!/usr/bin/env node
/**
 * Validate an Osler plugin manifest (and optionally its source index)
 * before publishing it to a GitHub-raw plugin source.
 *
 * Read-only and offline: it never fetches the manifest URL. The Worker
 * re-validates everything at preview/install time and verifies the
 * SHA-256 in the source index against the fetched manifest bytes; this
 * script exists so a maker catches schema mistakes before pushing.
 * Rules mirror cloudflare/worker/src/plugin-platform.ts
 * (validatePluginManifest / validateSourceIndex) — keep them in parity;
 * scripts/test-plugin-validator.mjs guards the shared cases.
 *
 * Usage:
 *   node scripts/validate-plugin-manifest.mjs <manifest.json> [--index <index.json>] [--json]
 *   node scripts/validate-plugin-manifest.mjs --help
 *
 * Exit codes: 0 valid, 1 invalid, 2 usage error.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// Canonical host-widget table, shared with the Worker
// (cloudflare/worker/src/plugin-platform.ts imports the same file).
export const HOST_WIDGET_SLOTS = JSON.parse(
  readFileSync(new URL("../plugins/_schema/host-widget-slots.json", import.meta.url), "utf8"),
);

export const PERMISSIONS = [
  "content.read", "content.readPaid", "export.anki", "export.content",
  "import.content", "plugin.data", "plugin.settings", "ui.action",
  "ui.page", "ui.search", "ui.contextMenu", "ui.dashboard", "ui.navigation",
  "progress.read", "progress.write", "ui.quizTheme", "ui.contextSelection",
  "ui.questionActions", "ui.flashcardActions", "ui.lessonToolbar", "ui.commandPalette", "ui.notesActions", "ui.videoToolbar", "ui.planActions",
  "network.declared", "webhooks.send", "notifications.send", "ai.provider",
];
// Live contextual action surfaces: slot -> the permission its actions
// require (mirrors PLUGIN_ACTION_SURFACES in the Worker).
const EXPORT_ACTION_KIND = "anki-export";
export const ACTION_SURFACE_PERMISSIONS = {
  "question.actions": "ui.questionActions",
  "flashcard.actions": "ui.flashcardActions",
  "lesson.toolbar": "ui.lessonToolbar",
  "command.palette": "ui.commandPalette",
  "notes.actions": "ui.notesActions",
  "video.toolbar": "ui.videoToolbar",
  "plan.actions": "ui.planActions",
};
export const SLOTS = [
  "question.actions", "flashcard.actions", "dashboard.widgets",
  "navigation", "settings.sections", "command.palette",
  "lesson.toolbar", "admin.cohortTabs", "floating.widgets", "notes.actions", "video.toolbar", "plan.actions", "context.menu",
];
export const EVENTS = [
  "plugin.installed", "plugin.updated", "plugin.enabled",
  "plugin.disabled", "plugin.action", "anki.exported",
  "content.published", "user.registered",
];
// Declared in the schema but not live: the Worker refuses these at
// validation, so the offline validator must too (consent is never
// collected for a capability the host cannot honour yet).
export const DECLARED_ONLY_PERMISSIONS = ["export.content", "import.content", "notifications.send", "ai.provider"];
export const DECLARED_ONLY_EVENTS = ["content.published", "user.registered"];
const TRUST = new Set(["first-party", "reviewed", "community"]);
const OFFLINE = new Set(["online-only", "cache", "queue", "crdt"]);
const ID_RE = /^[a-z0-9][a-z0-9._-]{2,127}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function help() {
  console.log(`Validate an Osler plugin manifest before publishing.

Usage:
  node scripts/validate-plugin-manifest.mjs <manifest.json> [--index <index.json>] [--json]
  node scripts/validate-plugin-manifest.mjs --help

Examples:
  node scripts/validate-plugin-manifest.mjs plugins/sample/manifest.json --index plugins/sample/index.json
  npm run plugin:pack -- plugins/sample/manifest.json --index plugins/sample/index.json --manifest-url https://raw.githubusercontent.com/YOU/REPO/main/manifest.json

Read-only, offline. Exit 0 = valid, 1 = invalid, 2 = usage error.
See docs/plugins.md for the manifest and source-index schema.`);
}

function isRecord(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
function localized(v, where, errors) {
  if (!isRecord(v) || typeof v.en !== "string" || !v.en.trim() || typeof v.ar !== "string" || !v.ar.trim()) {
    errors.push(`${where} must carry non-empty en and ar text`);
    return false;
  }
  return true;
}
function optionalLocalized(v, where, errors) {
  if (v !== undefined) localized(v, where, errors);
}
function httpsUrl(v, where, errors) {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || v.length > 2048) { errors.push(`${where} must be an https URL`); return undefined; }
  try {
    const url = new URL(v);
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("not https");
    return url.toString();
  } catch { errors.push(`${where} must be an https URL`); return undefined; }
}
function hostDeclared(url, domains) {
  const host = new URL(url).hostname.toLowerCase();
  return domains.some((d) => d.startsWith("*.") ? host.endsWith(d.slice(1)) : host === d || host.endsWith(`.${d}`));
}
export function isGithubRawUrl(raw) {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.hostname === "raw.githubusercontent.com"
      && !url.username && !url.password
      && url.pathname.split("/").filter(Boolean).length >= 4;
  } catch { return false; }
}

export function validateManifest(m) {
  const errors = [];
  if (!isRecord(m)) return ["manifest must be a JSON object"];
  const id = typeof m.id === "string" ? m.id.trim().toLowerCase() : "";
  if (!ID_RE.test(id)) errors.push("manifest.id must be 3-128 chars of lowercase letters, digits, dot, dash or underscore");
  if (typeof m.version !== "string" || !VERSION_RE.test(m.version.trim())) errors.push("manifest.version must be semver (x.y.z)");
  if (m.apiVersion !== 1) errors.push("manifest.apiVersion must be 1");
  localized(m.name, "manifest.name", errors);
  localized(m.description, "manifest.description", errors);
  if (typeof m.author !== "string" || !m.author.trim()) errors.push("manifest.author is required");
  if (typeof m.license !== "string" || !m.license.trim()) errors.push("manifest.license is required");
  httpsUrl(m.homepage, "manifest.homepage", errors);
  httpsUrl(m.repository, "manifest.repository", errors);
  if (!TRUST.has(m.trust)) errors.push("manifest.trust must be one of first-party, reviewed, community");
  const permissions = [];
  if (!Array.isArray(m.permissions)) errors.push("manifest.permissions must be an array");
  else for (const p of m.permissions) {
    if (!PERMISSIONS.includes(p)) errors.push(`unknown permission: ${p}`);
    else if (DECLARED_ONLY_PERMISSIONS.includes(p)) errors.push(`permission ${p} is declared-only and cannot be requested yet`);
    else if (!permissions.includes(p)) permissions.push(p);
  }
  const domains = [];
  if (m.networkDomains !== undefined) {
    if (!Array.isArray(m.networkDomains) || m.networkDomains.length > 20) {
      errors.push("manifest.networkDomains must be an array of at most 20 domains");
    } else for (const d of m.networkDomains) {
      const clean = typeof d === "string" ? d.trim().toLowerCase() : "";
      // The one wildcard: official Notion library only (Worker parity).
      const notionWildcard = clean === "*.notion.site" && id === "osler.notion-library" && m.trust === "first-party";
      if (!DOMAIN_RE.test(clean) && !notionWildcard) errors.push(`invalid network domain: ${d}`);
      else if (!domains.includes(clean)) domains.push(clean);
    }
  }
  if (domains.length && !permissions.includes("network.declared")) {
    errors.push("manifest.networkDomains requires the network.declared permission");
  }
  if (!isRecord(m.offline) || !OFFLINE.has(m.offline.mode)) {
    errors.push("manifest.offline.mode must be online-only, cache, queue or crdt");
  }
  if (m.storageQuotaBytes !== undefined
    && (!Number.isSafeInteger(m.storageQuotaBytes) || m.storageQuotaBytes < 0 || m.storageQuotaBytes > 1024 * 1024)) {
    errors.push("manifest.storageQuotaBytes must be a whole number between 0 and 1048576");
  }
  const c = isRecord(m.contributes) ? m.contributes : {};
  const actions = [];
  if (c.actions !== undefined) {
    if (!Array.isArray(c.actions) || c.actions.length > 50) errors.push("contributes.actions must be an array of at most 50 actions");
    else c.actions.forEach((entry, i) => {
      if (!isRecord(entry)) { errors.push(`contributes.actions[${i}] must be an object`); return; }
      const actionId = typeof entry.id === "string" ? entry.id.trim() : "";
      if (!ID_RE.test(actionId)) errors.push(`contributes.actions[${i}].id is invalid`);
      if (!SLOTS.includes(entry.slot)) errors.push(`contributes.actions[${i}].slot is unknown`);
      const kind = ["page", "link", "webhook", "anki-export", "widget", "progress"].includes(entry.kind) ? entry.kind : null;
      if (!kind) errors.push(`contributes.actions[${i}].kind is unknown`);
      let target;
      if (kind === "link") target = httpsUrl(entry.target, `contributes.actions[${i}].target`, errors);
      else if (typeof entry.target === "string") target = entry.target.trim().slice(0, 2048);
      if ((kind === "page" || kind === "webhook") && !target) errors.push(`contributes.actions[${i}].target is required for kind ${kind}`);
      if (kind === "progress" && !["flag", "unflag", "dismiss", "undismiss", "review"].includes(target ?? "")) {
        errors.push(`contributes.actions[${i}].target must be flag, unflag, dismiss, undismiss or review for kind progress`);
      }
      if (kind === "widget") {
        const hostSlots = HOST_WIDGET_SLOTS;
        if (!Object.prototype.hasOwnProperty.call(hostSlots, target)) {
          errors.push(`contributes.actions[${i}].target must name a host widget (${Object.keys(hostSlots).join(", ")})`);
        } else if (!hostSlots[target].includes(entry.slot)) {
          errors.push(`contributes.actions[${i}] is the ${target} host widget and must use the ${hostSlots[target].join(" or ")} slot`);
        }
      }
      if (kind === "widget" && !id.startsWith("osler.")) {
        errors.push(`contributes.actions[${i}] is a widget; host widgets are reserved for official osler.* plugins`);
      }
      if (kind === "link" && target && !hostDeclared(target, domains)) {
        errors.push(`contributes.actions[${i}].target host ${new URL(target).hostname} is not a declared network domain`);
      }
      localized(entry.label, `contributes.actions[${i}].label`, errors);
      optionalLocalized(entry.description, `contributes.actions[${i}].description`, errors);
      actions.push({ id: actionId, kind, target, slot: entry.slot });
    });
  }
  const pages = [];
  if (c.pages !== undefined) {
    if (!Array.isArray(c.pages) || c.pages.length > 20) errors.push("contributes.pages must be an array of at most 20 pages");
    else c.pages.forEach((entry, i) => {
      if (!isRecord(entry)) { errors.push(`contributes.pages[${i}] must be an object`); return; }
      const pageId = typeof entry.id === "string" ? entry.id.trim() : "";
      if (!ID_RE.test(pageId)) errors.push(`contributes.pages[${i}].id is invalid`);
      const path = typeof entry.path === "string" ? entry.path.trim() : "";
      if (!/^[a-z0-9][a-z0-9/_-]{0,127}$/.test(path)) errors.push(`contributes.pages[${i}].path is invalid`);
      if (!Array.isArray(entry.blocks) || entry.blocks.length > 50) {
        errors.push(`contributes.pages[${i}].blocks must be an array of at most 50 blocks`);
      } else entry.blocks.forEach((block, j) => {
        if (!isRecord(block) || !["text", "link", "list"].includes(block.type)) {
          errors.push(`contributes.pages[${i}].blocks[${j}].type is unknown`); return;
        }
        optionalLocalized(block.title, `contributes.pages[${i}].blocks[${j}].title`, errors);
        optionalLocalized(block.body, `contributes.pages[${i}].blocks[${j}].body`, errors);
        const href = httpsUrl(block.href, `contributes.pages[${i}].blocks[${j}].href`, errors);
        if (href && !hostDeclared(href, domains)) {
          errors.push(`contributes.pages[${i}].blocks[${j}].href host ${new URL(href).hostname} is not a declared network domain`);
        }
        if (Array.isArray(block.items)) block.items.slice(0, 50).forEach((item, k) =>
          localized(item, `contributes.pages[${i}].blocks[${j}].items[${k}]`, errors));
      });
      localized(entry.label, `contributes.pages[${i}].label`, errors);
      optionalLocalized(entry.description, `contributes.pages[${i}].description`, errors);
      pages.push({ id: pageId, navigation: entry.navigation === true });
    });
  }
  if (new Set(actions.map((a) => a.id)).size !== actions.length) errors.push("contributes.actions must not repeat an id");
  if (new Set(pages.map((pg) => pg.id)).size !== pages.length) errors.push("contributes.pages must not repeat an id");
  for (const action of actions) {
    if (action.kind === "page" && action.target && !pages.some((pg) => pg.id === action.target)) {
      errors.push(`action ${action.id} targets unknown page ${action.target}`);
    }
  }
  const settings = [];
  if (c.settings !== undefined) {
    if (!Array.isArray(c.settings) || c.settings.length > 50) errors.push("contributes.settings must be an array of at most 50 fields");
    else c.settings.forEach((entry, i) => {
      if (!isRecord(entry)) { errors.push(`contributes.settings[${i}] must be an object`); return; }
      const key = typeof entry.key === "string" ? entry.key.trim() : "";
      if (!/^[a-zA-Z][a-zA-Z0-9._-]{0,127}$/.test(key)) errors.push(`contributes.settings[${i}].key is invalid`);
      const type = ["text", "number", "boolean", "select", "secret"].includes(entry.type) ? entry.type : null;
      if (!type) errors.push(`contributes.settings[${i}].type is unknown`);
      const labelText = `${isRecord(entry.label) ? `${entry.label.en ?? ""} ${entry.label.ar ?? ""}` : ""} ${isRecord(entry.description) ? `${entry.description.en ?? ""} ${entry.description.ar ?? ""}` : ""}`.toLowerCase();
      if (/password|passcode|one[- ]?time (code|password)|verification code|\botp\b|credit card|debit card|\bcvv\b|bank account|social security|\bssn\b|national id|كلمة المرور|رمز التحقق|بطاقة ائتمان|حساب بنكي|الرقم القومي/.test(labelText)) {
        errors.push(`contributes.settings[${i}] must not ask for passwords, one-time codes, or payment/ID credentials`);
      }
      if (type === "secret" && entry.default !== undefined) {
        errors.push(`contributes.settings[${i}] is a secret field and must not carry a default`);
      }
      if (type === "select") {
        const opts = Array.isArray(entry.options) ? entry.options.filter(isRecord) : [];
        const values = opts.map((o) => String(o.value ?? ""));
        if (!opts.length || values.some((v) => !v) || new Set(values).size !== values.length) {
          errors.push(`contributes.settings[${i}] select options must be non-empty with unique values`);
        }
        if (entry.default !== undefined && !values.includes(String(entry.default))) {
          errors.push(`contributes.settings[${i}].default must be one of its options`);
        }
      }

        const hasRange = entry.min !== undefined || entry.max !== undefined || entry.step !== undefined;
        if (hasRange && type !== "number") {
          errors.push(`contributes.settings[${i}] range (min/max/step) is only number settings`);
        }
        const rangeNum = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
        const min = rangeNum(entry.min);
        const max = rangeNum(entry.max);
        const step = rangeNum(entry.step);
        if (entry.min !== undefined && min === undefined) errors.push(`contributes.settings[${i}].min must be a finite number`);
        if (entry.max !== undefined && max === undefined) errors.push(`contributes.settings[${i}].max must be a finite number`);
        if (entry.step !== undefined && (step === undefined || step <= 0)) errors.push(`contributes.settings[${i}].step must be positive`);
        if (min !== undefined && max !== undefined && min > max) errors.push(`contributes.settings[${i}].min must not exceed max`);
        if (type === "number" && typeof entry.default === "number" &&
            ((min !== undefined && entry.default < min) || (max !== undefined && entry.default > max))) {
          errors.push(`contributes.settings[${i}].default must be within min/max`);
        }
        if (type === "number" && typeof entry.default === "number" && step !== undefined && step > 0) {
          const q = (entry.default - (min ?? 0)) / step;
          if (Math.abs(q - Math.round(q)) >= 1e-9) errors.push(`contributes.settings[${i}].default must align to step`);
        }
      localized(entry.label, `contributes.settings[${i}].label`, errors);
      optionalLocalized(entry.description, `contributes.settings[${i}].description`, errors);
      if (Array.isArray(entry.options)) entry.options.slice(0, 50).filter(isRecord).forEach((option, j) =>
        localized(option.label, `contributes.settings[${i}].options[${j}].label`, errors));
      settings.push({ key });
    });
  }
  const searchItems = Array.isArray(c.searchItems) ? c.searchItems : [];
  if (c.searchItems !== undefined && (!Array.isArray(c.searchItems) || searchItems.length > 10)) {
    errors.push("contributes.searchItems must be an array of at most 10 items");
  }
  searchItems.forEach((entry, i) => {
    if (!isRecord(entry)) { errors.push(`contributes.searchItems[${i}] must be an object`); return; }
    if (!ID_RE.test(typeof entry.id === "string" ? entry.id.trim() : "")) errors.push(`contributes.searchItems[${i}].id is invalid`);
    localized(entry.label, `contributes.searchItems[${i}].label`, errors);
    optionalLocalized(entry.description, `contributes.searchItems[${i}].description`, errors);
    const target = actions.find((a) => a.id === entry.actionId);
    if (!target) errors.push(`search item ${entry.id} references unknown action ${entry.actionId}`);
    else if (!["page", "link", "webhook", "progress"].includes(target.kind)) {
      errors.push(`search item ${entry.id} action ${entry.actionId} must be a page, link, webhook or progress action`);
    }
    if (entry.keywords !== undefined) {
      if (!isRecord(entry.keywords)) errors.push(`contributes.searchItems[${i}].keywords must be {en: [], ar: []}`);
      else for (const lang of ["en", "ar"]) {
        const list = entry.keywords[lang];
        if (list !== undefined && (!Array.isArray(list) || list.length > 10
          || list.some((k) => typeof k !== "string" || !k.trim() || k.trim().length > 64))) {
          errors.push(`contributes.searchItems[${i}].keywords.${lang} must be at most 10 short strings`);
        }
      }
    }
  });
  if (new Set(searchItems.map((i) => i?.id)).size !== searchItems.length) {
    errors.push("contributes.searchItems must not repeat an id");
  }
  const dashboardCards = Array.isArray(c.dashboardCards) ? c.dashboardCards : [];
  if (c.dashboardCards !== undefined && (!Array.isArray(c.dashboardCards) || dashboardCards.length > 1)) {
    errors.push("contributes.dashboardCards must be an array of at most 1 card");
  }
  dashboardCards.forEach((entry, i) => {
    if (!isRecord(entry)) { errors.push(`contributes.dashboardCards[${i}] must be an object`); return; }
    if (!ID_RE.test(typeof entry.id === "string" ? entry.id.trim() : "")) errors.push(`contributes.dashboardCards[${i}].id is invalid`);
    localized(entry.title, `contributes.dashboardCards[${i}].title`, errors);
    optionalLocalized(entry.body, `contributes.dashboardCards[${i}].body`, errors);
    if (entry.source !== undefined && entry.source !== "progress-summary") {
      errors.push(`contributes.dashboardCards[${i}].source is unknown`);
    }
    if (entry.actionId !== undefined) {
      const target = actions.find((a) => a.id === entry.actionId);
      if (!target) errors.push(`dashboard card ${entry.id} references unknown action ${entry.actionId}`);
      else if (!["page", "link", "webhook", "progress"].includes(target.kind)) {
        errors.push(`dashboard card ${entry.id} action ${entry.actionId} must be a page, link, webhook or progress action`);
      }
    }
  });
  const quizThemes = Array.isArray(c.quizThemes) ? c.quizThemes : [];
  if (c.quizThemes !== undefined && (!Array.isArray(c.quizThemes) || quizThemes.length > 5)) {
    errors.push("contributes.quizThemes must be an array of at most 5 themes");
  }
  const luminance = (t) => {
    const hr = (t.h * Math.PI) / 180;
    const a = t.c * Math.cos(hr); const b = t.c * Math.sin(hr);
    const l_ = t.l + 0.3963377774 * a + 0.2158037573 * b;
    const m_ = t.l - 0.1055613458 * a - 0.0638541728 * b;
    const s_ = t.l - 0.0894841775 * a - 1.291485548 * b;
    const [lc, mc, sc] = [l_ ** 3, m_ ** 3, s_ ** 3];
    const clamp = (v) => Math.min(1, Math.max(0, v));
    return 0.2126 * clamp(4.0767416621 * lc - 3.3077115913 * mc + 0.2309699292 * sc)
      + 0.7152 * clamp(-1.2684380046 * lc + 2.6097574011 * mc - 0.3413193965 * sc)
      + 0.0722 * clamp(-0.0041960863 * lc - 0.7034186147 * mc + 1.707614701 * sc);
  };
  const contrast = (a, b) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  quizThemes.forEach((entry, i) => {
    if (!isRecord(entry)) { errors.push(`contributes.quizThemes[${i}] must be an object`); return; }
    if (!ID_RE.test(typeof entry.id === "string" ? entry.id.trim() : "")) errors.push(`contributes.quizThemes[${i}].id is invalid`);
    localized(entry.label, `contributes.quizThemes[${i}].label`, errors);
    optionalLocalized(entry.description, `contributes.quizThemes[${i}].description`, errors);
    if (entry.base !== undefined && !["osler", "urworld"].includes(entry.base)) {
      errors.push(`contributes.quizThemes[${i}].base must be osler or urworld`);
    }
    const tokens = isRecord(entry.tokens) ? entry.tokens : {};
    const TOKEN_KEYS = ["background", "surface", "text", "mutedText", "accent", "border", "correct", "incorrect"];
    for (const key of Object.keys(tokens)) {
      if (!TOKEN_KEYS.includes(key)) errors.push(`contributes.quizThemes[${i}].tokens.${key} is unknown`);
    }
    const valid = {};
    for (const key of TOKEN_KEYS) {
      const v = tokens[key];
      if (v === undefined) continue;
      if (!isRecord(v) || typeof v.l !== "number" || !(v.l >= 0 && v.l <= 1)
        || typeof v.c !== "number" || !(v.c >= 0 && v.c <= 0.4)
        || typeof v.h !== "number" || !(v.h >= 0 && v.h <= 360)) {
        errors.push(`contributes.quizThemes[${i}].tokens.${key} must be numeric oklch {l:0-1, c:0-0.4, h:0-360}`);
      } else valid[key] = v;
    }
    if (valid.text && valid.background && contrast(valid.text, valid.background) < 4.5) {
      errors.push(`contributes.quizThemes[${i}] text/background contrast must be at least 4.5:1`);
    }
    if (valid.text && valid.surface && contrast(valid.text, valid.surface) < 4.5) {
      errors.push(`contributes.quizThemes[${i}] text/surface contrast must be at least 4.5:1`);
    }
    if (valid.accent && valid.background && contrast(valid.accent, valid.background) < 3) {
      errors.push(`contributes.quizThemes[${i}] accent/background contrast must be at least 3:1`);
    }
    // Worker parity: lone text/background, muted backdrop, accent vs
    // the pinned primary-foreground + surface, correct/incorrect vs
    // background + surface, and a clearly separated correct/incorrect.
    const DEFAULT_BACKGROUNDS = [{ l: 0.99, c: 0.005, h: 240 }, { l: 0.14, c: 0.018, h: 260 }];
    const DEFAULT_SURFACES = [{ l: 1, c: 0, h: 0 }, { l: 0.19, c: 0.022, h: 260 }];
    if (!!valid.text !== !!valid.background) {
      errors.push(`contributes.quizThemes[${i}] must declare text and background together (a lone token is illegible in one host mode)`);
    }
    if (valid.surface && !valid.text) {
      errors.push(`contributes.quizThemes[${i}] surface requires text (card text inherits the text token)`);
    }
    if (valid.mutedText && !valid.background && !valid.surface) {
      errors.push(`contributes.quizThemes[${i}] mutedText requires a declared background or surface`);
    }
    if (valid.mutedText && valid.background && contrast(valid.mutedText, valid.background) < 4.5) {
      errors.push(`contributes.quizThemes[${i}] mutedText/background contrast must be at least 4.5:1`);
    }
    if (valid.mutedText && valid.surface && contrast(valid.mutedText, valid.surface) < 4.5) {
      errors.push(`contributes.quizThemes[${i}] mutedText/surface contrast must be at least 4.5:1`);
    }
    const backdrops = valid.background ? [valid.background] : DEFAULT_BACKGROUNDS;
    const surfaces = valid.surface ? [valid.surface]
      : valid.background ? [DEFAULT_SURFACES[valid.background.l > 0.5 ? 0 : 1]] : DEFAULT_SURFACES;
    if (valid.accent && !valid.background && backdrops.some((bg) => contrast(valid.accent, bg) < 3)) {
      errors.push(`contributes.quizThemes[${i}] accent must contrast at least 3:1 with both host backgrounds, or declare background`);
    }
    if (valid.accent && contrast(valid.accent, { l: 0.99, c: 0, h: 0 }) < 4.5) {
      errors.push(`contributes.quizThemes[${i}] accent/primary-foreground contrast must be at least 4.5:1`);
    }
    if (valid.accent && surfaces.some((surface) => contrast(valid.accent, surface) < 3)) {
      errors.push(`contributes.quizThemes[${i}] accent/surface contrast must be at least 3:1`);
    }
    for (const key of ["correct", "incorrect"]) {
      if (valid[key] && backdrops.some((bg) => contrast(valid[key], bg) < 3)) {
        errors.push(`contributes.quizThemes[${i}] ${key} must contrast at least 3:1 with its background`);
      }
      if (valid[key] && surfaces.some((surface) => contrast(valid[key], surface) < 3)) {
        errors.push(`contributes.quizThemes[${i}] ${key}/surface contrast must be at least 3:1`);
      }
    }
    if (valid.correct && valid.incorrect) {
      const lab = (t) => {
        const hr = (t.h * Math.PI) / 180;
        return [t.l, t.c * Math.cos(hr), t.c * Math.sin(hr)];
      };
      const [cl, ca, cb] = lab(valid.correct);
      const [il, ia, ib] = lab(valid.incorrect);
      if (Math.hypot(cl - il, ca - ia, cb - ib) < 0.15) {
        errors.push(`contributes.quizThemes[${i}] correct and incorrect must be distinguishable colours`);
      }
    }
    const layout = isRecord(entry.layout) ? entry.layout : {};
    const layoutRules = {
      density: ["compact", "comfortable", "spacious"],
      choices: ["stacked", "grid"],
      width: ["narrow", "standard", "wide"],
      header: ["standard", "minimal", "prominent"],
      font: ["system", "serif", "sans", "mono"],
      radius: ["none", "small", "medium", "large"],
    };
    for (const [key, allowed] of Object.entries(layoutRules)) {
      if (layout[key] !== undefined && !allowed.includes(layout[key])) {
        errors.push(`contributes.quizThemes[${i}].layout.${key} must be one of ${allowed.join(", ")}`);
      }
    }
  });
  if (searchItems.length && !permissions.includes("ui.search")) errors.push("contributes.searchItems requires the ui.search permission");
  if (dashboardCards.length && !permissions.includes("ui.dashboard")) errors.push("contributes.dashboardCards requires the ui.dashboard permission");
  if (dashboardCards.some((card) => card?.source === "progress-summary") && !permissions.includes("progress.read")) {
    errors.push("a progress-summary dashboard card requires the progress.read permission");
  }
  if (quizThemes.length && !permissions.includes("ui.quizTheme")) errors.push("contributes.quizThemes requires the ui.quizTheme permission");
  if (pages.some((pg) => pg.navigation) && !permissions.includes("ui.navigation")) {
    errors.push("navigation pages require the ui.navigation permission");
  }
  if (pages.filter((pg) => pg.navigation).length > 1) {
    errors.push("contributes.pages may mark at most 1 page for navigation");
  }
  if (actions.filter((a) => a.slot === "context.menu").length > 3) {
    errors.push("contributes.actions may place at most 3 actions in the context menu");
  }
  if (actions.some((a) => a.slot === "context.menu") && !permissions.includes("ui.contextMenu")) {
    errors.push("context.menu actions require the ui.contextMenu permission");
  }
  for (const action of actions) {
    if (action.slot === "context.menu" && !["page", "link", "webhook", "progress", "widget"].includes(action.kind)) {
      errors.push(`action ${action.id} is in the context menu; only page, link, webhook, progress and host-widget actions can run there`);
    }
    if (action.kind === "progress" && !permissions.includes("progress.write")) {
      errors.push(`action ${action.id} writes progress and requires the progress.write permission`);
    }
  }
  // Contextual surfaces: own permission per slot, max 3 per slot,
  // progress only where a question is in context, export actions only
  // on question/flashcard (dedicated door, own consent).
  for (const [slot, permission] of Object.entries(ACTION_SURFACE_PERMISSIONS)) {
    const inSlot = actions.filter((a) => a.slot === slot);
    if (inSlot.length > 3) {
      errors.push(`contributes.actions may place at most 3 actions in ${slot}`);
    }
    // Export and host-widget kinds are exempt (dedicated official
    // doors; the drawing widget in notes.actions needs no consent).
    if (inSlot.some((a) => a.kind !== EXPORT_ACTION_KIND && a.kind !== "widget") && !permissions.includes(permission)) {
      errors.push(`${slot} actions require the ${permission} permission`);
    }
    for (const action of inSlot) {
      if (action.kind === "progress" && slot !== "question.actions") {
        errors.push(`action ${action.id} writes progress; progress actions run only from question.actions (or the context menu), where a question is in context`);
      }
      if (action.kind === EXPORT_ACTION_KIND && slot !== "question.actions" && slot !== "flashcard.actions") {
        errors.push(`action ${action.id} is an export action; it belongs in question.actions or flashcard.actions`);
      }
    }
  }
  const exportersRaw = Array.isArray(c.exporters) ? c.exporters : [];
  const exporters = [...new Set(exportersRaw.filter((e) => typeof e === "string" && ID_RE.test(e)))].slice(0, 20);
  if (c.exporters !== undefined && (!Array.isArray(c.exporters) || exporters.length !== c.exporters.length)) {
    errors.push("contributes.exporters must be an array of exporter ids");
  }
  const webhookEvents = [];
  if (c.webhookEvents !== undefined) {
    if (!Array.isArray(c.webhookEvents)) errors.push("contributes.webhookEvents must be an array");
    else for (const event of c.webhookEvents) {
      if (!EVENTS.includes(event)) errors.push(`unknown webhook event: ${event}`);
      else if (DECLARED_ONLY_EVENTS.includes(event)) errors.push(`webhook event ${event} is declared-only and never emits yet`);
      else if (!webhookEvents.includes(event)) webhookEvents.push(event);
    }
  }
  if (webhookEvents.length && !permissions.includes("webhooks.send")) errors.push("contributes.webhookEvents requires the webhooks.send permission");
  if (actions.length && !permissions.includes("ui.action")) errors.push("contributes.actions requires the ui.action permission");
  if (pages.length && !permissions.includes("ui.page")) errors.push("contributes.pages requires the ui.page permission");
  if (settings.length && !permissions.includes("plugin.settings")) errors.push("contributes.settings requires the plugin.settings permission");
  if (exporters.includes("anki") && !permissions.includes("export.anki")) errors.push("the anki exporter requires the export.anki permission");
  for (const exporter of exporters) if (exporter !== "anki") errors.push(`unknown exporter: ${exporter} (only "anki" exists)`);
  if (new Set(settings.map((f) => f.key)).size !== settings.length) errors.push("contributes.settings must not repeat a key");
  for (const action of actions) {
    if (action.kind === "webhook" && action.target && !webhookEvents.includes(action.target)) {
      errors.push(`action ${action.id} targets webhook event ${action.target} that contributes.webhookEvents does not declare`);
    }
    if (action.kind === "anki-export" && !permissions.includes("export.anki")) {
      errors.push(`action ${action.id} is an export action and requires the export permission`);
    }
  }
  return [...new Set(errors)].slice(0, 50);
}

export function validateIndex(index, manifest, manifestBytes) {
  const errors = [];
  if (!isRecord(index) || index.version !== 1 || !Array.isArray(index.plugins)) {
    return ["source index must be { version: 1, plugins: [...] }"];
  }
  if (index.plugins.length > 200) errors.push("source index lists too many plugins (max 200)");
  const ids = [];
  index.plugins.forEach((entry, i) => {
    if (!isRecord(entry)) { errors.push(`plugins[${i}] must be an object`); return; }
    const id = typeof entry.id === "string" ? entry.id.trim().toLowerCase() : "";
    const version = typeof entry.version === "string" ? entry.version.trim() : "";
    const manifestUrl = typeof entry.manifestUrl === "string" ? entry.manifestUrl.trim() : "";
    const sha256 = typeof entry.sha256 === "string" ? entry.sha256.trim().toLowerCase() : "";
    if (!ID_RE.test(id)) errors.push(`plugins[${i}].id is invalid`);
    if (id.startsWith("osler.")) errors.push(`plugins[${i}].id uses the reserved osler. namespace`);
    if (!VERSION_RE.test(version)) errors.push(`plugins[${i}].version must be semver`);
    if (!isGithubRawUrl(manifestUrl)) errors.push(`plugins[${i}].manifestUrl must be a GitHub raw URL`);
    if (!/^[0-9a-f]{64}$/.test(sha256)) errors.push(`plugins[${i}].sha256 must be a SHA-256 hex digest`);
    ids.push(id);
  });
  if (new Set(ids).size !== ids.length) errors.push("source index lists a plugin id twice");
  if (manifest && manifestBytes) {
    const entry = index.plugins.find((e) => isRecord(e) && String(e.id).trim().toLowerCase() === String(manifest.id).trim().toLowerCase());
    if (!entry) errors.push(`manifest ${manifest.id} is not listed in the index`);
    else {
      if (entry.version !== manifest.version) errors.push("index version does not match manifest version");
      const digest = createHash("sha256").update(manifestBytes).digest("hex");
      if (String(entry.sha256).toLowerCase() !== digest) errors.push(`index sha256 does not match manifest bytes (expected ${digest})`);
    }
  }
  return errors;
}

function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) { help(); return 0; }
  const json = argv.includes("--json");
  const indexAt = argv.indexOf("--index");
  const indexPath = indexAt >= 0 ? argv[indexAt + 1] : null;
  const positional = argv.filter((a, i) => !a.startsWith("--") && (indexAt < 0 || i !== indexAt + 1));
  if (positional.length !== 1 || (indexAt >= 0 && !indexPath)) {
    console.error("usage: validate-plugin-manifest.mjs <manifest.json> [--index <index.json>] [--json]");
    return 2;
  }
  let manifestBytes; let manifest;
  try {
    manifestBytes = readFileSync(positional[0]);
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch (error) {
    const errors = [`cannot read/parse manifest: ${error.message}`];
    console.log(json ? JSON.stringify({ ok: false, errors }) : errors.join("\n"));
    return 1;
  }
  let errors = validateManifest(manifest);
  if (indexPath) {
    try {
      const index = JSON.parse(readFileSync(indexPath, "utf8"));
      errors = errors.concat(validateIndex(index, manifest, manifestBytes));
    } catch (error) {
      errors.push(`cannot read/parse index: ${error.message}`);
    }
  }
  const ok = errors.length === 0;
  if (json) console.log(JSON.stringify({ ok, pluginId: manifest.id ?? null, version: manifest.version ?? null, errors }));
  else console.log(ok ? `OK ${manifest.id} ${manifest.version}` : errors.map((e) => `FAIL ${e}`).join("\n"));
  return ok ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = main(process.argv.slice(2));
}
