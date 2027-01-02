/**
 * The one write-side validator for the instance config document
 * (`_osler.config.json` in R2), shared by every door that can store it:
 * `PUT /v1/admin/config` (whole document, native manager + external
 * tooling), `PATCH /v1/admin/config` (the web panel's section patches,
 * validated on the merged document), and MCP `update_config`.
 *
 * Why one module: the doors had drifted. The admin PUT checked the
 * envelope (top-level allowlist, depth, contentOrder/folderIcons, the
 * ai/access/worker sections); MCP checked a subset and accepted an
 * ARRAY as the whole config; neither typed the public sections, so
 * `cloud.syncQbank: "yes"` saved cleanly and was reinterpreted by the
 * lenient readers, and a secret stored under `site` saved cleanly and
 * was one projection bug away from students. The read side stays
 * lenient (a stored document from before a check must keep booting the
 * instance — see `public-config.ts` for the projection that protects
 * students meanwhile); the write side refuses, where the admin who
 * typed it can fix it.
 *
 * What is refused:
 *   - a non-object document, an unknown top-level section, nesting
 *     deeper than the admin PUT always allowed;
 *   - a secret-named key anywhere (`apiKey`, `turnstileSecret`,
 *     `relay_token`, …). Secrets belong in the Worker environment
 *     (`wrangler secret put`), never in this document — it is read by
 *     admin tooling, backed up with the content, and projected to
 *     students. The two public names that merely sound secret
 *     (`turnstileSiteKey`, `studentKeyProviders`) are exempt;
 *   - `__proto__` / `constructor` / `prototype` keys, which a deep
 *     merge must never be asked to apply;
 *   - wrong-typed known fields in the public sections (a toggle that
 *     is not a boolean, a language that is not `en`/`ar`, a palette
 *     field that is not a string, …). Unknown fields inside a known
 *     section are left alone: the projection drops them, and refusing
 *     them would break forward-compatible tooling for no safety gain;
 *   - everything the section validators already refused (ai models,
 *     access mode, billing/cohorts/origins/engines, the AI gateway
 *     URL, the mail provider, contentOrder/folderIcons bounds).
 */

import { validateAccessConfig } from "./access";
import { validateAiConfig } from "./ai-policy";
import { isFolderIconName } from "./folder-icons";
import { isSecretConfigKey, PUBLIC_THEME_FIELDS } from "./public-config-fields";
import { validGatewayBaseUrl } from "./webhook-url";
import { validateInstanceConfig } from "./worker-plan";

export type ConfigRecord = Record<string, unknown>;

export function isConfigRecord(value: unknown): value is ConfigRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Top-level sections a stored document may carry. */
export const CONFIG_SECTION_KEYS = new Set([
  "site", "engines", "themes", "defaults", "cloud", "email", "wizard",
  "sync", "curriculum", "contentOrder", "folderIcons", "worker", "ai",
  "schemaVersion", "$schema", "$comment",
]);

/**
 * Sections a PATCH may name. `curriculum` has its own document and its
 * own endpoint (`/v1/admin/curriculum`); patching it here would either
 * resurrect the copy inside the config or silently do nothing, so it
 * refuses and says where it lives. `$schema`/`$comment` are file
 * annotations for the repo copy, not runtime state.
 */
export const CONFIG_PATCH_KEYS = new Set([
  "site", "engines", "themes", "defaults", "cloud", "email", "wizard",
  "sync", "contentOrder", "folderIcons", "worker", "ai", "schemaVersion",
]);

/** Public names that sound like secrets and are not. */
const PUBLIC_SECRET_NAMED_KEYS = new Set(["turnstileSiteKey", "studentKeyProviders"]);

const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const MAX_DEPTH = 16;
const MAX_ERRORS = 20;

export type ConfigVerdict =
  | { ok: true }
  | { ok: false; errors: string[]; code: string };

function depthOf(value: unknown, depth = 0): number {
  if (depth > MAX_DEPTH) return depth;
  const children = Array.isArray(value) ? value : isConfigRecord(value) ? Object.values(value) : null;
  if (!children) return depth;
  let max = depth;
  for (const child of children) max = Math.max(max, depthOf(child, depth + 1));
  return max;
}

/** Secret-named and prototype keys, at any depth, with their paths. */
function scanKeys(value: unknown, path: string, errors: string[]): void {
  if (errors.length >= MAX_ERRORS) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanKeys(item, `${path}[${index}]`, errors));
    return;
  }
  if (!isConfigRecord(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    const here = path ? `${path}.${key}` : key;
    if (PROTO_KEYS.has(key)) {
      errors.push(`${here}: this key name is not allowed in the config document`);
    } else if (isSecretConfigKey(key) && !PUBLIC_SECRET_NAMED_KEYS.has(key)) {
      errors.push(
        `${here}: secret-named keys are not stored in the config document; ` +
          "secrets belong in the Worker environment (wrangler secret put)",
      );
    }
    scanKeys(entry, here, errors);
    if (errors.length >= MAX_ERRORS) return;
  }
}

type Errors = string[];

function section(raw: ConfigRecord, name: string, errors: Errors): ConfigRecord | null {
  const value = raw[name];
  if (value === undefined || value === null) return null;
  if (!isConfigRecord(value)) {
    errors.push(`${name} must be an object`);
    return null;
  }
  return value;
}

function stringFields(where: string, record: ConfigRecord, fields: readonly string[], errors: Errors): void {
  for (const field of fields) {
    const value = record[field];
    if (value !== undefined && value !== null && typeof value !== "string") {
      errors.push(`${where}.${field} must be a string`);
    }
  }
}

function booleanFields(where: string, record: ConfigRecord, fields: readonly string[], errors: Errors): void {
  for (const field of fields) {
    const value = record[field];
    if (value !== undefined && value !== null && typeof value !== "boolean") {
      errors.push(`${where}.${field} must be true or false`);
    }
  }
}

function enumField(
  where: string,
  record: ConfigRecord,
  field: string,
  allowed: readonly string[],
  errors: Errors,
): void {
  const value = record[field];
  if (value !== undefined && value !== null && !(typeof value === "string" && allowed.includes(value))) {
    errors.push(`${where}.${field} must be one of ${allowed.join(", ")}`);
  }
}

/**
 * A site link field (`githubRepo`, `url`): empty means unset, anything
 * else must be an http(s) URL without credentials. These strings reach
 * an `<a href>` in every student's Settings, so a `javascript:` or
 * `data:text/html` spelling stored here — by a mistaken paste, an
 * imported config, or an MCP write — would execute in the reader's
 * session on click. Judged on the parsed URL, which is also how the
 * browser reads the href (tabs/newlines inside a scheme are stripped
 * by the URL parser, so `java\tscript:` parses as that scheme and
 * refuses here, not just the plain spelling).
 */
function siteLinkField(site: ConfigRecord, field: string, errors: Errors): void {
  const value = site[field];
  if (value === undefined || value === null || value === "") return;
  if (typeof value !== "string") return; // stringFields already named it
  let url: URL | null = null;
  try { url = new URL(value.trim()); } catch { /* refused below */ }
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
    errors.push(`site.${field} must be an http(s) URL without credentials, or empty`);
  }
}

/**
 * The support address reaches a `mailto:` href verbatim, so it must be
 * one plain address: a value carrying `?subject=`/`&cc=` would smuggle
 * mail headers into every student's mail client, and whitespace or a
 * second `@` is not an address the panel can mean. Empty means unset.
 */
function supportEmailField(site: ConfigRecord, errors: Errors): void {
  const value = site.supportEmail;
  if (value === undefined || value === null || value === "") return;
  if (typeof value !== "string") return; // stringFields already named it
  if (!/^[A-Za-z0-9.!#$%'*+\-/^_`{|}~]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(value.trim())) {
    errors.push("site.supportEmail must be a single email address, or empty");
  }
}

/**
 * `cloud.apiUrl` is where every student's client sends its session
 * bearer token, refresh token and login password, and where the
 * Google sign-in link points. It is a public field: the stored value
 * is projected to students in `GET /v1/config` and wins over the
 * build-baked one, so storing a new host here repoints the whole
 * instance without a rebuild. It therefore answers to the same rule
 * as the AI gateway bases (public https, no credentials, no
 * query/fragment — a query would ride into every constructed
 * `/v1/...` call), plus the two spellings that name no foreign host:
 * empty (cloud off) and the `same-origin` token (this Worker serves
 * the app too; matched as the client matches it, trimmed and
 * case-insensitively). Plain http is allowed only to loopback, for a
 * local self-host dev Worker; a LAN http backend is refused, as its
 * students' tokens would cross the network in cleartext anyway.
 */
function cloudApiUrlField(cloud: ConfigRecord, errors: Errors): void {
  const value = cloud.apiUrl;
  if (value === undefined || value === null) return;
  if (typeof value !== "string") return; // stringFields already named it
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "same-origin") return;
  let url: URL | null = null;
  try { url = new URL(trimmed); } catch { /* refused below */ }
  if (url && url.protocol === "http:" && !url.username && !url.password && !url.search && !url.hash) {
    const host = url.hostname.toLowerCase().replace(/\.+$/, "").replace(/^\[|\]$/g, "");
    if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return;
  }
  if (!validGatewayBaseUrl(trimmed).ok) {
    errors.push(
      "cloud.apiUrl must be empty, same-origin, a public https URL without credentials, " +
        "or an http loopback URL for local development",
    );
  }
}

/**
 * The public sections, typed. Only known fields are checked (see the
 * module header); `engines` is already covered whole by
 * `validateInstanceConfig`, including unknown engine ids.
 */
function validatePublicSections(raw: ConfigRecord, errors: Errors): void {
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== null && typeof raw.schemaVersion !== "number") {
    errors.push("schemaVersion must be a number");
  }
  stringFields("", raw, ["$schema", "$comment"], errors);

  const site = section(raw, "site", errors);
  if (site) {
    stringFields("site", site, ["name", "shortName", "tagline", "githubRepo", "organisation", "supportEmail", "url"], errors);
    siteLinkField(site, "githubRepo", errors);
    siteLinkField(site, "url", errors);
    supportEmailField(site, errors);
  }

  // `engines` shape/ids/enabled/label/singular are validateInstanceConfig's;
  // the two white-label fields it does not name are held here.
  const engines = section(raw, "engines", errors);
  if (engines) {
    for (const [id, entry] of Object.entries(engines)) {
      if (isConfigRecord(entry)) stringFields(`engines.${id}`, entry, ["color", "icon"], errors);
    }
  }

  const themes = section(raw, "themes", errors);
  if (themes) {
    stringFields("themes", themes, ["default"], errors);
    if (themes.custom !== undefined && themes.custom !== null) {
      if (!Array.isArray(themes.custom)) {
        errors.push("themes.custom must be an array of palettes");
      } else {
        themes.custom.forEach((palette, index) => {
          if (!isConfigRecord(palette)) {
            errors.push(`themes.custom[${index}] must be an object`);
            return;
          }
          stringFields(`themes.custom[${index}]`, palette, PUBLIC_THEME_FIELDS, errors);
          enumField(`themes.custom[${index}]`, palette, "variant", ["light", "dark"], errors);
        });
      }
    }
  }

  const defaults = section(raw, "defaults", errors);
  if (defaults) {
    const language = section(defaults, "language", errors);
    if (language) {
      enumField("defaults.language", language, "ui", ["en", "ar"], errors);
      enumField("defaults.language", language, "content", ["all", "en", "ar"], errors);
    }
    const ai = section(defaults, "ai", errors);
    if (ai) {
      stringFields("defaults.ai", ai, ["model", "gatewayUrl"], errors);
      enumField("defaults.ai", ai, "writtenGradeMode", ["decisions", "fast", "full"], errors);
      // Legacy keys with no reader (docs/feature-flags.md §1.3): a stored
      // document may still carry them; only their types are held.
      booleanFields("defaults.ai", ai, ["enabled"], errors);
      if (ai.temperature !== undefined && ai.temperature !== null && typeof ai.temperature !== "number") {
        errors.push("defaults.ai.temperature must be a number");
      }
    }
  }

  const cloud = section(raw, "cloud", errors);
  if (cloud) {
    booleanFields("cloud", cloud, ["enabled", "syncQbank", "syncFlashcards", "syncContent"], errors);
    stringFields("cloud", cloud, ["apiUrl", "turnstileSiteKey"], errors);
    cloudApiUrlField(cloud, errors);
    if (cloud.imageHosts !== undefined && cloud.imageHosts !== null) {
      if (!Array.isArray(cloud.imageHosts) || cloud.imageHosts.some((host) => typeof host !== "string")) {
        errors.push("cloud.imageHosts must be an array of host strings");
      }
    }
  }

  const email = section(raw, "email", errors);
  if (email) booleanFields("email", email, ["enabled"], errors);

  const wizard = section(raw, "wizard", errors);
  if (wizard) {
    booleanFields("wizard", wizard, ["completed"], errors);
    stringFields("wizard", wizard, ["completedAt"], errors);
    if (wizard.version !== undefined && wizard.version !== null && typeof wizard.version !== "number") {
      errors.push("wizard.version must be a number");
    }
  }

  // contentOrder / folderIcons: bounded maps, as the admin PUT always held.
  if (raw.contentOrder !== undefined && raw.contentOrder !== null) {
    if (!isConfigRecord(raw.contentOrder)) {
      errors.push("contentOrder must be an object mapping paths to ranks");
    } else {
      const entries = Object.entries(raw.contentOrder);
      if (entries.length > 2000) errors.push("contentOrder has too many entries");
      if (entries.some(([key, rank]) => key.length > 200 || typeof rank !== "number" || !Number.isFinite(rank))) {
        errors.push("contentOrder entries must map a path (max 200 characters) to a finite rank");
      }
    }
  }
  if (raw.folderIcons !== undefined && raw.folderIcons !== null) {
    if (!isConfigRecord(raw.folderIcons)) {
      errors.push("folderIcons must be an object mapping paths to icon names");
    } else {
      const entries = Object.entries(raw.folderIcons);
      if (entries.length > 2000) errors.push("folderIcons has too many entries");
      if (entries.some(([key, name]) => key.length > 200 || !isFolderIconName(name))) {
        errors.push("folderIcons entries must map a path (max 200 characters) to a known icon name");
      }
    }
  }
}

/**
 * Validate a whole config document before it is stored. `code` names
 * the first failing family, preserving the codes the admin PUT already
 * answered (`invalid_ai_config`, `invalid_access_config`,
 * `invalid_worker_config`, `invalid_gateway_url`); everything else is
 * `invalid_config`.
 */
export function validateConfigDocument(raw: unknown): ConfigVerdict {
  if (!isConfigRecord(raw)) {
    return { ok: false, errors: ["Config must be a JSON object"], code: "invalid_config" };
  }
  const errors: Errors = [];
  for (const key of Object.keys(raw)) {
    if (!CONFIG_SECTION_KEYS.has(key)) errors.push(`Unknown config section: ${key}`);
  }
  if (depthOf(raw) > MAX_DEPTH) errors.push("Config is too deeply nested");
  scanKeys(raw, "", errors);
  validatePublicSections(raw, errors);
  if (errors.length) return { ok: false, errors: errors.slice(0, MAX_ERRORS), code: "invalid_config" };

  if (raw.ai !== undefined) {
    const verdict = validateAiConfig(raw.ai);
    if (!verdict.ok) return { ok: false, errors: verdict.errors, code: "invalid_ai_config" };
  }
  const accessVerdict = validateAccessConfig((raw.worker as ConfigRecord | undefined)?.access);
  if (!accessVerdict.ok) return { ok: false, errors: accessVerdict.errors, code: "invalid_access_config" };

  const instanceVerdict = validateInstanceConfig(raw);
  if (!instanceVerdict.ok) return { ok: false, errors: instanceVerdict.errors, code: "invalid_worker_config" };

  // worker.ai.gatewayUrl is where student/instance keys are sent on every
  // proxied AI call. Refuse a private or credential-carrying base here,
  // at the write, not in front of a student at call time.
  const workerAi = isConfigRecord(raw.worker) ? raw.worker.ai : undefined;
  const gatewayUrl = isConfigRecord(workerAi) ? workerAi.gatewayUrl : undefined;
  if (gatewayUrl !== undefined && gatewayUrl !== null && gatewayUrl !== "") {
    if (typeof gatewayUrl !== "string" || !validGatewayBaseUrl(gatewayUrl.trim()).ok) {
      return {
        ok: false,
        errors: ["Invalid worker.ai.gatewayUrl: use a public https URL without credentials"],
        code: "invalid_gateway_url",
      };
    }
  }

  // defaults.ai.gatewayUrl is the same key-routing field one door over:
  // the browser-direct Gemini base every student's own key is sent to
  // (gemini-url.ts). It was only type-checked, so a private, plain-http,
  // credential-carrying or query-smuggling base saved cleanly here
  // while its worker twin refused — the two spellings of one
  // destination must answer to the one rule.
  const defaultsAi = isConfigRecord(raw.defaults) ? raw.defaults.ai : undefined;
  const defaultsGatewayUrl = isConfigRecord(defaultsAi) ? defaultsAi.gatewayUrl : undefined;
  if (defaultsGatewayUrl !== undefined && defaultsGatewayUrl !== null && defaultsGatewayUrl !== "") {
    if (typeof defaultsGatewayUrl !== "string" || !validGatewayBaseUrl(defaultsGatewayUrl.trim()).ok) {
      return {
        ok: false,
        errors: ["Invalid defaults.ai.gatewayUrl: use a public https URL without credentials"],
        code: "invalid_gateway_url",
      };
    }
  }

  // worker.email.provider selects the delivery provider. A typo used to be
  // silently read as "unset", so mail went out through a different provider
  // (and From address) than the operator picked, with no error anywhere.
  const workerEmail = isConfigRecord(raw.worker) ? raw.worker.email : undefined;
  if (workerEmail !== undefined) {
    const provider = isConfigRecord(workerEmail) ? workerEmail.provider : workerEmail;
    if (
      provider !== undefined && provider !== null && provider !== "" &&
      !(typeof provider === "string" && ["cloudflare", "binding", "relay", "resend"].includes(provider.trim().toLowerCase()))
    ) {
      return {
        ok: false,
        errors: ["Invalid worker.email.provider: use cloudflare, binding, relay or resend"],
        code: "invalid_config",
      };
    }
  }

  return { ok: true };
}

/** Validate the envelope of a PATCH body before it is merged. */
export function validateConfigPatch(patch: unknown): ConfigVerdict {
  if (!isConfigRecord(patch) || Object.keys(patch).length === 0) {
    return {
      ok: false,
      errors: ["Body must be { patch: { <section>: { … } } } with at least one section"],
      code: "invalid_config",
    };
  }
  const errors: Errors = [];
  for (const key of Object.keys(patch)) {
    if (key === "curriculum") {
      errors.push("curriculum has its own document; edit it through PUT /v1/admin/curriculum");
    } else if (!CONFIG_PATCH_KEYS.has(key)) {
      errors.push(`Unknown config section: ${key}`);
    }
  }
  if (depthOf(patch) > MAX_DEPTH) errors.push("Config patch is too deeply nested");
  scanKeys(patch, "", errors);
  return errors.length
    ? { ok: false, errors: errors.slice(0, MAX_ERRORS), code: "invalid_config" }
    : { ok: true };
}

/**
 * Deep-merge a section patch onto the current document: records merge
 * key by key, `null` deletes a key (clearing a label back to its
 * default), and arrays/scalars replace outright (a provider list or a
 * palette set is one value, not a mergeable map). Neither input is
 * mutated. Callers validate the patch envelope first
 * (`validateConfigPatch`) and the merged document after
 * (`validateConfigDocument`), so a patch that would store a wrong
 * type refuses whole and nothing is written.
 */
export function applyConfigPatch(current: ConfigRecord, patch: ConfigRecord): ConfigRecord {
  const merge = (base: unknown, delta: unknown): unknown => {
    if (isConfigRecord(base) && isConfigRecord(delta)) {
      const out: ConfigRecord = { ...base };
      for (const [key, value] of Object.entries(delta)) {
        if (value === null) delete out[key];
        else out[key] = merge(out[key], value);
      }
      return out;
    }
    return delta;
  };
  return merge(current, patch) as ConfigRecord;
}

/** Top-level sections whose stored value differs between two documents. */
export function changedConfigKeys(before: ConfigRecord, after: ConfigRecord): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter(
    (key) => JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null),
  );
}

/** One key-routing change between two config documents: a field that
 *  decides WHICH HOST a stored AI key (instance or student) is sent to,
 *  or which provider/model a feature's key is spent on. `host` entries
 *  carry origin-level before/after (never a full URL: a path or query
 *  is not what exfiltrates a key, and the approval summary/audit row
 *  must stay readable); the rest carry the provider/model ids. */
export interface SensitiveConfigChange {
  label: string;
  before: string | null;
  after: string | null;
  host: boolean;
}

function originOf(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    return new URL(value.trim()).origin;
  } catch {
    // An unparseable stored value still names a destination the reader
    // may act on; show it bounded rather than dropping the change.
    return value.trim().slice(0, 80);
  }
}

function nested(config: ConfigRecord, ...path: string[]): unknown {
  let current: unknown = config;
  for (const key of path) {
    if (!isConfigRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

function stringListOf(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((entry): entry is string => typeof entry === "string");
}

/**
 * The key-routing diff between the stored config and a proposed one,
 * for the human-approval summary, the audit row and the assistant
 * preview. A system-scoped MCP token could previously repoint
 * `ai.customProviders.<id>.baseUrl` (or a gatewayUrl) at an attacker
 * host and the stored instance/student keys for that provider id
 * would be sent there on the next AI call — no approval, and the
 * audit row named only the changed section. These are the fields
 * whose change moves a key or a session; everything else in the
 * document is ordinary configuration.
 */
export function sensitiveConfigChanges(
  before: ConfigRecord,
  after: ConfigRecord,
): SensitiveConfigChange[] {
  const out: SensitiveConfigChange[] = [];
  const push = (label: string, b: string | null, a: string | null, host: boolean) => {
    if (b !== a) out.push({ label, before: b, after: a, host });
  };

  // Custom providers, matched by id: adding one can claim a key stored
  // under that id before the provider existed, removing/repointing one
  // moves every key stored under it.
  const providersOf = (config: ConfigRecord): Map<string, string | null> => {
    const map = new Map<string, string | null>();
    const list = nested(config, "ai", "customProviders");
    if (Array.isArray(list)) {
      for (const entry of list) {
        if (isConfigRecord(entry) && typeof entry.id === "string" && entry.id.trim()) {
          map.set(entry.id.trim(), originOf(entry.baseUrl));
        }
      }
    }
    return map;
  };
  const beforeProviders = providersOf(before);
  const afterProviders = providersOf(after);
  for (const id of [...new Set([...beforeProviders.keys(), ...afterProviders.keys()])].sort()) {
    push(
      `ai.customProviders.${id}.baseUrl`,
      beforeProviders.get(id) ?? null,
      afterProviders.get(id) ?? null,
      true,
    );
  }

  // The Gemini gateway bases: student (and admin) Gemini keys ride to
  // whichever host these name, browser-direct and proxied alike.
  push("worker.ai.gatewayUrl", originOf(nested(before, "worker", "ai", "gatewayUrl")), originOf(nested(after, "worker", "ai", "gatewayUrl")), true);
  push("defaults.ai.gatewayUrl", originOf(nested(before, "defaults", "ai", "gatewayUrl")), originOf(nested(after, "defaults", "ai", "gatewayUrl")), true);

  // The cloud API base: every student's session/refresh token and
  // login password ride to whichever host this names, and the stored
  // value wins over the build-baked one in the public projection.
  // `originOf` shows the `same-origin` token as itself (it does not
  // parse as a URL), so leaving same-origin hosting for a named host
  // reads as the host change it is.
  push("cloud.apiUrl", originOf(nested(before, "cloud", "apiUrl")), originOf(nested(after, "cloud", "apiUrl")), true);

  // The Cloudflare AI Gateway identity: provider keys are presented to
  // this account's gateway, so reassigning it re-homes every key.
  const gatewayOf = (config: ConfigRecord): string | null => {
    const gateway = nested(config, "ai", "gateway");
    if (!isConfigRecord(gateway)) return null;
    const account = typeof gateway.accountId === "string" ? gateway.accountId.trim() : "";
    const id = typeof gateway.id === "string" ? gateway.id.trim() : "";
    return account || id ? `${account}/${id}` : null;
  };
  push("ai.gateway", gatewayOf(before), gatewayOf(after), true);

  // Provider lists and feature model assignments: which provider's key
  // a call spends, and whose key a student may attach.
  for (const field of ["providers", "studentKeyProviders"] as const) {
    const b = stringListOf(nested(before, "ai", field));
    const a = stringListOf(nested(after, "ai", field));
    push(`ai.${field}`, b?.join(",") ?? null, a?.join(",") ?? null, false);
  }
  const featuresOf = (config: ConfigRecord): ConfigRecord => {
    const features = nested(config, "ai", "features");
    return isConfigRecord(features) ? features : {};
  };
  const beforeFeatures = featuresOf(before);
  const afterFeatures = featuresOf(after);
  for (const name of [...new Set([...Object.keys(beforeFeatures), ...Object.keys(afterFeatures)])].sort()) {
    const modelOf = (features: ConfigRecord): string | null => {
      const feature = features[name];
      if (!isConfigRecord(feature)) return null;
      const model = typeof feature.model === "string" && feature.model.trim() ? feature.model.trim() : null;
      const fallback = stringListOf(feature.fallback);
      return model || fallback?.length ? [model ?? "?", ...(fallback ?? [])].join(" → ") : null;
    };
    push(`ai.features.${name}.model`, modelOf(beforeFeatures), modelOf(afterFeatures), false);
  }
  const voiceModelOf = (config: ConfigRecord): string | null => {
    const model = nested(config, "ai", "voice", "model");
    return typeof model === "string" && model.trim() ? model.trim() : null;
  };
  push("ai.voice.model", voiceModelOf(before), voiceModelOf(after), false);

  return out;
}

/** One sensitive change as a summary line: `label: old → new`, with an
 *  absent side spelled out so an addition never reads as a no-op. */
export function formatSensitiveConfigChange(change: SensitiveConfigChange): string {
  return `${change.label}: ${change.before ?? "(unset)"} → ${change.after ?? "(unset)"}`;
}
