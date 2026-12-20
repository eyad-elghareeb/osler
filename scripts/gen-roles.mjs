#!/usr/bin/env node
/**
 * Generate the role list for the surfaces that cannot import the Worker's.
 *
 * The Worker declares the role set once (cloudflare/worker/src/roles.ts) and
 * every Worker gate imports it. The Next client and the Rust desktop crate
 * cannot import a Worker module, so each gets a generated copy:
 *
 *   src/lib/osler/roles.generated.ts        (client, data only)
 *   crates/osler-core/src/roles_generated.rs (desktop, data only)
 *
 * Only the data is generated. The predicates that read it are hand-written on
 * each side, because they differ: the client wants `isStaff` for nav gating,
 * the crate wants a membership test for a role that arrived in a form field.
 *
 *   npm run gen:roles      rewrite both files
 *   npm run audit:roles    fail if either has drifted (also run by prebuild)
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");

export const SOURCE = join(root, "cloudflare/worker/src/roles.ts");
export const TS_OUT = join(root, "src/lib/osler/roles.generated.ts");
export const RS_OUT = join(root, "crates/osler-core/src/roles_generated.rs");

/** Pull one `export const NAME = [...] as const;` list out of the source. */
export function listFrom(source, name) {
  const m = source.match(new RegExp(`export const ${name} = \\[([^\\]]*)\\] as const;`));
  if (!m) throw new Error(`roles.ts: no \`export const ${name} = [...] as const;\``);
  const ids = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  if (!ids.length) throw new Error(`roles.ts: ${name} is empty`);
  return ids;
}

/** The role set, as both generated files must spell it. Throws when the source
 *  is not a set a role list can be: a duplicate, a name that is not an
 *  identifier, or a namespace role that is not also a role. */
export function readRoles() {
  const source = readFileSync(SOURCE, "utf8");
  const roles = listFrom(source, "ROLES");
  const namespace = listFrom(source, "ADMIN_NAMESPACE_ROLES");
  for (const id of [...roles, ...namespace]) {
    if (!/^[a-z][a-z0-9_]*$/.test(id)) throw new Error(`roles.ts: "${id}" is not a role id (lowercase letters, digits, underscore)`);
  }
  if (new Set(roles).size !== roles.length) throw new Error("roles.ts: ROLES has a duplicate");
  if (new Set(namespace).size !== namespace.length) throw new Error("roles.ts: ADMIN_NAMESPACE_ROLES has a duplicate");
  for (const id of namespace) {
    if (!roles.includes(id)) throw new Error(`roles.ts: ADMIN_NAMESPACE_ROLES names "${id}", which is not in ROLES`);
  }
  return { roles, namespace };
}

const quoted = (ids) => ids.map((id) => JSON.stringify(id)).join(", ");

export function renderTs({ roles, namespace }) {
  return `// GENERATED FILE — do not edit by hand.
//
// Source of truth: cloudflare/worker/src/roles.ts, the Worker's own role set.
// Regenerate with \`npm run gen:roles\`; \`npm run audit:roles\` fails when this
// file and the Worker's list disagree.
//
// Data only. The predicates that read it live in ./roles.ts, because the
// client asks a different question of the same list than the Worker does.

/** Every role a user may hold, lowest privilege first. */
export const ROLES = [${quoted(roles)}] as const;
export type Role = (typeof ROLES)[number];

/** The admin namespace: roles that read across the whole instance. */
export const ADMIN_NAMESPACE_ROLES = [${quoted(namespace)}] as const;
`;
}

export function renderRs({ roles, namespace }) {
  return `// GENERATED FILE — do not edit by hand.
//
// Source of truth: cloudflare/worker/src/roles.ts, the Worker's own role set.
// Regenerate with \`npm run gen:roles\`; \`npm run audit:roles\` fails when this
// file and the Worker's list disagree.
//
// Data only. \`roles.rs\` holds the predicates and the sentences.

/// Every role a \`users.role\` value may hold, lowest privilege first.
pub const ROLES: &[&str] = &[${roles.map((id) => `"${id}"`).join(", ")}];

/// The admin namespace: roles that read across the whole instance.
pub const ADMIN_NAMESPACE_ROLES: &[&str] = &[${namespace.map((id) => `"${id}"`).join(", ")}];
`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const data = readRoles();
  writeFileSync(TS_OUT, renderTs(data));
  writeFileSync(RS_OUT, renderRs(data));
  console.log(`gen:roles — wrote ${data.roles.join(", ")} (namespace: ${data.namespace.join(", ")})`);
}
