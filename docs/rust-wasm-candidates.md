# Rust / WASM candidates (deferred)

Status: **deferred, decision record only — with one landed exception.**
Section 4.2 (Arabic search tokenisation) graduated on 2026-12-25: the
kernel is wired into batch indexing behind the `SEARCH_INDEX_WASM` Worker
var (default off, TypeScript fallback per document; see that section).
Nothing else in this document is scheduled, and no migration has started.
It records where Rust or
WebAssembly could plausibly help Osler later, what evidence would justify
starting each piece, and what would make it a bad idea — so a future
decision starts from measurements instead of enthusiasm.

Written against `dev` at `a87bdb9b` (2026-12-24). Numbers below that come
from the tree were counted on that commit; numbers from the micro-benchmark
in §6 are labelled with their caveats and prove feasibility only.

## 1. The headline decision: do not migrate the Worker

The Cloudflare Worker (`cloudflare/worker/src/`, about 45,800 lines of
TypeScript across its top-level modules on the commit above; roughly 55k
lines including tests and subfolders) stays TypeScript.

Why:

- **It is I/O-bound, not CPU-bound.** The hot paths wait on D1, R2, KV and
  upstream APIs. Rewriting the waiting in Rust does not make the waiting
  faster; it only changes the language the waiting is expressed in.
- **The rewrite surface is the whole product.** Auth, sync merge,
  entitlements, cohort scoping, metering and exams all live there, with
  tests that encode years of edge cases. A port re-opens every one of
  those decisions for no user-visible gain.
- **`workers-rs` risk is real.** The Rust Workers SDK has historically had
  Durable Objects memory-leak issues and lags the TypeScript runtime APIs.
  Betting the backend on it trades a known, tested stack for a smaller
  ecosystem with worse debugging.
- **Rule 12 applies:** do not rewrite; patch, harden and consolidate in
  place. A Worker port is the largest possible violation of that rule.

The same reasoning rejects migrating the frontend (React/Next PWA — the
browser is the runtime, and WASM does not replace DOM/React work),
`cloudflare/ai-worker`, `cloudflare/email-worker`, and the lite/static
paths. None of them are candidates, now or later, unless their workload
shape changes fundamentally.

What *is* worth recording is the small set of places where the work is
genuinely CPU-shaped, self-contained, and measurable. Those are below, in
priority order.

## 2. Decision criteria (apply to every candidate)

A candidate graduates from this document to a branch only when **all** of
these hold:

1. **Measured pain.** A profile, a CI timing, a Worker CPU-time bill, or a
   user-visible latency number names this code — not a hunch that Rust is
   "faster". The measurement is recorded in the PR that proposes the work.
2. **Self-contained boundary.** The piece takes bytes/JSON in and returns
   bytes/JSON out, with no D1/R2/auth/entitlement logic inside it. If the
   boundary needs ten callbacks into TypeScript, the boundary is wrong.
3. **Parity tests exist first.** The current TypeScript behaviour is pinned
   by tests (golden files or property tests) that the Rust version must
   pass unchanged, including Arabic/RTL edge cases where relevant.
4. **The win survives the boundary.** WASM call overhead, copying payloads
   across the JS/WASM boundary, bundle size and cold-start cost are
   measured, not assumed away. A 3x kernel that spends its win on copying
   is a 1x product change with a second toolchain.
5. **One toolchain cost is paid once.** The first WASM kernel pays for
   `wasm-pack`/build wiring, CI caching and contributor docs. Later kernels
   are cheaper; the first one must justify the whole setup.
6. **Rollback is trivial.** The TypeScript implementation stays behind a
   flag until the Rust path has run in production shape (or a faithful
   local trial) — deleting the fallback is a separate, later decision.

If a candidate cannot state its entry measurement in one sentence, it
stays in this document.

## 3. Candidate 1 — `.apkg` export builder, Rust/WASM from day one

**Why this one is first:** it is the only candidate that is *new code*, so
there is no port and no parity debt. The queue already exists
(`POST /v1/exports`, bounded to five pending per account) and the design —
card source, entitlement checks at build and download, media/size caps,
download route, cron/queue consumer instead of inline building — is
already written in [`paid-access.md`](./paid-access.md) § "The `.apkg`
export builder". An `.apkg` is a zip containing a SQLite collection, so
the builder is exactly the CPU-shaped, byte-in/byte-out work Rust is good
at: SQLite writing, zip compression, media hashing, bounded memory.

**Entry criteria / measurement gate:**

- The product numbers in `paid-access.md` are decided (media cap, card
  cap, expiry) and the card source question is answered. Until then there
  is nothing to build in any language.
- A spike (below) produces an `.apkg` that Anki itself imports, from a
  synthetic 1,000-card deck with media, inside Worker CPU/memory limits
  or in the queue consumer's budget.

**Risks:**

- SQLite-in-WASM size and licensing of the chosen crate; bundle growth on
  a Worker that also serves the app.
- Entitlement logic must stay in TypeScript around the builder — the
  builder receives an already-filtered card set and must never decide who
  may export what.
- Format drift: Anki's schema versions. Pin the target version and test
  import against a real Anki, not just "the zip opens".

**Rough effort:** spike 1–2 days; production builder with caps, expiry,
R2 cleanup and tests 1–2 weeks, most of it the surrounding product logic
that exists in any language.

**First spike:** a standalone Rust crate (outside production paths) that
takes a JSON card list and emits a minimal valid `.apkg`; verify by
importing into desktop Anki; record output size, build time and WASM
bundle size. No Worker wiring.

## 4. Candidate 2 — small WASM kernels inside the current Worker

These stay *inside* the TypeScript Worker as narrow kernels. Each one is
deferred until its measurement gate fires; none is approved by this
document.

### 4.1 PDF text extraction (`unpdf`)

- **Why:** PDF parsing is CPU-heavy, input is untrusted bytes, and the
  current path (`unpdf` in `cloudflare/worker/package.json`) already has
  metering and caps around it — a sign it is expensive enough to meter.
- **Gate:** Worker CPU-time or timeout data showing extraction is a top
  cost, or a class of PDFs the current parser fails on that a Rust parser
  (e.g. `lopdf`-based) handles.
- **Risks:** PDF parsers differ in text order and Arabic shaping; output
  parity is the hard part, not speed. Untrusted-input parsing in WASM is
  sandboxed, which is a genuine plus.
- **Effort:** spike 2–3 days (parity corpus first); production 1–2 weeks.
- **First spike:** run both parsers over a fixed corpus of Arabic/English
  PDFs, diff extracted text, record CPU time per page.

### 4.2 Arabic search tokenisation / indexing

- **Why:** `cloudflare/worker/src/search-index.ts` (about 1,680 lines) and
  `search-normalise.ts` (about 360 lines) do Arabic normalisation
  (diacritics, tatweel, letter folding) and index building over every
  pack — pure text CPU work with a clean boundary. The same normalisation
  exists client-side (`src/lib/osler/search-normalise.ts`), so one Rust
  kernel could eventually serve both, ending a duplication.
- **Gate:** index-build time or search latency measured as a problem at
  real pack sizes, or a correctness bug caused by the two normalisers
  drifting apart.
- **Spike result (2026-12-24, round 13):** a dependency-free Rust kernel
  (`wasm32-unknown-unknown`, 19,681 B raw / 7,801 B gzip; JS keeps NFKC,
  lone surrogates fall back to TS) reproduced `foldText`/`indexText`
  **exactly** over 20,038 parity cases x 2 modes (38 hand cases plus
  20,000 deterministic fuzz strings; 0 failures), and measured, boundary
  copying included, Node 24 at low load: index 2 KB doc 171 -> 40 us
  (4.3x), 20 KB doc 1.47 -> 0.39 ms (3.7x), 40-doc chunk (one
  `insertPackDocs` D1 batch) 6.28 -> 1.82 ms (3.4x), 1,000-doc pack
  180 -> 47 ms (3.8x). Per-query folding is already ~4 us, so the value
  is batch indexing only. The normaliser has not changed since
  2026-12-18, so the parity corpus still pins current behaviour.
  **Not merged then:** production wiring was unverified (wrangler
  `CompiledWasm` import, CI wasm32 build step, TS fallback flag per
  section 2.6, repo parity tests, workerd-shaped timing).
- **Wired (2026-12-25, `dev` base `5d82170f`):** the kernel now lives at
  `cloudflare/worker/src/search-fold/kernel.rs` with the compiled
  `search-fold.wasm` committed beside it (19,681 B raw / ~7.8 KB gzip;
  rebuild with `npm run build:search-fold` in `cloudflare/worker`, one
  rustc invocation, byte-reproducible — so deploys, CI and instance
  updates need no Rust toolchain, and the file rides the core sync under
  `cloudflare/worker/src`). The glue (`src/search-fold-wasm.ts`) imports
  it as a `CompiledWasm` module — no `[[rules]]` block needed, which
  matters because instance `wrangler.toml` files are protected from core
  sync — instantiates lazily, and returns null on lone surrogates, a
  refused module or a trap. `prepareDoc` in `search-index.ts` is the only
  caller, and only when the Worker var `SEARCH_INDEX_WASM` is exactly
  `"true"`; absent/`"false"` (the shipped default) and every null are the
  TypeScript fold, so rollback is deleting one var. Query folding and
  snippets stay in TypeScript. Parity is pinned in the worker suite
  (`search-fold-wasm.test.ts`: hand cases + 20,000 deterministic fuzz
  strings x 2 modes, exact equality, plus a flag-on refresh writing the
  same rows TypeScript writes). Measured before/after with boundary
  copying included, interleaved medians: Node 24 against the real repo
  TypeScript, prepare-batch-40 (fold title + index body) 27.5 -> 5.9 ms
  (4.7x), 1,000-doc pack 728 -> 191 ms (3.8x); in workerd (vitest pool,
  two runs), batch-40 30.8/19.4 -> 8.3/5.6 ms (3.7x/3.5x), 1,000-doc pack
  1,007/835 -> 294/148 ms (3.4x/5.7x). The win survived the boundary and
  the runtime, so it merged dark: enabling it on an instance is setting
  `SEARCH_INDEX_WASM = "true"` and redeploying the Worker.
- **Risks:** normalisation is behaviour, not just speed — a subtle folding
  difference changes what students find. Golden-file parity over Arabic
  corpora is mandatory. Payload copying across the boundary can eat the
  win for small queries; this kernel only makes sense for batch indexing,
  not per-keystroke search.
- **Effort:** spike 1–2 days; production about a week including parity
  tests.
- **First spike:** the micro-benchmark in §6 is the seed — extend it to
  the real normalisation rules and a real pack, in WASM, with boundary
  copying included in the timing.

### 4.3 Content-pack compression / validation

- **Why:** pack import validates and compresses large JSON/media bundles;
  `content-validation.ts` and the bundle-import path are CPU work over
  untrusted input, again with a clean boundary.
- **Gate:** import latency/timeouts at real pack sizes, or validation
  rules that need to run identically in the Worker, the native app and
  CI (one Rust implementation, three callers).
- **Risks:** validation error messages are user-facing and i18n'd; the
  kernel must return structured error codes, never prose.
- **Effort:** spike 1–2 days; production about a week.
- **First spike:** validate + compress the largest demo pack both ways;
  compare time, output bytes and error parity on deliberately broken
  packs.

### 4.4 Sync merge

- **Why:** per-record merge (timestamp LWW, union kinds, flashcard
  counters) is deterministic pure logic over JSON documents, and it is
  the code where a bug loses student data — Rust's type system is
  attractive there.
- **Gate:** a merge correctness incident, or measured merge CPU at large
  document sizes. Speed alone does not justify touching this code.
- **Risks:** highest of any candidate. The current merge semantics are
  load-bearing for old instances (delta push safety depends on them);
  any port must be byte-identical on the existing test corpus, including
  tombstones and clock-skew cases. This is a correctness project that
  happens to be in Rust, not a performance project.
- **Effort:** spike 2–3 days (property tests against the TS merge);
  production 2+ weeks with shadow-running.
- **First spike:** property-test harness only — generate random record
  sets, merge in both implementations, diff. No production wiring until
  the harness is boring.

### 4.5 Analytics / qbank analysis

- **Why:** `analytics.ts`, `ae-analytics.ts` and the qbank-analysis
  aggregation crunch attempt history into statistics — batch CPU work
  that grows with every student.
- **Gate:** dashboard/admin latency or Worker CPU data naming aggregation,
  after cheaper fixes (caching, pre-aggregation in D1, narrower queries)
  have been tried and measured.
- **Risks:** most analytics pain is query shape, not arithmetic; a WASM
  kernel over badly-fetched data just crunches the wrong rows faster.
- **Effort:** spike 1 day; production 3–5 days per aggregation.
- **First spike:** profile one slow aggregation end-to-end and publish
  where the time actually goes before writing any Rust.

## 5. Candidates 3 and 4 — tooling and shared logic

### 5.1 Slow scripts/gates, selectively, to a Rust CLI

The repo has about 279 top-level `scripts/*.mjs` files and a prebuild
chain of 200+ steps. Most are fast source audits; a Rust port of the
chain as a whole would be a rewrite of the safety net, which is the worst
thing to destabilise.

- **Gate:** per-script timing (the chain runner already reports where
  time goes) naming a specific gate that costs real minutes in CI or
  locally. Port that one gate; leave the other 278 alone.
- **Risks:** a gate ported wrong is a gate that silently passes. The
  CLAIM rule applies unchanged: the Rust gate states what it runs vs
  reads, and must fail on a deliberately broken fixture before it
  replaces the `.mjs` original.
- **Effort:** 0.5–2 days per gate, depending on parsing surface.
- **First spike:** time the chain, pick the single slowest pure-source
  audit, port it behind the same npm script name, compare verdicts on
  clean and broken trees.

### 5.2 Expand `osler-core` shared logic

`crates/osler-core` (about 20,000 lines) already holds the native
Instance Manager's shared logic. The candidate is growing it *toward*
the other Rust surfaces above — e.g. pack validation or normalisation
living once in `osler-core` and being called from native, CLI and WASM —
instead of each surface re-implementing it.

- **Gate:** the second real consumer appears. One consumer is not a
  shared library; it is a folder.
- **Risks:** coupling release cadences (native app vs Worker) through a
  shared crate; keep the shared surface to pure functions with no I/O.
- **Effort:** incremental, per extracted module.
- **First spike:** none until candidate 1, 4.2 or 4.3 produces code worth
  sharing.

## 6. Micro-benchmark (feasibility only, 2026-12-24)

A deliberately tiny, own-code prototype was run outside production paths
to check that the tokenisation shape in §4.2 is even worth a spike. It is
**not** Osler code, not WASM, and not a measurement of the current search
index.

- **Workload:** synthetic corpus, 20,000 lines × 40 words of mixed
  Arabic/English medical vocabulary (9.6 MB, 800,000 tokens), normalised
  (strip diacritics/tatweel, fold إ/أ/آ→ا, ة→ه, ى→ي, lowercase) and
  token-counted. Identical algorithm in Node (regex-based) and native
  Rust (`rustc -O`, no dependencies). Both produced identical output:
  800,000 tokens, 26 distinct.
- **Result:** Rust runs landed around 1.5–3.2 s, Node runs around
  3.3–7.3 s across interleaved repetitions — roughly a 2x kernel-level
  advantage for a naive implementation of each.
- **Caveats, which are the point:** the VM was heavily loaded during the
  run (load average 15–22 on 4 cores), so absolute times are inflated
  and noisy; the Node version is a regex one-liner, not the tuned
  production normaliser; native Rust is not WASM (expect WASM to be
  slower than native and to pay boundary-copying costs this test does
  not include); and no `wasm32` target was installed on the machine, so
  no WASM number exists yet. Anyone quoting "2x" without these caveats
  is misquoting this document.

Conclusion the benchmark supports, and no more: the kernel shape is
feasible and a real spike (§4.2) would not be wasted effort *if* the
measurement gate fires first.

## 7. What would change this document

- A measurement from §2 landing in a PR (promotes one candidate).
- `workers-rs` maturing past the Durable Objects concerns, with evidence
  (reopens §1 — still needs a CPU-bound Worker to matter).
- The `.apkg` product numbers being decided (promotes §3 immediately,
  since it needs no port).
- A second consumer for shared logic (promotes §5.2).

Until one of those happens, the correct amount of Rust/WASM migration
work in Osler is zero, and this document is the whole deliverable.
