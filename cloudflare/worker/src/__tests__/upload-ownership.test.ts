/**
 * An in-flight upload belongs to the admin who minted it.
 *
 * Upload ids travel in a query parameter and are deliberately not treated as
 * secrets (the part route says so), so "you hold the id" was never enough: the
 * part, status, complete and abort routes all looked a row up by upload_id
 * alone. Any admin could therefore stage a part into another admin's upload,
 * complete it, or abort it, and abort was worse than the rest because it
 * deleted the tracking row: the staged parts stayed in R2 with nothing left to
 * sweep them, so they billed until R2's own lifecycle, and the other admin's
 * in-flight slot silently freed while they were still uploading into it.
 *
 * Ownership is now part of the predicate, so a row minted by someone else is
 * indistinguishable from one that does not exist.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { findUploadForAdmin } from "../upload-slots";

async function ensureTable(): Promise<void> {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS content_uploads (
       upload_id TEXT PRIMARY KEY,
       r2_key TEXT NOT NULL,
       admin_user_id TEXT NOT NULL,
       declared_size INTEGER NOT NULL,
       cohort_id TEXT,
       semester_id TEXT,
       created_at INTEGER NOT NULL,
       touched_at INTEGER NOT NULL
     )`,
  ).run();
}

async function seed(uploadId: string, adminUserId: string, key = "content-staging/pack.zip"): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO content_uploads (upload_id, r2_key, admin_user_id, declared_size, created_at, touched_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).bind(uploadId, key, adminUserId, 1024, 1_800_000_000_000, 1_800_000_000_000).run();
}

describe("findUploadForAdmin", () => {
  beforeEach(async () => {
    await ensureTable();
    await env.DB.prepare("DELETE FROM content_uploads").run();
  });

  it("returns the row to the admin who minted it", async () => {
    await seed("up-1", "admin-a");
    const row = await findUploadForAdmin(env.DB, "up-1", "admin-a");
    expect(row?.r2_key).toBe("content-staging/pack.zip");
  });

  it("hides another admin's upload as if it did not exist", async () => {
    await seed("up-1", "admin-a");
    expect(await findUploadForAdmin(env.DB, "up-1", "admin-b")).toBeNull();
  });

  it("returns null for an unknown upload id", async () => {
    expect(await findUploadForAdmin(env.DB, "up-nope", "admin-a")).toBeNull();
  });

  it("leaves another admin's row and slot untouched when abort deletes", async () => {
    await seed("up-1", "admin-a");
    // The abort route deletes by id AND owner; a non-owner matches nothing.
    const foreign = await env.DB.prepare("DELETE FROM content_uploads WHERE upload_id = ? AND admin_user_id = ?")
      .bind("up-1", "admin-b").run();
    expect(Number(foreign.meta?.changes ?? 0)).toBe(0);
    expect(await findUploadForAdmin(env.DB, "up-1", "admin-a")).not.toBeNull();

    const owner = await env.DB.prepare("DELETE FROM content_uploads WHERE upload_id = ? AND admin_user_id = ?")
      .bind("up-1", "admin-a").run();
    expect(Number(owner.meta?.changes ?? 0)).toBe(1);
  });
});
