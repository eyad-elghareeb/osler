/**
 * The folder-icon vocabulary and the MCP tools that assign it.
 *
 * Two things must hold and neither throws when broken:
 *  - the app's curated set and the Worker's allowlist are the same list, or an
 *    icon the picker offers gets rejected by the config write (and an icon the
 *    MCP offers renders as nothing);
 *  - `set_folder_icon` writes the config AND rebuilds the manifest, because the
 *    manifest node's `icon` is the only thing a student's app reads.
 */
import { describe, expect, it } from "vitest";
import { FOLDER_ICONS as APP_ICONS } from "@/lib/osler/folder-icon-names";
// The registry itself, as source text: it imports lucide-react components,
// which must never be evaluated inside the Worker runtime. Reading the file
// lets the suite prove every vocabulary entry has a drawable shape without
// pulling React into this bundle.
import registrySource from "@/lib/osler/folder-icons?raw";
import { FOLDER_ICONS as WORKER_ICONS, isFolderIconName } from "../folder-icons";
import { FOLDER_ICON_TOOLS } from "../mcp/folder-icon-tools";

const tool = (name: string) => FOLDER_ICON_TOOLS.find((t) => t.name === name)!;

function fakeCtx(config: Record<string, any> = {}) {
  const calls = { rebuilt: [] as { category: string; paths?: string[] }[], audited: [] as string[], put: 0 };
  let stored = { ...config };
  const ctx = {
    scope: "admin",
    // Gate behavior is pinned in security-20270101-mcp-r2; these
    // tests exercise the write itself (panel-assistant confirm path).
    humanApprovalPregranted: true,
    env: {},
    tokenId: "token-1",
    userId: "user-1",
    audit: async (action: string) => { calls.audited.push(action); },
    r2Get: async () => null,
    r2Put: async () => {},
    getConfig: async () => stored,
    putConfig: async (next: any) => { stored = next; calls.put += 1; },
    updateManifestIncremental: async (category: string, paths?: string[]) => {
      calls.rebuilt.push({ category, paths });
      return { ok: true };
    },
  };
  return { ctx: ctx as any, calls, config: () => stored };
}

describe("folder icon vocabulary", () => {
  it("is identical in the app and the Worker", () => {
    expect(WORKER_ICONS.map((i) => ({ name: i.name, group: i.group, useFor: i.useFor })))
      .toEqual(APP_ICONS.map((i) => ({ name: i.name, group: i.group, useFor: i.useFor })));
  });

  it("has unique, semantic, storable names", () => {
    const names = WORKER_ICONS.map((i) => i.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      expect(name).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(name).not.toMatch(/^\d+$/);
      expect(isFolderIconName(name)).toBe(true);
    }
  });
});

describe("list_folder_icons", () => {
  it("returns the whole set with meanings and the current assignments", async () => {
    const { ctx } = fakeCtx({ folderIcons: { "qbank/cardiology": "heart-pulse", "qbank/junk": "not-an-icon" } });
    const result: any = await tool("list_folder_icons").run(ctx, {});
    expect(result.count).toBe(WORKER_ICONS.length);
    expect(result.icons.find((i: any) => i.name === "heart-pulse")?.useFor).toContain("ECG");
    // Unknown stored names are not advertised as assignments.
    expect(result.assignments).toEqual({ "qbank/cardiology": "heart-pulse" });
  });

  it("refuses a student-scope token", async () => {
    const { ctx } = fakeCtx();
    ctx.scope = "student";
    await expect(tool("list_folder_icons").run(ctx, {})).rejects.toThrow(/admin/);
  });
});

describe("set_folder_icon", () => {
  it("writes the config map and rebuilds the category manifest", async () => {
    const { ctx, calls, config } = fakeCtx({ site: { name: "Osler" }, folderIcons: { "qbank/old": "pill" } });
    const result: any = await tool("set_folder_icon").run(ctx, { category: "qbank", path: "/cardiology/", icon: "heart-pulse" });
    expect(result).toMatchObject({ ok: true, key: "qbank/cardiology", icon: "heart-pulse", changed: true, manifestUpdated: true });
    expect(config().folderIcons).toEqual({ "qbank/old": "pill", "qbank/cardiology": "heart-pulse" });
    // The unrelated config sections survive the read-modify-write.
    expect(config().site).toEqual({ name: "Osler" });
    expect(calls.rebuilt).toEqual([{ category: "qbank", paths: ["cardiology"] }]);
    expect(calls.audited).toContain("mcp_set_folder_icon");
  });

  it("clears an icon and leaves no empty key behind", async () => {
    const { ctx, config } = fakeCtx({ folderIcons: { "qbank/cardiology": "heart-pulse" } });
    const result: any = await tool("set_folder_icon").run(ctx, { category: "qbank", path: "cardiology", icon: null });
    expect(result).toMatchObject({ ok: true, icon: null, previous: "heart-pulse", changed: true });
    expect(config().folderIcons).toEqual({});
  });

  it("supports the category root", async () => {
    const { ctx, config } = fakeCtx({});
    const result: any = await tool("set_folder_icon").run(ctx, { category: "library", path: "", icon: "book" });
    expect(result.key).toBe("library");
    expect(config().folderIcons).toEqual({ library: "book" });
  });

  it("rejects an invented icon name instead of storing it", async () => {
    const { ctx, calls } = fakeCtx({});
    await expect(tool("set_folder_icon").run(ctx, { category: "qbank", path: "cardio", icon: "icon-17" }))
      .rejects.toThrow(/list_folder_icons/);
    expect(calls.put).toBe(0);
  });

  it("rejects a category it cannot build a manifest for", async () => {
    const { ctx } = fakeCtx({});
    await expect(tool("set_folder_icon").run(ctx, { category: "notes", path: "x", icon: "star" }))
      .rejects.toThrow(/Unknown category/);
  });

  it("rejects a path that tries to escape the category", async () => {
    const { ctx } = fakeCtx({});
    await expect(tool("set_folder_icon").run(ctx, { category: "qbank", path: "../etc", icon: "star" }))
      .rejects.toThrow(/folder path/);
  });

  it("is a no-op when the folder already has that icon", async () => {
    const { ctx, calls } = fakeCtx({ folderIcons: { "qbank/cardio": "heart" } });
    const result: any = await tool("set_folder_icon").run(ctx, { category: "qbank", path: "cardio", icon: "heart" });
    expect(result.changed).toBe(false);
    expect(calls.put).toBe(0);
    expect(calls.rebuilt).toHaveLength(0);
  });
});

describe("every curated name has a shape", () => {
  // Parsed once: the components map and the lucide import list it draws from.
  const importStart = registrySource.indexOf("import {");
  const importEnd = registrySource.indexOf('} from "lucide-react"');
  const imported = new Set(
    [...registrySource.slice(importStart, importEnd).matchAll(/([A-Z][A-Za-z0-9_]*),/g)].map((m) => m[1]),
  );
  const mapStart = registrySource.indexOf("export const FOLDER_ICON_COMPONENTS");
  const mapBlock = registrySource.slice(mapStart, registrySource.indexOf("\n};", mapStart));
  const entries = [...mapBlock.matchAll(/^\s{2}"?([a-z0-9-]+)"?:\s*([A-Za-z0-9_]+),$/gm)]
    .map((m) => ({ name: m[1], component: m[2] }));

  it("maps every name to a component", () => {
    // The gap that let `virus` ship: the two lists agreed on names, and the
    // vocabulary named a shape the app could not draw. This is the assertion
    // that turns that into a suite failure instead of a build failure.
    expect(entries.map((e) => e.name).sort()).toEqual(APP_ICONS.map((i) => i.name).sort());
  });

  it("binds each component to something the registry actually imports", () => {
    expect(entries.filter((e) => !imported.has(e.component))).toEqual([]);
  });
});
