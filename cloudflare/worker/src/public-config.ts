/**
 * The public view of the instance config.
 *
 * `/v1/config` answers without authentication, because the app cannot boot
 * without it: the site identity, the engine toggles, the theme palettes, the
 * default options, the API URL and the teaching plan all have to reach a
 * student who has not signed in yet.
 *
 * The document they come from is not that document. `_osler.config.json` in R2
 * is the admin config: it carries `worker` (the plan flag, the cohort map, the
 * billing catalogue, the cache switches, the guest epoch) and it will carry
 * whatever the next feature needs an operator to set. Serving it verbatim made
 * every one of those keys public by accident — the old filter was a denylist,
 * so a new privileged key leaked the day it was added. The deployed instance
 * published `worker.paidPlan` this way.
 *
 * So the filter is an ALLOWLIST, and it is one file for both runtimes: the
 * Worker answers `/v1/config` with it, and `next.config.ts` bakes the same
 * projection into the frontend bundle (`NEXT_PUBLIC_OSLER_CONFIG`) before
 * `scripts/strip-public-config.mjs` deletes the raw config from `out/`. A key
 * that is not in `public-config-fields.json` is published by neither.
 *
 * Two rules this file keeps:
 *   - It never mutates its input. The same object is cached in the isolate and
 *     read by the admin routes; stripping a key in place would take it out of
 *     the operator's own screen.
 *   - It never invents values. A field absent from the document stays absent,
 *     so the client's `DEFAULT_CONFIG` fallback still applies.
 */

import { PUBLIC_CONFIG_FIELDS, PUBLIC_THEME_FIELDS, isSecretConfigKey, type PublicConfigSpec } from "./public-config-fields";

type Rec = Record<string, unknown>;

/** The allowlist, re-exported so tests and audits read the same object the
 *  projection does. */
export { PUBLIC_CONFIG_FIELDS };
export type { PublicConfigSpec };

function isRecord(value: unknown): value is Rec {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Copy `keys` that exist on `source`; drop everything else.
 *
 * Scalar values only. Every field the allowlist names is a string, a
 * number, a boolean or null in the schema, so an object or array under
 * one is never a value the client can render — it is a place a secret
 * could hide (`site.name = { apiKey: … }` published verbatim before
 * this check, baked into the bundle and answered by /v1/config). The
 * two structured exceptions are handled by their own projectors below:
 * `themes.custom` (palette entries) and the passthrough sections.
 */
function pick(source: Rec, keys: readonly string[]): Rec {
  const out: Rec = {};
  for (const key of keys) {
    const value = source[key];
    if (key in source && (value === null || ["string", "number", "boolean"].includes(typeof value))) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * A passthrough section, scrubbed: the curriculum is a public teaching
 * plan and `contentOrder` a rank map, but both are copied whole, so a
 * secret-named key at any depth (`courses[0].api_token`) used to ride
 * along. Drop those keys recursively; everything else is the client's
 * to render. `contentOrder` is stricter still — a rank is a finite
 * number, and anything else under a path is dropped, not published.
 */
function scrubPassthrough(name: string, value: unknown): unknown {
  if (name === "contentOrder") {
    if (!isRecord(value)) return undefined;
    const out: Rec = {};
    for (const [key, rank] of Object.entries(value)) {
      if (typeof rank === "number" && Number.isFinite(rank)) out[key] = rank;
    }
    return out;
  }
  if (Array.isArray(value)) return value.map((item) => scrubPassthrough(name, item));
  if (isRecord(value)) {
    const out: Rec = {};
    for (const [key, entry] of Object.entries(value)) {
      if (!isSecretConfigKey(key)) out[key] = scrubPassthrough(name, entry);
    }
    return out;
  }
  return value;
}

/** `themes.custom`: palette entries reduced to the known palette fields. */
function projectThemes(value: Rec, fields: string[]): Rec {
  const out = pick(value, fields.filter((field) => field !== "custom"));
  if (Array.isArray(value.custom)) {
    out.custom = value.custom.filter(isRecord).map((entry) => pick(entry, PUBLIC_THEME_FIELDS));
  }
  return out;
}

/**
 * Project the admin config onto the public schema in
 * `public-config-fields.json`.
 *
 * Public, and why: `site` (the name and links the page renders), `engines`
 * (which surfaces exist, and their labels/colours/icons), `themes` (the
 * palettes the client injects as CSS), `defaults` (first-run options),
 * `cloud` (the API URL and the Turnstile SITE key — both needed before
 * sign-in; the matching secret never leaves the Worker env), `email.enabled`,
 * `curriculum` (the teaching plan students import) and `contentOrder` (the
 * folder ordering the hubs render).
 *
 * Everything else — `worker`, `wizard`, `$schema`, `$comment`, and any section
 * added later — is dropped by omission.
 */
export function publicConfig(config: unknown): Rec | null {
  if (!isRecord(config)) return null;
  const spec = PUBLIC_CONFIG_FIELDS;
  const out: Rec = {};

  for (const key of spec.scalar) {
    const value = config[key];
    if (key in config && (value === null || ["string", "number", "boolean"].includes(typeof value))) {
      out[key] = value;
    }
  }
  for (const key of spec.passthrough) {
    if (key in config) {
      const scrubbed = scrubPassthrough(key, config[key]);
      if (scrubbed !== undefined) out[key] = scrubbed;
    }
  }

  for (const [name, section] of Object.entries(spec.sections)) {
    const value = config[name];
    if (!isRecord(value)) continue;

    if (section.kind === "engines") {
      const engines: Rec = {};
      for (const id of spec.engineIds) {
        const entry = value[id];
        if (isRecord(entry)) engines[id] = pick(entry, section.fields);
      }
      out[name] = engines;
      continue;
    }

    if (section.nested) {
      const sectionOut: Rec = pick(value, section.fields);
      for (const [sub, subFields] of Object.entries(section.nested)) {
        const subValue = value[sub];
        if (isRecord(subValue)) sectionOut[sub] = pick(subValue, subFields);
      }
      if (section.arrays) {
        for (const [path, itemFields] of Object.entries(section.arrays)) {
          const parts = path.split(".");
          let source: unknown = value;
          for (const part of parts) source = isRecord(source) ? source[part] : undefined;
          if (!Array.isArray(source)) continue;
          const items = source.filter(isRecord).map((item) => pick(item, itemFields));
          let target: Rec = sectionOut;
          for (const part of parts.slice(0, -1)) {
            const next = target[part];
            target = isRecord(next) ? next : (target[part] = {});
          }
          target[parts[parts.length - 1]] = items;
        }
      }
      out[name] = sectionOut;
      continue;
    }

    out[name] = name === "themes" ? projectThemes(value, section.fields) : pick(value, section.fields);
  }

  return out;
}
