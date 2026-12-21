// Two ways a sync push used to lie to the client about what it did.
//
//   1. A document that went over a size ceiling refused the whole push with an
//      error that named no kind, so the client could not tell which document to
//      quarantine: it re-sent the same body and failed identically forever, and
//      every other kind in that body never landed.
//   2. A kind present but not an object (`"qbank": "…"`, a truncated body) was
//      skipped in silence — the response said the push succeeded while that
//      kind never synced.
//
// The size half has a twist worth pinning: EVERY kind is segmented now, so the
// plain-document ceiling ("too large after merge") can no longer fire — the
// reachable refusal is the per-segment stored-size one. Both name their kind,
// and the first test here fails the day a new kind is added outside
// SEGMENTED_KINDS, which is the day that dead branch becomes live again.

import { describe, expect, it } from "vitest";
import { sourceMap } from "./source-text";
import { SEGMENTED_KINDS } from "../sync-orchestrator";
import { SYNC_KINDS } from "../sync-docs";
import { splitValidPushKinds } from "../sync-store";
/** Every source file, not sync-store.ts: these two refusals moved there from
 *  index.ts once already, and a guard pinned to the file they happen to live in
 *  goes red on the next move without the behaviour it protects changing. */
const ALL_SOURCES = sourceMap(import.meta.glob("../*.ts", { query: "?raw", import: "default", eager: true }));
const storeSource = Object.values(ALL_SOURCES).join("\n");

describe("every sync kind is segmented", () => {
  it("so the plain-document ceiling is unreachable and the segment one is the live check", () => {
    const unsegmented = SYNC_KINDS.filter((kind) => !SEGMENTED_KINDS.has(kind));
    expect(unsegmented).toEqual([]);
  });
});

describe("both size refusals name the document", () => {
  it("the plain-document ceiling carries `kind`", () => {
    expect(storeSource).toContain('error: "Progress document is too large after merge", kind, bytes: mergedBytes');
  });

  it("and so does the stored-segment ceiling", () => {
    expect(storeSource).toContain('error: "Progress document is too large to store",\n            kind: pending.kind');
    expect(storeSource).toContain('kind: pending.kind,\n          bytes: encoder.encode(compressedB64).length');
  });
});

describe("a malformed kind is reported, not skipped", () => {
  it("names a kind whose entry is not an object", () => {
    for (const bad of ["truncated", 42, ["records"], true]) {
      const { pushKinds, kindErrors } = splitValidPushKinds({ qbank: bad });
      expect(pushKinds).not.toContain("qbank");
      expect(kindErrors.qbank).toBeTruthy();
    }
  });

  it("still treats an absent kind as absent, not as an error", () => {
    const { pushKinds, kindErrors } = splitValidPushKinds({ flashcards: { records: {} } });
    expect(pushKinds).toEqual(["flashcards"]);
    expect(kindErrors).toEqual({});
  });

  it("keeps the valid kinds when one kind is malformed", () => {
    const { pushKinds, kindErrors } = splitValidPushKinds({
      qbank: "truncated",
      flashcards: { records: { a: { reviewCount: 1 } } },
    });
    expect(pushKinds).toEqual(["flashcards"]);
    expect(Object.keys(kindErrors)).toEqual(["qbank"]);
  });
});
