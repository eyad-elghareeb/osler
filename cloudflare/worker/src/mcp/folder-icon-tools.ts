/**
 * Folder-icon MCP tools.
 *
 * The curated icon set is a product vocabulary, not a paint bucket: an agent
 * can choose from it, read what each choice means, and clear a choice — it
 * cannot invent a shape or upload one. That is deliberate (the admin asked for
 * a set, reachable by the AI through the MCP, not for uploads), and it is what
 * keeps every instance's folder grid readable.
 *
 * Both tools write through the same `_osler.config.json` `folderIcons` map the
 * Content Studio writes, then rebuild the affected category's manifest — the
 * manifest node's `icon` is what the student app renders, so a config write
 * alone would change nothing on a student's screen.
 */
import { BACKFILL_CATEGORIES } from "../backfill-scope";
import { FOLDER_ICONS, FOLDER_ICON_GROUPS, isFolderIconName } from "../folder-icons";
import { ToolError } from "./errors";
import { approvalFingerprint, requireHumanApproval } from "./approval-gate";
import { parseBooleanFlag } from "../core";
// Type-only: the registry that owns these types imports this module back, so a
// value import here is a cycle (and was a live import-time crash).
import type { McpCtx, ToolDef } from "./tools";

const str = (description: string) => ({ type: "string", description });

/** The same category prefixes the studio and the manifest builders use. */
const CATEGORIES: readonly string[] = BACKFILL_CATEGORIES;

/** A folder path inside a category: no leading slash, no `..`, no empty segments. */
function normalizeFolderPath(raw: unknown): string {
  // "" is the one spelling of the category root: path: null used to
  // widen to it and write the root icon answering ok.
  if (raw === "") return "";
  if (typeof raw !== "string") throw new ToolError("path must be a string (\"\" for the category root)");
  const clean = raw.trim().replace(/^\/+|\/+$/g, "");
  if (clean.length > 200) throw new ToolError("path is too long (max 200 characters)");
  if (clean.split("/").some((seg) => !seg || seg === "." || seg === "..")) {
    throw new ToolError("path must be a folder path inside the category, e.g. \"cardiology/acute-coronary\"");
  }
  return clean;
}

function requireAdmin(ctx: McpCtx, actionName: string) {
  if (ctx.scope !== "admin") {
    throw new ToolError(
      `${actionName} requires an API token with 'admin' privilege (current scope: '${ctx.scope}'). Folder icons are instance config.`,
    );
  }
}

function requireStaff(ctx: McpCtx, actionName: string) {
  if (ctx.scope !== "admin" && ctx.scope !== "content_admin") {
    throw new ToolError(
      `${actionName} requires an API token with 'admin' or 'content_admin' privilege (current scope: '${ctx.scope}').`,
    );
  }
}

async function readConfig(ctx: McpCtx): Promise<Record<string, any>> {
  if (ctx.getConfig) {
    const cfg = await ctx.getConfig();
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new ToolError("The instance config is unreadable");
    return cfg as Record<string, any>;
  }
  const raw = await ctx.r2Get("_osler.config.json");
  if (!raw) throw new ToolError("Config file not found in storage");
  try {
    return JSON.parse(raw) as Record<string, any>;
  } catch {
    throw new ToolError("The instance config is not valid JSON");
  }
}

async function writeConfig(ctx: McpCtx, config: Record<string, any>): Promise<void> {
  if (ctx.putConfig) return ctx.putConfig(config);
  await ctx.r2Put("_osler.config.json", JSON.stringify(config, null, 2), "application/json");
}

/** The stored icon map, defensively read: only curated ids count. */
function iconMap(config: Record<string, any>): Record<string, string> {
  const map = config?.folderIcons;
  if (!map || typeof map !== "object" || Array.isArray(map)) return {};
  return Object.fromEntries(
    Object.entries(map).filter(([key, name]) => key.length <= 200 && isFolderIconName(name)),
  ) as Record<string, string>;
}

export const FOLDER_ICON_TOOLS: ToolDef[] = [
  {
    name: "list_folder_icons",
    description:
      "The curated folder icons an admin can assign, with what each one means, plus the icons already assigned. " +
      "An icon is chosen by NAME (`heart-pulse`, `pill`, `graduation-cap`), never by number, so pick the entry whose `useFor` matches the folder's subject. " +
      "The set is fixed: if no entry fits a folder, report that instead of improvising — the set is extended in code, not per instance. " +
      "Names are the API: `set_folder_icon` accepts exactly these strings.",
    scopes: ["admin", "content_admin"],
    inputSchema: {
      type: "object",
      properties: {
        includeAssignments: {
          type: "boolean",
          description: "Default true. Include the current folder → icon assignments from the instance config.",
        },
      },
    },
    async run(ctx, args) {
      requireStaff(ctx, "list_folder_icons");
      const includeAssignments = parseBooleanFlag(args?.includeAssignments, true);
      if (includeAssignments === null) throw new ToolError("includeAssignments must be a boolean");
      const config = await readConfig(ctx);
      const assignments = iconMap(config);
      const result: Record<string, unknown> = {
        count: FOLDER_ICONS.length,
        groups: FOLDER_ICON_GROUPS,
        icons: FOLDER_ICONS.map((icon) => ({ name: icon.name, group: icon.group, useFor: icon.useFor })),
        note:
          "Assign with set_folder_icon({ category, path, icon }). `path` is the folder inside the category (\"cardiology\" or \"cardiology/ecg\"); empty string is the category root. " +
          "A folder icon replaces the generic folder glyph on folder cards, folder headers and the library's folder list — it is how a folder stops looking like the packs inside it.",
      };
      if (includeAssignments) {
        result.assignments = assignments;
        result.assignedCount = Object.keys(assignments).length;
      }
      return result;
    },
  },
  {
    name: "set_folder_icon",
    description:
      "Assign or clear one content folder's icon. `icon` must be a name from `list_folder_icons`; pass null to remove the icon and go back to the plain folder glyph. " +
      "Writes the instance config's `folderIcons` map and rebuilds that category's manifest, which is what carries the icon to students — a config write plus a manifest publish, so human approval is required: call once to park, then re-call with approvalId. " +
      "Use it to make a subject's folder readable at a glance (cardiology → heart-pulse, pharmacology → pill, finals → graduation-cap). " +
      "Admin only (instance config).",
    scopes: ["admin", "content_admin"],
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", enum: [...CATEGORIES], description: "Content category, e.g. \"qbank\" or \"library\"." },
        path: str('Folder path inside the category, e.g. "cardiology" or "cardiology/ecg". Empty string = the category root.'),
        icon: {
          type: ["string", "null"],
          description: "A curated icon name from list_folder_icons, or null to clear the folder's icon.",
        },
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents"),
      },
      required: ["category", "path", "icon"],
    },
    async run(ctx, args) {
      // folderIcons live in the instance config, and every other door to
      // that document (PUT /v1/admin/config, update_config) is instance-
      // admin only. A cohort-bound staff token must not rewrite a global
      // map — or rebuild another batch's manifest — through this tool.
      requireAdmin(ctx, "set_folder_icon");
      // Exact category: String(["qbank"]) and a padded spelling used to
      // read as the real category and write answering ok.
      const category = args?.category;
      if (typeof category !== "string" || !CATEGORIES.includes(category)) {
        throw new ToolError(`Unknown category "${typeof category === "string" ? category : ""}". Use one of: ${CATEGORIES.join(", ")}`);
      }
      const path = normalizeFolderPath(args?.path);
      const rawIcon = args?.icon;
      if (rawIcon !== null && !isFolderIconName(rawIcon)) {
        throw new ToolError(
          `Unknown icon "${String(rawIcon)}". Call list_folder_icons and use one of its names, or null to clear.`,
        );
      }
      const icon = (rawIcon as string | null) ?? null;
      const key = path ? `${category}/${path}` : category;

      const config = await readConfig(ctx);
      const current = iconMap(config);
      const previous = current[key] ?? null;
      if (previous === icon && !args?.approvalId) {
        return { ok: true, key, icon, changed: false, note: "That folder already has this icon." };
      }
      // update_config parks for a human because the config document
      // is instance-wide; this narrow door into the same document
      // (plus a manifest rebuild students see) landed ungated.
      // Instance act, instance slice (like update_config): parking
      // under the workspace slice let a batch admin decide an
      // instance-config write.
      await requireHumanApproval(ctx, "set_folder_icon", args,
        `${icon ? `Set folder icon ${key}: ${previous ?? "(none)"} → ${icon}` : `Clear folder icon ${key} (was ${previous ?? "(none)"})`} in the instance config and rebuild the ${category} manifest.`,
        { cohortId: null, semesterId: null },
        { binding: approvalFingerprint("folder-icon-before", { key, previous }) });
      if (previous === icon) {
        return { ok: true, key, icon, changed: false, note: "That folder already has this icon." };
      }

      if (ctx.mutateConfig) {
        // One key on the current document, through the conditional put:
        // writing the whole document back would restore every section
        // this read saw, overwriting a toggle/billing/guest write that
        // landed in between.
        await ctx.mutateConfig((cfg) => {
          const map = iconMap(cfg);
          if (icon) map[key] = icon;
          else delete map[key];
          cfg.folderIcons = map;
        });
      } else {
        const next = { ...current };
        if (icon) next[key] = icon;
        else delete next[key];
        await writeConfig(ctx, { ...config, folderIcons: next });
      }

      // The config is the storage; the manifest is the delivery. Without the
      // rebuild a student keeps the old glyph until some unrelated content
      // write happens to rebuild the category.
      let manifestUpdated = false;
      if (ctx.updateManifestIncremental) {
        try {
          await ctx.updateManifestIncremental(category, path ? [path] : undefined);
          manifestUpdated = true;
        } catch (err) {
          throw new ToolError(
            `The icon was saved to the config, but the ${category} manifest rebuild failed (${err instanceof Error ? err.message : String(err)}). ` +
              `Re-run set_folder_icon with the same values, or rebuild the folder from the admin Content Studio; students keep the previous icon until then.`,
          );
        }
      }
      await ctx.audit("mcp_set_folder_icon", null, { key, icon, previous, via: "mcp" });
      return { ok: true, key, icon, previous, changed: true, manifestUpdated };
    },
  },
];
