# Source-reading guards

Some tests here assert on source text rather than behaviour: they read a file as
a string and look for a call, a message or the absence of one. They exist where
the property cannot be observed at run time (an ordering, a missing bypass, a
second copy of state).

They have one failure mode, and it bit twice in the seam refactor:

- **Positive assertion pinned to one file.** The code moves and the guard goes
  red. Loud, cheap to fix, and it does its job until then.
- **Negative assertion pinned to one file.** `expect(source).not.toContain(x)`
  passes trivially once the file no longer contains the code the assertion was
  about. Silent, and it is the shape that lets a boundary become fiction.

## Rule

1. Prefer every source file over one named file:

   ```ts
   const ALL_SOURCES = import.meta.glob("../*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
   ```

   This is the pattern that survives a move. `sync-kind-scan-guard.test.ts`,
   `asset-copy-report.test.ts`, `content-serve-headers.test.ts` and
   `sync-push-sabotage.test.ts` all use it.

2. When the assertion really is about one file, assert that the file is the one
   you think it is before asserting anything about its contents: a marker slice
   must prove it found its region (`start > -1`, length sanity), and an
   ownership assertion should name the owning file explicitly
   (`expect(owners).toEqual(["../content.ts"])`).

3. A negative assertion about where something is *not* must also assert that it
   is *somewhere*: `not.toContain` plus a count over all sources, never
   `not.toContain` alone.

## Still pinned to a single file

Known, not yet generalised. Each is correct today; each needs checking against
the code's new home when its subject moves.

| Guard | Reads | Note |
| --- | --- | --- |
| `browser-plane-guards.test.ts` | `index.ts?raw` | positive only |
| `content-edit-route.test.ts` | `index.ts?raw` | positive only |
| `qbank-stats-read-gate.test.ts` | `index.ts?raw`, `analytics.ts?raw` | positive only |
| `rate-limit-wiring.test.ts` | `index.ts?raw`, `ai.ts?raw`, `analytics.ts?raw` | 5 negative assertions: the ones to check first when routing moves out of `index.ts` |
| `cors-allow-headers.test.ts` | `http.ts?raw` | positive only; the header list lives there |
| `ai-assistant.test.ts` | `mcp/tools.ts?raw` | 5 negative assertions on the tool surface |
| `media-token-scope.test.ts` | `index.ts?raw`, `pack-access.ts?raw`, plus a glob | 3 negative assertions; already partly generalised |
| `sync-tombstone-matrix.test.ts` | `src/lib/osler/storage.ts?raw` | positive only; the local store is the subject |
