import { describe, expect, it, beforeEach } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { analyticsLiveRow } from "../analytics";
import {
  ensureConversationTable,
  ensureProposalTable,
  resetAssistantSchemaCache,
} from "../ai-assistant";
import { ensureInstanceTables, resetInstanceSchemaCache } from "../instance-version";
import { SHARD_SCHEMA_OBJECTS, ensureShardSchema, shardSchemaReady } from "../d1";
import { sourceText } from "./source-text";

// D1 analytics/migrations tax (track C): the overview's three overlapping
// raw scans collapse into one, ensure* DDL is cached per isolate, the
// shard self-heal probes instead of issuing ~35 DDL statements on a cold
// isolate, and the drop migration is drops-only.

const db = () => (testEnv as any).DB as D1Database;

beforeEach(async () => {
  resetAssistantSchemaCache();
  resetInstanceSchemaCache();
  for (const key of Object.keys(shardSchemaReady)) delete shardSchemaReady[key];
  await db().prepare("DROP TABLE IF EXISTS analytics_events").run().catch(() => undefined);
  await db()
    .prepare(
      `CREATE TABLE analytics_events (
         id TEXT PRIMARY KEY, session_id TEXT NOT NULL, event_type TEXT NOT NULL,
         path TEXT, metric_name TEXT, value REAL, detail TEXT,
         browser TEXT, device TEXT, connection TEXT, created_at INTEGER NOT NULL)`,
    )
    .run();
});

describe("analyticsLiveRow: one scan, three windows", () => {
  it("derives live, 24h and today aggregates exactly as the three old queries", async () => {
    const today = Date.UTC(2026, 11, 24);
    const since24h = today + 12 * 3_600_000 - 86_400_000; // noon today - 24h
    const liveStart = today; // range tail = today
    const rows: Array<[string, string, string, number]> = [
      // id, session, type, created_at
      ["a", "s1", "page_view", today + 1000],
      ["b", "s1", "js_error", today + 2000],
      ["c", "s2", "api_call", today + 3000],
      ["d", "s3", "ping", today + 4000], // legacy ping: session only, no volume
      ["e", "s4", "page_view", today - 1000], // yesterday, inside 24h
      ["f", "s5", "js_error", today - 2000], // yesterday, inside 24h
      ["g", "s6", "page_view", since24h - 1000], // outside every window
    ];
    for (const [id, session, type, at] of rows) {
      await db()
        .prepare("INSERT INTO analytics_events (id, session_id, event_type, created_at) VALUES (?, ?, ?, ?)")
        .bind(id, session, type, at)
        .run();
    }
    const row = await analyticsLiveRow(db(), liveStart, since24h, today);
    expect(row).toEqual({
      total_events: 3, // a,b,c (ping excluded)
      total_sessions: 3, // s1,s2,s3
      page_views: 1,
      js_errors: 1,
      web_vitals: 0,
      api_calls: 1,
      route_changes: 0,
      last_event_at: today + 4000,
      events_24h: 5, // a,b,c,e,f
      sessions_24h: 5, // s1..s5
      js_errors_24h: 2, // b,f
      today_events: 3,
    });
  });

  it("returns zeros (not nulls) on an empty window", async () => {
    const row = await analyticsLiveRow(db(), 1000, 0, 1000);
    expect(row.total_events).toBe(0);
    expect(row.events_24h).toBe(0);
    expect(row.today_events).toBe(0);
    expect(row.last_event_at).toBeNull();
  });
});

describe("ensure* DDL is cached per isolate", () => {
  function countingDb() {
    const calls: string[] = [];
    const fake = {
      prepare(sql: string) {
        calls.push(sql);
        return { run: async () => ({}) };
      },
      batch: async (stmts: unknown[]) => {
        calls.push(`batch:${stmts.length}`);
        return [];
      },
    };
    return { fake: fake as unknown as D1Database, calls };
  }

  it("assistant tables: second ensure issues no DDL", async () => {
    const { fake, calls } = countingDb();
    await ensureConversationTable(fake);
    await ensureConversationTable(fake);
    await ensureProposalTable(fake);
    await ensureProposalTable(fake);
    expect(calls).toHaveLength(2);
  });

  it("instance tables: one batch, then cached", async () => {
    const { fake, calls } = countingDb();
    await ensureInstanceTables(fake);
    await ensureInstanceTables(fake);
    expect(calls.filter((c) => c.startsWith("batch"))).toHaveLength(1);
  });

  it("a failed create is not cached — the next call retries", async () => {
    let attempts = 0;
    const flaky = {
      prepare() {
        return {
          run: async () => {
            attempts += 1;
            if (attempts === 1) throw new Error("d1 blip");
            return {};
          },
        };
      },
    } as unknown as D1Database;
    await expect(ensureConversationTable(flaky)).rejects.toThrow("d1 blip");
    await ensureConversationTable(flaky);
    expect(attempts).toBe(2);
  });
});

describe("shard self-heal probes before DDL", () => {
  it("a migrated telemetry schema costs one probe and no DDL batch", async () => {
    let batches = 0;
    let probes = 0;
    const fake = {
      prepare(sql: string) {
        return {
          bind: () => ({
            all: async () => {
              probes += 1;
              expect(sql).toContain("sqlite_master");
              return {
                results: SHARD_SCHEMA_OBJECTS.telemetry.map((name) => ({ name, sql: "CREATE TABLE x" })),
              };
            },
          }),
          run: async () => ({}),
        };
      },
      batch: async () => {
        batches += 1;
        return [];
      },
    };
    await ensureShardSchema({ DB: fake } as any, "telemetry");
    expect(probes).toBe(1);
    expect(batches).toBe(0);
  });

  it("a missing object falls through to the DDL batch (the heal)", async () => {
    let batches = 0;
    const fake = {
      prepare() {
        return {
          bind: () => ({ all: async () => ({ results: [] }) }),
          run: async () => ({}),
        };
      },
      batch: async (stmts: unknown[]) => {
        batches += 1;
        expect(stmts.length).toBeGreaterThan(10);
        return [];
      },
    };
    await ensureShardSchema({ DB: fake } as any, "telemetry");
    expect(batches).toBe(1);
  });

  it("sync probe requires record_count, so the ALTER heal still runs when absent", async () => {
    const ran: string[] = [];
    const fake = {
      prepare(sql: string) {
        return {
          bind: () => ({
            all: async () => ({
              results: [
                { name: "progress_documents", sql: "CREATE TABLE progress_documents (user_id TEXT)" },
                { name: "sync_document_snapshots", sql: "CREATE TABLE sync_document_snapshots (user_id TEXT)" },
              ],
            }),
          }),
          run: async () => {
            ran.push(sql);
            return {};
          },
        };
      },
      batch: async () => [],
    };
    await ensureShardSchema({ DB: fake } as any, "sync", 1);
    expect(ran.some((sql) => sql.includes("ADD COLUMN record_count"))).toBe(true);
  });
});

describe("drop migrations are cheap on a populated database", () => {
  const migrations = import.meta.glob("../../migrations/0047_*.sql", {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>;
  const telemetry = import.meta.glob("../../migrations-telemetry/0009_*.sql", {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>;

  function statements(raw: string): string[] {
    return sourceText(raw)
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  it("core 0047 is drops only (no scan, no rewrite, no INSERT/UPDATE/DELETE)", () => {
    const files = Object.values(migrations);
    expect(files).toHaveLength(1);
    const stmts = statements(files[0]);
    expect(stmts.length).toBeGreaterThanOrEqual(7);
    for (const stmt of stmts) {
      expect(stmt).toMatch(/^DROP (INDEX|TRIGGER|TABLE) IF EXISTS /i);
    }
    const joined = stmts.join(";\n");
    for (const name of [
      "analytics_events_session",
      "analytics_events_path",
      "analytics_events_type_metric_time",
      "content_fts_insert",
      "content_fts_delete",
      "content_fts_update",
      "content_fts",
    ]) {
      expect(joined).toContain(name);
    }
  });

  it("telemetry 0009 drops the three indexes and adds only the small presence index", () => {
    const files = Object.values(telemetry);
    expect(files).toHaveLength(1);
    const stmts = statements(files[0]);
    const drops = stmts.filter((s) => /^DROP INDEX IF EXISTS/i.test(s));
    const creates = stmts.filter((s) => /^CREATE INDEX IF NOT EXISTS/i.test(s));
    expect(drops).toHaveLength(3);
    expect(creates).toHaveLength(1);
    expect(creates[0]).toContain("analytics_presence_last_seen");
    expect(stmts).toHaveLength(4);
  });
});
