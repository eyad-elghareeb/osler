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

import { PUBLIC_CONFIG_FIELDS, type PublicConfigSpec } from "./public-config-fields";

type Rec = Record<string, unknown>;

/** The allowlist, re-exported so tests and audits read the same object the
 *  projection does. */
export { PUBLIC_CONFIG_FIELDS };
export type { PublicConfigSpec };

function isRecord(value: unknown): value is Rec {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Copy `keys` that exist on `source`; drop everything else. */
function pick(source: Rec, keys: readonly string[]): Rec {
  const out: Rec = {};
  for (const key of keys) {
    if (key in source) out[key] = source[key];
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
    if (key in config) out[key] = config[key];
  }
  for (const key of spec.passthrough) {
    if (key in config) out[key] = config[key];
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

    out[name] = pick(value, section.fields);
  }

  return out;
}
