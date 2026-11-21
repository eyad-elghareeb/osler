import { describe, expect, it } from "vitest";
import { runScheduledBatch } from "../index";

describe("runScheduledBatch", () => {
  const log = { error: () => {} };

  it("runs every item even when one throws", async () => {
    const seen: string[] = [];
    const items = [{ id: "a" }, { id: "bad" }, { id: "c" }];
    await runScheduledBatch(items, "publish", async (item) => {
      if (item.id === "bad") throw new Error("ownership collision");
      seen.push(item.id);
    }, log);
    expect(seen).toEqual(["a", "c"]);
  });

  it("reports the failing id without aborting", async () => {
    const errors: Array<{ contentId?: string; error?: string }> = [];
    const logger = { error: (_msg: string, meta?: Record<string, unknown>) => {
      errors.push(meta as { contentId?: string; error?: string });
    } };
    await runScheduledBatch([{ id: "x" }], "unpublish", async () => {
      throw new Error("live file changed");
    }, logger);
    expect(errors).toEqual([{ contentId: "x", error: "live file changed" }]);
  });
});
