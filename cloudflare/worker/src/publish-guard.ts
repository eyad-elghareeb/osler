// publish-guard.ts — live-file divergence guard for the publish path.
//
// Three copies of a pack can drift apart: the editable draft slot, the
// per-object published slot, and the student-facing file under
// content-files/. A hotfix (`update_published_content`) deliberately rewrites
// only the latter two, so the next publish of a stale draft silently reverts
// the hotfix — on mu61 this deleted 5 appended exam questions from a Retina
// pack in one click (80 → 74), and left 18 packs with drafts behind their
// live files.
//
// The fix: every successful publish records SHA-1 of the bytes it wrote
// (`published_body_sha1`). The next publish re-reads the live file and
// refuses with a 409 when the live bytes match neither the recorded baseline
// (something changed them out-of-band) nor the draft being published (which
// would make this publish a byte-identical no-op). `force: true` opts out
// explicitly, and `syncDraftFromLive` heals a diverged draft from the live
// file students actually see.

import { parseExpectedUpdatedAt } from "./core";

/** SHA-1 hex digest — change-detection fingerprint only, never security. */
export async function sha1Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Best-effort item count across the MCQ/written engines. -1 when the body
 *  is not JSON or holds no countable arrays (library/video binaries). */
export function countPackItems(body: string): number {
  let j: any;
  try {
    j = JSON.parse(body);
  } catch {
    return -1;
  }
  if (!j || typeof j !== "object") return -1;
  let n = 0;
  let seen = false;
  if (Array.isArray(j.questions)) { n += j.questions.length; seen = true; }
  if (Array.isArray(j.passages)) {
    seen = true;
    for (const p of j.passages) if (Array.isArray(p?.questions)) n += p.questions.length;
  }
  if (Array.isArray(j.emqs)) {
    seen = true;
    for (const e of j.emqs) if (Array.isArray(e?.stems)) n += e.stems.length;
  }
  if (Array.isArray(j.prompts)) { n += j.prompts.length; seen = true; }
  return seen ? n : -1;
}

export interface LiveCheck {
  diverged: boolean;
  liveItems: number;
  newItems: number;
}

export async function checkLiveDivergence(args: {
  storedSha: string | null | undefined;
  liveBody: string | null;
  newBody: string;
  force?: boolean;
}): Promise<LiveCheck> {
  const liveItems = args.liveBody == null ? -1 : countPackItems(args.liveBody);
  const newItems = countPackItems(args.newBody);
  const pass: LiveCheck = { diverged: false, liveItems, newItems };
  if (args.force === true) return pass;
  // No baseline yet (adopted packs, pre-migration rows): this publish only
  // records it. Nothing to compare a missing live file against either —
  // publishing recreates it, which is the desired recovery.
  if (!args.storedSha || args.liveBody == null) return pass;
  if ((await sha1Hex(args.liveBody)) === args.storedSha) return pass;
  // Byte-identical re-publish: nothing would change for students, so there
  // is nothing to lose. This is also what makes publish-after-sync pass
  // without recording anything extra at sync time.
  if ((await sha1Hex(args.newBody)) === (await sha1Hex(args.liveBody))) return pass;
  return { diverged: true, liveItems, newItems };
}

function fmtCount(n: number): string {
  return n < 0 ? "an unknown number of" : String(n);
}

/** 409 message. Starts with "Refusing to publish: " so the HTTP layer maps
 *  it to 409 like the silent-move guard. Counts ride in the message because
 *  the admin dialog has no other channel for them. */
export function liveDivergenceMessage(r2Key: string, check: LiveCheck): string {
  return (
    `Refusing to publish: the live student file "${r2Key}" changed since the last publish ` +
    `(a direct hotfix or an upload outside the draft flow). ` +
    `The live file holds ${fmtCount(check.liveItems)} items; the draft being published holds ${fmtCount(check.newItems)}. ` +
    `Load the live version into the draft first, or re-publish with explicit force consent — ` +
    `a blind publish would silently delete the live-only content.`
  );
}

export interface DraftStore {
  r2Get(key: string): Promise<string | null>;
  r2Put(key: string, body: string): Promise<void>;
  db: {
    prepare(sql: string): {
      bind(...args: unknown[]): { first(): Promise<any>; run(): Promise<any> };
    };
  };
  draftKey(base: string): string;
}

/** Heal a diverged draft from the live student file — the bytes students
 *  actually see, never the per-object published slot (a refused publish can
 *  leave the slot ahead of the file, so the slot is not ground truth).
 *  Throws SYNC_NO_KEY (never published), SYNC_NO_LIVE (file missing), or
 *  SYNC_STALE (expectedUpdatedAt mismatch, with the current stamp) — callers
 *  map these to 400/404/409 or ToolErrors. */
export async function syncDraftFromLive(
  store: DraftStore,
  obj: { id: string; r2_key_base: string; published_r2_key?: string | null },
  expectedUpdatedAt?: unknown,
): Promise<{ updatedAt: number; bytes: number }> {
  const liveKey = obj.published_r2_key ?? null;
  if (!liveKey) {
    throw new Error("SYNC_NO_KEY: this pack was never published, so there is no live file to load — edit the draft instead");
  }
  const live = await store.r2Get(liveKey);
  if (live == null) {
    throw new Error(`SYNC_NO_LIVE: the live student file "${liveKey}" is missing — it may have been deleted out-of-band`);
  }
  const stamp = Date.now();
  // ""/null used to read as "no token" and heal over newer edits.
  const want = parseExpectedUpdatedAt(expectedUpdatedAt);
  if (want === null) throw new Error("SYNC_STALE: expectedUpdatedAt must be an integer stamp");
  if (want !== undefined) {
    const swapped: any = await store.db
      .prepare("UPDATE content_objects SET updated_at = ? WHERE id = ? AND updated_at = ?")
      .bind(stamp, obj.id, want)
      .run();
    if (((swapped as any)?.meta?.changes ?? 0) === 0) {
      const fresh: any = await store.db.prepare("SELECT updated_at FROM content_objects WHERE id = ?").bind(obj.id).first();
      throw new Error(`SYNC_STALE: this pack changed since you read it (current updated_at ${fresh?.updated_at ?? "unknown"}) — reload and retry`);
    }
  } else {
    await store.db.prepare("UPDATE content_objects SET updated_at = ? WHERE id = ?").bind(stamp, obj.id).run();
  }
  await store.r2Put(store.draftKey(obj.r2_key_base), live);
  return { updatedAt: stamp, bytes: live.length };
}
