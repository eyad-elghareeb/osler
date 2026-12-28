# Osler — Midterm Update

**Release date:** 2026-11-23  
**Scope:** all work in `bf4e1d9..main` (2026-11-19 → 2026-11-23), merged to `main` in `871f8cc`, with the final mirror fix in `4b485b7`.  
**Instance parity:** every shared commit in this range was mirrored to `osler-mu61`; `check-instance-parity.mjs` reports 145/145 shared files identical.

This report groups the changes by what they mean for learners, admins and operators. Commit-level detail remains in `git log`.

---

## Highlights

- Admins can **manually order folders and packs**; the saved order is what students see.
- **Preview before publish**: the editor and review queue run the real quiz player against unsaved drafts, with draft images inlined and per-question answer analytics.
- **Wrong & Flagged** is a single tree of folders → packs → real questions, with a resolution picker, full-question preview and PDF export of selected records.
- A lighter **student dashboard**: weekly streak rhythm, a Today panel, insight widgets and dependency-free trend charts.
- **Article embeds**: sandboxed iframe/widget blocks in the reader and editor, preserved in PDF exports.
- **Social/share cards**: exam podium, top learners and progress cards are generated from data through one reusable composer.
- **Measured performance work**: `/qbank` first load 553 → 474 KB gzip; global first load 462 → 433 KB gzip; Lighthouse 62/64 → 66/66; the slow-Worker LCP penalty of ~16 s was removed.
- **Analytics off the request path**: twice-daily precomputed answer stats, canonical edge cache keys, and a three-theme admin analytics tab.
- **Hardening**: verification-token rollback, account-deletion PII scrub, newest-wins imports, cross-tab session fixes, content-language-driven RTL, and a large accessibility/mobile pass.
- **Docs opened up**: slim README, Arabic README and full setup guide, hosting-cost and agent guides, MCP curriculum fix, and an updated Tauri desktop admin.

---

## Privacy, compliance & consent

- Privacy policy rewritten around the real system: local-first storage, privacy-preserving telemetry (DNT/GPC, opt-out, PII scrubbing, rotating session IDs), and the actual third parties (Cloudflare, Google OAuth/Gemini, PeerJS, video providers, transactional email, self-hosted fonts). Added sections on AI data use, international transfers and updated retention.
- Factual corrections: removed the WebAuthn claim, corrected audit-log retention to 365 days, reworded ticket retention to match soft deletes, identified the Gemini key as the user's own synced key, and disclosed the EMQX MQTT broker and first-party video storage.
- New **Settings → Privacy & Analytics** section with a real opt-out toggle, status hints for DNT/dev/no-backend, a link to the policy, and immediate restart of the flush timer when re-enabled. Registered for deep links and global search.
- EN/AR consent notice updated to disclose opt-in anonymous telemetry and name the exact control path; the in-app policy is kept in sync with the docs copy.
- Privacy status reflects the *effective* state under DNT/dev/no-cloud and re-checks after config loads.

## Admin & content workflow

- **Folder-scoped Select All** moved into the shared content browser. It selects only the packs under the folder on screen (whole tree at root); admin export reuses it, duplicate uids are deduped, and only selectable engines can be toggled.
- **Manual ordering** of folders and packs from the Content Studio context menu *and* the folder detail panel (the touch path). Ranks persist in config `contentOrder` and are honored by worker manifest regeneration and the local generator, with alphabetical tie-breaking. Hidden while searching and at sibling boundaries; writes are serialized; transient config read failures no longer wipe ranks.
- **Student preview** drives the real `QuizView` from a synthetic session, using the unsaved editor body or a pending review object. A preview mode makes it self-contained, draft images are inlined as data URIs, and the action is also available in the publish dialog. Scoped to question packs.
- **Question answer analytics** in the editor: per-option percentages, correct rate, stale-count/flag warnings and a "Fix" action that scrolls to and expands the nested row. Available only for managed packs.
- **Review flows hardened**: staged listing failures keep results visible with inline retry; Retry actually re-fetches staged uploads; preview spinners clear on every path; effective landing select works for content admins; staged-scan outages surface instead of looking empty.
- Admin chrome: current-section label and grouped actions in the top bar, grouped dashboard KPIs, shared primitives and semantic soft tokens, fixed mobile layouts/title wrapping, RTL-mirrored Content Studio sheets, larger touch targets and accessible names on mobile actions.
- The 2,585-line exams admin was split into focused modules; the card studio and account-conflict dialog moved behind lazy wrappers.

## QBank & study tracker

- Wrong & Flagged was rebuilt: two lanes with a spring `SegmentedControl` and resolution picker first, then one combined tree that reveals the actual questions beneath each pack. "Include dismissed" lives in a collapsed behavior section; manual choices are restored, not persisted. The selection/review bar sits below the tree.
- Expanding a pack prefetches its content so question rows show real stems.
- The start-session modal's progress picker now feeds the pool filters (counts, empty-filter warning, auto-block preview and launch cap) and is collapsed by default.
- One shared answered predicate drives the navigator, dot map, pacing, breakdowns, missed review and score history. Skipped-but-revealed MCQs are no longer counted answered; key-stripped exam selections and written drafts are.
- Quiz UI direction follows the **content language**, not the site language: Arabic content in an English UI gets full RTL chrome, and English content stays LTR in an Arabic UI.
- Kanban manual order survives cloud pulls and file imports. Library-pack notifications open via `?uid=` so the hub resolves the pack's first article.
- Fixed results counts, exam reveal haptics, navigator/focus regressions, written answers and OSCE debrief.
- Added full-question preview and PDF export for selected Wrong & Flagged records, with correct failure signalling and Arabic language carried into the export.

## Dashboard, insights & PDF

- Streak card leads with a weekly rhythm strip, best streak, today's accuracy and a next-milestone bar; the 14-day chart is one small spring-rotating button away.
- New Today side card: due reviews, weakest topic and next exam, each row hidden when empty.
- Insight widgets for weekly study time, real accuracy trend and outstanding tracker tasks, using dependency-free SVG curves with percentage-point labels.
- Removed the featured-articles section; cleared/deleted records are excluded from streak, activity and due tallies so a reset clears the dashboard immediately.
- PDF: per-page answer strips and admin branding controls (cover logo, footer note, collaboration text). Article embeds and widget placeholders now survive PDF export. Export failure contracts, fonts and text extraction hardened.

## Article embeds & reader

- Sandboxed iframe and widget embeds in library articles, rendered by one Milkdown atom node view in both editor and student reader. Insert from the top bar or `/embed`, `/iframe`, `/widget`.
- Dialog generates HTTPS-only iframe markup with a mandatory title, lazy loading, `no-referrer` and a sandbox; relaxed presets require a known embed URL path and warn on mismatch. The reader re-validates every embed before building DOM.
- Markdown sanitizer hardened against out-of-range numeric entities, control characters, escaped colons and autolink decoding.
- Reader spacing, list markers, the leaked link tooltip and table spacing fixed; KaTeX CSS kept global after the editor CSS split. Staged/draft article images now resolve through authenticated asset URLs, and the editor keeps canonical `images/...` refs in the document.

## Social & share cards

- Data-driven builders turn exam top-3, top learners and student progress into a `CardSpec`, with an optional ranked stat block, a pre-filled/compact `CardStudio` mode and a reusable composer dialog.
- Exam scores get a top-three podium with "Make card"; the analytics Top learners panel gets the same action.
- Top learners now use a genuine 30-day window with an all-time fallback notice on older workers.
- Safari download bug fixed via the shared delayed-revoke helper; collision-prone ids replaced; sub-11px labels raised; shrink-to-fit/chip geometry prevents overflow.

## Performance & bundle size

- Milkdown lazy-loaded on `/notes` (removes a 673 KB first-load chunk); exams admin split; always-mounted lazy wrappers reverted to static imports once their byte cost was shown to be nil.
- RouteGuard no longer waits on cloud config at boot; session restoration reads same-origin static config. An idle 2.9 MB PDF-font warm-up was removed and Milkdown/KaTeX CSS split into the editor's dynamic chunk.
- framer-motion features lazy-loaded through `LazyMotion` across 79 files: 462 → 433 KB gzip on first load and lower TBT.
- QBank session and results views deferred from the hub: `/qbank` first load 553 → 474 KB gzip.
- Eight woff2 families self-hosted; no Google Fonts fetch in dev/build.
- Measurement notes: Lighthouse 12, headless Chrome, mobile emulation, local static server, cold cache (framework-alternatives research note removed in the wave-6 cleanup; the numbers above are the record).

## Worker, cloud & infrastructure

- Precomputed answer stats on a twice-daily cron in a bounded telemetry-DB cache, with the privacy gate applied server-side and live aggregation as a fresh-install fallback; admins keep the raw view.
- Canonical edge cache keys for content/manifests/version so a publish evicts them instead of waiting on TTL; optional KV config cache with write invalidation; `worker.cache` flags default on.
- Stage 2 services, all default off or absent: Turnstile, a separate qstats rollup, free logs/traces, optional Analytics Engine mirror, optional Queue email fan-out, optional AI Gateway routing (BYOK preserved), and Cloudflare Email Sending as highest-precedence provider.
- Analytics Engine read path for overview, timeseries, web vitals, top pages, errors, API performance and AI usage, with per-query caching and null-on-failure fallback to D1.
- `worker.paidPlan` sizes bulk ledgers to 900 without redeploy.
- MCP curriculum sync fixed: full document plus `view:summary`, 60 s R2 cache with write invalidation, link validation, and `tracks` preserved on write.
- Manifest ordering honors admin ranks; stale ranks cleared; failed config reads no longer wipe them.
- Verified-email resend uses a fresh token with rollback; account deletion scrubs PII; audit CSV exports guard formula injection; scheduled cron items fail in isolation.
- Final bug hunt: audit-chain timestamp/pruning, session refresh CAS with compensation, both-elapsed schedule windows scoped to drafts, web-vitals zero handling, boot timeout, stale content-version fallback, SW precache freshness, logout resurrection guard, and admin save/submit dirty-flag races.

## i18n, RTL, mobile & accessibility

- Natural Egyptian Arabic copy across README, setup guide, settings, privacy notice, admin analytics and the desktop admin; technical terms kept in English.
- OSCE debrief fully localized with EN/AR parity and RTL chevrons; remaining hardcoded labels localized.
- RTL: quiz chrome follows content language; Content Studio sheets mirrored; pass gradients and icons mirrored.
- Lab category tabs got `type="button"`, `aria-pressed` and selection haptics; resize handle label localized; nested-button hydration error fixed; mobile admin actions got accessible names; raw `env(safe-area-inset-top)` reads replaced with the WCO-aware variable; desktop segmented height and mobile scroll behavior restored.

## Docs, OSS readiness & desktop admin

- README slimmed to an entry point; capability detail moved to `docs/overview.md`. New hosting-cost, agent-setup, Arabic README/docs index/full setup guide, translation convention and a canonical docs re-index.
- Tauri admin caught up with web config and curriculum changes: Config Editor preserves `tree`/`tracks`, generator skeleton and Gemini default refreshed, desktop guide corrected.
- Gemini model lists consolidated; Gemini 4 family added, deprecated `gemini-2.5-flash` dropped, OSCE voice models refreshed.
- Research/decision docs for Workers+vinext migration, Cloudflare caching/adoption, and frontend performance alternatives.

---

## Operational notes

- New config surfaces: `contentOrder`, `worker.cache` flags, `worker.paidPlan`, and optional KV/Analytics Engine/Queue/Email Sending/AI Gateway/Turnstile bindings. Paid surfaces default off or absent.
- New D1 migrations for the question-stat cache and its minimum-sample gate; rollup cron runs at 00:00/12:00 UTC.
- `curriculum_write` now requires `uid` and preserves `tracks`; `curriculum_read` returns the full document plus `view:summary`.
- The privacy policy and consent notice changed materially; Settings gains a Privacy & Analytics opt-out toggle. DNT/GPC are honored.
- Fonts are self-hosted woff2; KaTeX CSS is global again after the editor CSS split.
- Vinext/hosting migration remains a recorded decision, **not enacted**; `osler-mu61` was mirrored with the existing build chain.

## Release verification

- Build, lint, TypeScript, i18n parity, theme/color audits, button-fill audit, heavy-library audit, PDF smokes and 693 worker tests pass on both instances.
- osler-mu61: all 134 shared commits mirrored, parity clean, instance build/smokes/worker tests pass, `main` pushed.
- The staged mirror script was fixed to write binary assets verbatim so WOFF2/PNG files cannot be corrupted during future mirrors.

## Social media package

Ready-to-post assets and copy live in [`docs/social/midterm-update/`](social/midterm-update/README.md): X, LinkedIn, Instagram and Story graphics plus EN/AR captions and hashtags.
