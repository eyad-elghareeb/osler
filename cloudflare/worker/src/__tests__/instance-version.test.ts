import { beforeEach, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import {
  INSTANCE_VERSION_KEY,
  ensureInstanceTables,
  isVersionString,
  readRecordedVersion,
  readSchemaVersion,
  readUpgrades,
  recordVersion,
  resetInstanceSchemaCache,
} from "../instance-version";

// What version an instance is on, and how it got there.
//
// Three numbers answer three different questions, and the tests keep them
// apart: the recorded version is written by whatever deployed, the schema
// version is read from wrangler's own d1_migrations table rather than kept a
// second time, and recording the same version twice must not fill the history
// with noise.

const db = () => (testEnv as any).DB as D1Database;

beforeEach(async () => {
  resetInstanceSchemaCache();
  await (testEnv as any).DB.prepare("DROP TABLE IF EXISTS instance_meta").run().catch(() => undefined);
  await (testEnv as any).DB.prepare("DROP TABLE IF EXISTS instance_upgrades").run().catch(() => undefined);
  await (testEnv as any).DB.prepare("DROP TABLE IF EXISTS d1_migrations").run().catch(() => undefined);
});

describe("the recorded version", () => {
  it("is absent until something records one", async () => {
    await ensureInstanceTables(db());
    expect(await readRecordedVersion(db())).toBeNull();
  });

  it("records the first version and appends one history row", async () => {
    const result = await recordVersion(db(), { version: "v1.1.0", actor: "eyad", note: "first recorded deploy", now: 1_000, id: "u1" });
    expect(result).toEqual({ ok: true, changed: true, version: "v1.1.0", previous: null });

    const recorded = await readRecordedVersion(db());
    expect(recorded?.version).toBe("v1.1.0");
    expect(recorded?.recordedAt).toBe(1_000);

    const history = await readUpgrades(db());
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ fromVersion: null, toVersion: "v1.1.0", actor: "eyad", status: "ok", detail: "first recorded deploy" });
  });

  it("does not append history when the version has not changed", async () => {
    await recordVersion(db(), { version: "v1.1.0", now: 1_000, id: "u1" });
    const again = await recordVersion(db(), { version: "v1.1.0", now: 2_000, id: "u2" });

    expect(again.changed).toBe(false);
    expect(again.previous).toBe("v1.1.0");
    expect(await readUpgrades(db())).toHaveLength(1);
    // The row still moves: "last seen running this version" is a fact.
    expect((await readRecordedVersion(db()))?.recordedAt).toBe(2_000);
  });

  it("appends a row per change, newest first, with what it moved from", async () => {
    await recordVersion(db(), { version: "v1.0.3", now: 1_000, id: "u1" });
    await recordVersion(db(), { version: "v1.1.0", now: 2_000, id: "u2" });
    await recordVersion(db(), { version: "v1.1.1", now: 3_000, id: "u3" });

    const history = await readUpgrades(db());
    expect(history.map((row) => [row.fromVersion, row.toVersion])).toEqual([
      ["v1.1.0", "v1.1.1"],
      ["v1.0.3", "v1.1.0"],
      [null, "v1.0.3"],
    ]);
  });

  it("keeps the key it writes stable, so a reader cannot look in the wrong place", async () => {
    await recordVersion(db(), { version: "v1.1.0", now: 1_000, id: "u1" });
    const row = await (testEnv as any).DB
      .prepare("SELECT value FROM instance_meta WHERE key = ?")
      .bind(INSTANCE_VERSION_KEY)
      .first();
    expect(row.value).toBe("v1.1.0");
  });
});

describe("the schema version", () => {
  it("reads the last migration wrangler applied", async () => {
    await (testEnv as any).DB
      .prepare("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, applied_at TIMESTAMP)")
      .run();
    await (testEnv as any).DB.prepare("INSERT INTO d1_migrations (name) VALUES ('0026_ai_assistant_conversations.sql')").run();
    await (testEnv as any).DB.prepare("INSERT INTO d1_migrations (name) VALUES ('0027_instance_version.sql')").run();

    expect(await readSchemaVersion(db())).toEqual({ last: "0027_instance_version.sql", count: 2 });
  });

  it("reports nothing rather than failing when the table is not there yet", async () => {
    expect(await readSchemaVersion(db())).toEqual({ last: null, count: 0 });
  });
});

describe("version strings", () => {
  it("accepts tags, prereleases and commit ids", () => {
    for (const value of ["v1.1.0", "1.1.0-rc.1", "0ce82a4b", "v1.1.0+build.7", "2026.12.15"]) {
      expect(isVersionString(value)).toBe(true);
    }
  });

  it("rejects what is not a version", () => {
    for (const value of ["", "with space", "v1.1.0\n", "-leading-dash", "a".repeat(65), null, 12, undefined, {}]) {
      expect(isVersionString(value)).toBe(false);
    }
  });
});
