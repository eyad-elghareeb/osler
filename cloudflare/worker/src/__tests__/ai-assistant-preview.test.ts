import { describe, expect, it } from "vitest";
import { READ_TOOLS } from "../ai-assistant";
import {
  buildProposalPreview,
  PREVIEWED_WRITE_TOOLS,
  type ProposalPreview,
} from "../ai-assistant-preview";
import { TOOLS } from "../mcp/tools";

// The proposal card's before/after. The preview is display only, but it is
// the thing an admin reads before saying yes, so what it claims about the
// current side has to be true, and what it must never claim - a secret, a
// payload, a current value it could not fetch - is tested as hard.

interface Stub {
  preview: ProposalPreview;
  /** Every read the builder asked for, in order. */
  reads: Array<{ name: string; args: Record<string, unknown> }>;
}

async function preview(
  tool: string,
  args: Record<string, unknown>,
  results: Record<string, unknown> = {},
): Promise<Stub> {
  const reads: Stub["reads"] = [];
  const built = await buildProposalPreview(tool, args, async (name, readArgs) => {
    reads.push({ name, args: readArgs });
    const result = results[name];
    if (result instanceof Error) throw result;
    if (typeof result === "function") return (result as (a: Record<string, unknown>) => unknown)(readArgs);
    return result ?? null;
  });
  return { preview: built, reads };
}

const change = (built: ProposalPreview, label: string) =>
  built.changes.find((entry) => entry.label === label);

describe("preview coverage: every write tool is mapped", () => {
  it("re-derives the write catalogue and compares", () => {
    const writes = TOOLS.map((tool) => tool.name).filter((name) => !READ_TOOLS.has(name));
    expect(writes.length).toBeGreaterThan(30);
    expect([...writes].sort()).toEqual([...PREVIEWED_WRITE_TOOLS].sort());
  });

  it("only ever asks for read tools, whatever the write", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["publish_content", { id: "pack-1" }],
      ["delete_content_object", { id: "pack-1" }],
      ["update_config", { config: {} }],
      ["copy_prefix", { from: "content-files/qbank/a/", to: "content-files/qbank/b/" }],
      ["update_ticket", { id: "t-1", expectedVersion: 1, status: "resolved" }],
      ["curriculum_write", { tree: [] }],
    ];
    for (const [tool, args] of cases) {
      const { reads } = await preview(tool, args);
      for (const read of reads) {
        expect(READ_TOOLS.has(read.name), `${tool} preview read ${read.name}`).toBe(true);
        expect(read.name).not.toBe(tool);
      }
    }
  });
});

describe("field changes show the current value beside the proposed one", () => {
  it("diffs the config field by field", async () => {
    const { preview: built, reads } = await preview(
      "update_config",
      { config: { siteName: "Osler Two", theme: { primary: "blue" } } },
      { read_config: { siteName: "Osler", theme: { primary: "navy", radius: 8 } } },
    );
    expect(reads.map((read) => read.name)).toEqual(["read_config"]);
    expect(built.kind).toBe("update");
    expect(built.currentAvailable).toBe(true);
    expect(change(built, "config.siteName")).toMatchObject({ before: "Osler", after: "Osler Two" });
    expect(change(built, "config.theme.primary")).toMatchObject({ before: "navy", after: "blue" });
    expect(change(built, "config.theme.radius")).toMatchObject({ before: "8", after: null });
  });

  it("shows a renamed pack's old title", async () => {
    const { preview: built } = await preview(
      "bulk_set_titles",
      { items: [{ id: "pack-1", title: "Cardiology II" }] },
      {
        bulk_get_content_objects: {
          results: [{ id: "pack-1", title: "Cardiology", status: "draft" }],
        },
      },
    );
    expect(change(built, "Cardiology — title")).toMatchObject({
      before: "Cardiology",
      after: "Cardiology II",
    });
  });

  it("shows a status transition with the pack it acts on", async () => {
    const { preview: built } = await preview(
      "publish_content",
      { id: "pack-1" },
      {
        bulk_get_content_objects: {
          results: [
            {
              id: "pack-1",
              title: "Cardiology",
              status: "pending",
              target_path: "cardiology",
              published_r2_key: null,
            },
          ],
        },
      },
    );
    expect(change(built, "Cardiology — status")).toMatchObject({ before: "pending", after: "published" });
    expect(change(built, "Cardiology — targetPath")).toMatchObject({
      before: "cardiology",
      after: "cardiology",
    });
  });

  it("shows the value at a patch pointer today", async () => {
    const { preview: built } = await preview(
      "patch_draft_body",
      {
        id: "pack-1",
        expectedUpdatedAt: 123,
        ops: [
          { op: "set", pointer: "/questions/0/explanation", value: "New explanation" },
          { op: "remove", pointer: "/questions/0/hint" },
          { op: "replace", find: "old wording", replace: "new wording" },
        ],
      },
      {
        get_object_diff: {
          title: "Cardiology",
          status: "draft",
          draft: JSON.stringify({
            questions: [{ explanation: "Old explanation", hint: "Think ECG" }],
          }),
          truncated: { draft: false },
        },
      },
    );
    expect(change(built, "draftBody/questions/0/explanation")).toMatchObject({
      before: "Old explanation",
      after: "New explanation",
    });
    expect(change(built, "draftBody/questions/0/hint")).toMatchObject({
      before: "Think ECG",
      after: null,
    });
    expect(change(built, "draftBody replace")).toMatchObject({
      before: "old wording",
      after: "new wording",
    });
  });

  it("diffs a replaced draft body by field, not by head", async () => {
    const { preview: built } = await preview(
      "update_draft_body",
      { id: "pack-1", body: JSON.stringify({ title: "Cardiology", questions: [{ stem: "New stem" }] }) },
      {
        get_object_diff: {
          title: "Cardiology",
          status: "pending",
          draft: JSON.stringify({ title: "Cardiology", questions: [{ stem: "Old stem" }] }),
          truncated: { draft: false },
        },
      },
    );
    expect(change(built, "draftBody.questions[0].stem")).toMatchObject({
      before: "Old stem",
      after: "New stem",
    });
    expect(built.notes).toContainEqual({ code: "pendingCandidateAlsoUpdated" });
  });

  it("shows a ticket's current status and reply", async () => {
    const { preview: built } = await preview(
      "update_ticket",
      { id: "t-1", expectedVersion: 3, status: "resolved", reply: "Fixed, thanks." },
      { get_ticket: { id: "t-1", subject: "Wrong answer", status: "in_progress", reply: null } },
    );
    expect(change(built, "status")).toMatchObject({ before: "in_progress", after: "resolved" });
    expect(change(built, "reply")).toMatchObject({ before: null, after: "Fixed, thanks." });
  });

  it("shows the review weight being set, and being cleared", async () => {
    const set = await preview(
      "set_review_weight",
      { key: "content-files/qbank/ent/questions.json", weight: 40, expectedCurrentBody: "abc" },
      { read_content_file: new Error("pointer missing") },
    );
    // Both reads fail in this stub (the full-read fallback included), so the
    // current side is honestly unavailable rather than shown as unset.
    expect(set.preview.currentAvailable).toBe(false);
    expect(change(set.preview, "reviewWeight")).toMatchObject({ after: "40" });

    const cleared = await preview(
      "set_review_weight",
      { key: "content-files/qbank/ent/questions.json", weight: 0, expectedCurrentBody: "abc" },
      { read_content_file: { value: 40 } },
    );
    expect(cleared.preview.currentAvailable).toBe(true);
    expect(change(cleared.preview, "reviewWeight")).toMatchObject({ before: "40", after: null });
  });

  it("counts the curriculum on both sides and warns about tracks", async () => {
    const { preview: built } = await preview(
      "curriculum_write",
      {
        tree: [
          {
            id: "f1",
            type: "folder",
            name: "Cardio",
            children: [{ id: "l1", type: "lecture", name: "ECG", links: [], todos: [{ text: "Read" }] }],
          },
        ],
      },
      {
        curriculum_read: {
          counts: { folders: 1, lectures: 2, links: 0, todos: 0 },
          lectures: [{ name: "ECG" }, { name: "Murmurs" }],
          tracks: [{ id: "t1" }],
        },
      },
    );
    expect(change(built, "lectures")).toMatchObject({ before: "2", after: "1" });
    expect(change(built, "lecturesRemoved")).toMatchObject({ before: "Murmurs", after: null });
    expect(built.notes).toContainEqual({ code: "tracksCleared" });
  });
});

describe("creation and deletion summaries", () => {
  it("summarises a new pack without its asset payloads", async () => {
    const payload = "A".repeat(4_000);
    const { preview: built, reads } = await preview("create_content_pack", {
      contentType: "bank",
      title: "Cardiology",
      body: JSON.stringify({ title: "Cardiology", questions: [] }),
      assets: [{ path: "images/ecg.png", dataUri: `data:image/png;base64,${payload}` }],
      publishImmediately: true,
    });
    expect(reads).toEqual([]);
    expect(built.kind).toBe("create");
    expect(change(built, "title")).toMatchObject({ before: null, after: "Cardiology" });
    expect(change(built, "publishImmediately")).toMatchObject({ after: "true" });
    expect(JSON.stringify(built)).not.toContain(payload.slice(0, 100));
    expect(JSON.stringify(built)).toContain("images/ecg.png");
  });

  it("names what a delete removes and that it cannot be undone", async () => {
    const { preview: built } = await preview(
      "delete_content_object",
      { id: "pack-1", confirm: true, continueToken: "tok-secret" },
      {
        bulk_get_content_objects: {
          results: [
            {
              id: "pack-1",
              title: "Cardiology",
              content_type: "bank",
              status: "published",
              published_r2_key: "content-files/qbank/cardiology/questions.json",
            },
          ],
        },
      },
    );
    expect(built.kind).toBe("delete");
    expect(change(built, "Cardiology — pack")).toMatchObject({ before: "Cardiology", after: null });
    expect(change(built, "Cardiology — publishedKey")?.before).toContain("questions.json");
    expect(built.notes).toContainEqual({ code: "irreversible" });
    expect(built.notes).not.toContainEqual({ code: "secondConfirmation" });
    expect(JSON.stringify(built)).not.toContain("tok-secret");
  });

  it("says the tool will ask again when its own confirm is missing", async () => {
    const { preview: built } = await preview("bulk_delete_content_objects", { ids: ["pack-1"] });
    expect(built.notes).toContainEqual({ code: "secondConfirmation" });
    // The pack could not be fetched in this stub, and the card says so.
    expect(built.currentAvailable).toBe(false);
  });

  it("summarises a staged upload by type and size, never payload", async () => {
    const payload = "B".repeat(8_000);
    const { preview: built } = await preview("stage_upload", {
      filename: "pack.json",
      dataUri: `data:application/json;base64,${payload}`,
    });
    expect(built.kind).toBe("create");
    expect(JSON.stringify(built)).not.toContain(payload.slice(0, 100));
    expect(change(built, "payload")?.after).toContain("application/json");
  });
});

describe("secrets and honesty", () => {
  it("hides a credential-shaped config field on both sides", async () => {
    const { preview: built } = await preview(
      "update_config",
      { config: { siteName: "Osler", apiKey: "new-secret-value", nested: { authToken: "tok-2" } } },
      { read_config: { siteName: "Osler", apiKey: "old-secret-value", nested: { authToken: "tok-1" } } },
    );
    const serialized = JSON.stringify(built);
    expect(serialized).not.toContain("old-secret-value");
    expect(serialized).not.toContain("new-secret-value");
    expect(serialized).not.toContain("tok-1");
    expect(serialized).not.toContain("tok-2");
    expect(change(built, "config.apiKey")).toMatchObject({ beforeHidden: true, afterHidden: true });
    expect(change(built, "config.nested.authToken")).toMatchObject({
      beforeHidden: true,
      afterHidden: true,
    });
  });

  it("marks the current side unavailable when the fetch fails", async () => {
    const { preview: built } = await preview(
      "update_ticket",
      { id: "t-1", expectedVersion: 1, status: "resolved" },
      { get_ticket: new Error("db down") },
    );
    expect(built.currentAvailable).toBe(false);
    expect(change(built, "status")).toMatchObject({ before: null, after: "resolved" });
  });

  it("does not call an import by published key a creation", async () => {
    const { preview: built } = await preview("import_content_packs", {
      packs: [
        {
          publishedKey: "content-files/qbank/cardiology/questions.json",
          contentType: "bank",
          title: "Cardiology",
          body: "{}",
        },
      ],
    });
    expect(built.currentAvailable).toBe(false);
    expect(built.notes).toContainEqual({ code: "matchByPublishedKey" });
  });

  it("falls back to redacted arguments for a tool it does not know", async () => {
    const { preview: built, reads } = await preview("some_future_write", {
      title: "Hello",
      apiKey: "secret-value",
      expectedUpdatedAt: 42,
    });
    expect(reads).toEqual([]);
    expect(built.kind).toBe("action");
    expect(built.currentAvailable).toBe(false);
    expect(change(built, "title")).toMatchObject({ after: "Hello" });
    expect(change(built, "expectedUpdatedAt")).toBeUndefined();
    expect(JSON.stringify(built)).not.toContain("secret-value");
  });

  it("caps the rows and counts the rest", async () => {
    const before: Record<string, number> = {};
    const after: Record<string, number> = {};
    for (let index = 0; index < 80; index += 1) {
      before[`field${index}`] = index;
      after[`field${index}`] = index + 1;
    }
    const { preview: built } = await preview(
      "update_config",
      { config: after },
      { read_config: before },
    );
    expect(built.changes.length).toBe(40);
    expect(built.notes).toContainEqual({ code: "moreChanges", count: 40 });
  });
});

describe("folder actions", () => {
  it("shows what a copy found on both sides", async () => {
    const { preview: built, reads } = await preview(
      "copy_prefix",
      { from: "content-files/qbank/cardio/", to: "content-files/qbank/cardio-v2/", overwrite: false },
      {
        verify_prefix: (readArgs: Record<string, unknown>) =>
          String(readArgs.prefix).includes("v2")
            ? { keys: 3, dataFiles: 1, imageFiles: 2, adopted: 0 }
            : { keys: 12, dataFiles: 4, imageFiles: 8, adopted: 4 },
      },
    );
    expect(reads.map((read) => read.name)).toEqual(["verify_prefix", "verify_prefix"]);
    expect(change(built, "sourceFilesFound")).toMatchObject({ before: "12", after: "12" });
    expect(change(built, "destinationFilesFound")).toMatchObject({ before: "3", after: "3" });
    expect(change(built, "overwrite")).toMatchObject({ after: "false" });
  });
});

describe("review fixes: the preview must not mislead", () => {
  it("sync previews against the live file, not the internal published slot", async () => {
    const { preview: built, reads } = await preview(
      "sync_draft_from_published",
      { id: "pack-1" },
      {
        get_object_diff: {
          title: "Cardiology",
          status: "published",
          draft: JSON.stringify({ title: "Cardiology", questions: [{ stem: "Draft stem" }] }),
          // The slot is ahead of the live file (a refused publish): it must
          // not be what the card claims will be copied.
          published: JSON.stringify({ title: "Cardiology", questions: [{ stem: "Slot-only stem" }] }),
          truncated: { draft: false, published: false },
        },
        bulk_get_content_objects: {
          results: [
            {
              id: "pack-1",
              title: "Cardiology",
              status: "published",
              published_r2_key: "content-files/qbank/cardiology/questions.json",
            },
          ],
        },
        read_content_file: {
          body: JSON.stringify({ title: "Cardiology", questions: [{ stem: "Live stem" }] }),
        },
      },
    );
    expect(reads).toContainEqual({
      name: "read_content_file",
      args: { key: "content-files/qbank/cardiology/questions.json" },
    });
    expect(change(built, "draftBody.questions[0].stem")).toMatchObject({
      before: "Draft stem",
      after: "Live stem",
    });
    expect(JSON.stringify(built)).not.toContain("Slot-only stem");
    expect(built.currentAvailable).toBe(true);
  });

  it("sync says plainly when the live file cannot be read", async () => {
    const { preview: built } = await preview(
      "sync_draft_from_published",
      { id: "pack-1" },
      {
        get_object_diff: {
          title: "Cardiology",
          status: "draft",
          draft: "{}",
          published: JSON.stringify({ stem: "Slot stem" }),
          truncated: { draft: false, published: false },
        },
        bulk_get_content_objects: { results: [{ id: "pack-1", title: "Cardiology", published_r2_key: null }] },
      },
    );
    expect(built.currentAvailable).toBe(false);
    expect(built.notes).toContainEqual({ code: "liveCopyUnavailable" });
    expect(JSON.stringify(built)).not.toContain("Slot stem");
  });

  it("curriculum: equal counts with a moved lecture still read as a change", async () => {
    const tree = (folder: string) => [
      {
        id: "f1",
        type: "folder",
        name: folder,
        children: [{ id: "l1", type: "lecture", name: "ECG", links: [], todos: [] }],
      },
    ];
    const moved = await preview(
      "curriculum_write",
      { tree: tree("Cardio II"), tracks: [] },
      {
        curriculum_read: {
          counts: { folders: 1, lectures: 1, links: 0, todos: 0 },
          lectures: [{ name: "ECG" }],
          tracks: [],
          tree: tree("Cardio"),
        },
      },
    );
    expect(moved.preview.notes).toContainEqual({ code: "curriculumTreeReplaced" });
    expect(moved.preview.notes).not.toContainEqual({ code: "noDifference" });

    const identical = await preview(
      "curriculum_write",
      { tree: tree("Cardio"), tracks: [] },
      {
        curriculum_read: {
          counts: { folders: 1, lectures: 1, links: 0, todos: 0 },
          lectures: [{ name: "ECG" }],
          tracks: [],
          tree: tree("Cardio"),
        },
      },
    );
    expect(identical.preview.notes).toContainEqual({ code: "noDifference" });
  });

  it("curriculum: lecture lists cut at 20 announce the rest", async () => {
    const lectures = Array.from({ length: 25 }, (_, index) => ({
      id: `l${index}`,
      type: "lecture",
      name: `Lecture ${index}`,
      links: [],
      todos: [],
    }));
    const { preview: built } = await preview(
      "curriculum_write",
      { tree: lectures, tracks: [] },
      {
        curriculum_read: {
          counts: { folders: 0, lectures: 0, links: 0, todos: 0 },
          lectures: [],
          tracks: [],
          tree: [],
        },
      },
    );
    expect(built.notes).toContainEqual({ code: "lecturesListTruncated", count: 5 });
  });

  it("a change past the display cut is marked changed, not context", async () => {
    const head = "x".repeat(300);
    const { preview: built } = await preview(
      "update_config",
      { config: { banner: `${head}NEW`, a: { b: { c: { items: [{ stem: "New" }] } } } } },
      { read_config: { banner: `${head}OLD`, a: { b: { c: { items: [{ stem: "Old" }] } } } } },
    );
    const banner = change(built, "config.banner");
    expect(banner?.before).toBe(banner?.after);
    expect(banner).toMatchObject({ changed: true });
    const items = change(built, "config.a.b.c.items");
    expect(items).toMatchObject({ before: "Array(1)", after: "Array(1)", changed: true });
  });

  it("import: the bundle title is not applied to an existing pack", async () => {
    const { preview: built } = await preview(
      "import_content_packs",
      {
        packs: [
          {
            id: "pack-1",
            title: "Bundle Title",
            body: JSON.stringify({ title: "Body Title", questions: [] }),
          },
        ],
      },
      {
        get_object_diff: {
          title: "Current Title",
          status: "pending",
          draft: JSON.stringify({ title: "Current Title", questions: [] }),
          truncated: { draft: false },
        },
      },
    );
    expect(change(built, "packs[0].title")).toMatchObject({
      before: "Current Title",
      after: "Body Title",
    });
    expect(JSON.stringify(built)).not.toContain("Bundle Title");
    expect(built.notes).toContainEqual({ code: "importTitleNotApplied" });
    expect(built.notes).toContainEqual({ code: "pendingCandidateAlsoUpdated" });
  });

  it("bulk draft updates warn when a pack is under review", async () => {
    const { preview: built } = await preview(
      "bulk_update_draft_bodies",
      { updates: [{ id: "pack-1", body: "{}" }, { id: "pack-2", body: "{}" }] },
      {
        get_object_diff: {
          title: "Cardiology",
          status: "pending",
          draft: "{}",
          truncated: { draft: false },
        },
      },
    );
    // Said once, however many pending packs the batch holds.
    expect(built.notes.filter((note) => note.code === "pendingCandidateAlsoUpdated")).toHaveLength(1);
  });

  it("patch ops preview against the intermediate state, appends show their list", async () => {
    const { preview: built } = await preview(
      "patch_draft_body",
      {
        id: "pack-1",
        expectedUpdatedAt: 1,
        ops: [
          { op: "set", pointer: "/questions/-", value: { stem: "Appended stem" } },
          { op: "set", pointer: "/questions/1/stem", value: "Edited stem" },
          { op: "set", pointer: "/title", value: "First title" },
          { op: "remove", pointer: "/title" },
        ],
      },
      {
        get_object_diff: {
          title: "Cardiology",
          status: "draft",
          draft: JSON.stringify({ title: "Old title", questions: [{ stem: "First stem" }] }),
          truncated: { draft: false },
        },
      },
    );
    const append = built.changes.find((entry) => entry.label.includes("(append)"));
    expect(append?.before).toBe("Array(1)");
    // The second op meets the appended question, not the original body.
    expect(change(built, "draftBody/questions/1/stem")).toMatchObject({
      before: "Appended stem",
      after: "Edited stem",
    });
    // The remove meets the title the previous op set.
    const removes = built.changes.filter((entry) => entry.label === "draftBody/title");
    expect(removes[1]).toMatchObject({ before: "First title", after: null });
  });

  it("a polluting patch pointer cannot reach Object.prototype through the simulation", async () => {
    try {
      const { preview: built } = await preview(
        "patch_draft_body",
        {
          id: "pack-1",
          expectedUpdatedAt: 1,
          ops: [
            { op: "set", pointer: "/__proto__/oslerPreviewPolluted", value: "yes" },
            { op: "set", pointer: "/constructor/prototype/oslerPreviewPolluted", value: "yes" },
            { op: "set", pointer: "/__proto__", value: { oslerPreviewPolluted: "yes" } },
            { op: "remove", pointer: "/__proto__" },
            // The simulation must still be usable for the honest op after.
            { op: "set", pointer: "/title", value: "New title" },
            { op: "set", pointer: "/toString", value: "own field now" },
          ],
        },
        {
          get_object_diff: {
            title: "Cardiology",
            status: "draft",
            draft: JSON.stringify({ title: "Old title", questions: [] }),
            truncated: { draft: false },
          },
        },
      );
      expect(({} as any).oslerPreviewPolluted).toBeUndefined();
      expect(Object.hasOwn(Object.prototype, "oslerPreviewPolluted")).toBe(false);
      // Inherited names read as absent on the before side, never as the
      // prototype's own members.
      expect(change(built, "draftBody/__proto__")?.before).toBeNull();
      expect(change(built, "draftBody/toString")).toMatchObject({ before: null, after: "own field now" });
      expect(change(built, "draftBody/title")).toMatchObject({ before: "Old title", after: "New title" });
    } finally {
      delete (Object.prototype as any).oslerPreviewPolluted;
    }
  });

  it("hides the wider credential shapes, at any depth, without hiding identities", async () => {
    let deep: Record<string, unknown> = { apiKey: "deep-secret-value" };
    for (let level = 0; level < 10; level += 1) deep = { [`level${level}`]: deep };
    const { preview: built } = await preview(
      "update_config",
      {
        config: {
          signingKey: "signing-secret",
          accessKey: "access-secret",
          key: "bare-secret",
          auth: "auth-secret",
          bearer: "bearer-secret",
          sessionId: "session-secret",
          apiKey: { nested: "nested-secret" },
          deep,
          author: "New Author",
          publishedKey: "content-files/qbank/new/questions.json",
        },
      },
      {
        read_config: {
          signingKey: "old-signing",
          accessKey: "old-access",
          key: "old-bare",
          auth: "old-auth",
          bearer: "old-bearer",
          sessionId: "old-session",
          apiKey: { nested: "old-nested" },
          deep: {},
          author: "Old Author",
          publishedKey: "content-files/qbank/old/questions.json",
        },
      },
    );
    const serialized = JSON.stringify(built);
    for (const secret of [
      "signing-secret",
      "access-secret",
      "bare-secret",
      "auth-secret",
      "bearer-secret",
      "session-secret",
      "nested-secret",
      "deep-secret-value",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    for (const label of [
      "config.signingKey",
      "config.accessKey",
      "config.key",
      "config.auth",
      "config.bearer",
      "config.sessionId",
      "config.apiKey",
    ]) {
      expect(change(built, label), label).toMatchObject({ beforeHidden: true, afterHidden: true });
    }
    expect(change(built, "config.author")).toMatchObject({ before: "Old Author", after: "New Author" });
    expect(change(built, "config.publishedKey")?.after).toContain("new/questions.json");
  });
});
