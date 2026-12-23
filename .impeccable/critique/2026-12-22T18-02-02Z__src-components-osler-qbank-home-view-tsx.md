---
target: Q-Bank hub
p3_count: 3
url: "http://localhost:8931/qbank/"
pr: 
title: "Q-Bank Studio"
total_score: 19
max_score: 40
na_heuristics: 
p0_count: 0
p1_count: 4
p2_count: 9
heuristics: [{"n":1,"score":2},{"n":2,"score":2},{"n":3,"score":2},{"n":4,"score":2},{"n":5,"score":2},{"n":6,"score":2},{"n":7,"score":2},{"n":8,"score":2},{"n":9,"score":2},{"n":10,"score":1}]
target_identity: "file:/home/hatch/workspace/projects/osler-impeccable/src/components/osler/qbank/home-view.tsx"
target_fingerprint: "sha256:aa90b2d655d035f1d96e93744726557dc594f43b6f348a7a4a795fe1a6b29cbb"
target_path: /home/hatch/workspace/projects/osler-impeccable/src/components/osler/qbank/home-view.tsx
timestamp: 2026-12-22T18-02-02Z
slug: src-components-osler-qbank-home-view-tsx
---
Method: dual-agent (A: 8c979fa4 · B: cbd5019b)

# Impeccable Critique — Q-Bank Hub (`/qbank`)

Diagnosis only. No design was changed in this pass. Screenshots of the screen as it
looks today (guest session, guide dismissed, light theme as first rendered):
`qbank-hub-390.png` and `qbank-hub-1280.png` alongside this report.

## Design Health Score

| # | Heuristic | Score | Key Issue |
|---|-----------|-------|-----------|
| 1 | Visibility of System Status | 2 | No resume/session status on landing (F1) |
| 2 | Match System / Real World | 2 | Subtitle promises OSCE/flashcards not present (F2) |
| 3 | User Control and Freedom | 2 | Cache remove is one tap, no undo (F10) |
| 4 | Consistency and Standards | 2 | Tabs lack tab semantics; broken count strings (F3, F6) |
| 5 | Error Prevention | 2 | Destructive toggle hides behind a checkmark (F10) |
| 6 | Recognition Rather Than Recall | 2 | Icon-only inactive tabs at narrow widths (F3) |
| 7 | Flexibility and Efficiency | 2 | No resume shortcut or recency path (F1) |
| 8 | Aesthetic and Minimalist Design | 2 | Equal-weight card wall, blank reserved space (F12) |
| 9 | Error Recovery | 2 | Dead-end empty state; misdiagnosed load toast (F8, F9) |
| 10 | Help and Documentation | 1 | One-shot walkthrough, no replay (F13) |
| **Total** | | **19/40** | **Poor (upper edge) — significant improvements needed** |

## Design Specificity Verdict

Category-typical, not Osler-specific. Strip the pack titles and this is any LMS deck
grid: icon-chip header, underline tabs, equal-weight cards with progress bars. The
Osler-ness lives in the data (attempted/accuracy rollups, offline cache state, Arabic
badge, gated Review/Exams tabs), not in layout or hierarchy. Nothing on the landing
surface expresses the product's promise — exam-focused, gap-finding,
"practice → feedback → targeted review": no next-best-action, no weakness signal, no
resume, no due count. A competitor could ship this screen unchanged.

**Deterministic scan:** `impeccable detect --json` on
`src/components/osler/qbank/home-view.tsx` (471 lines) returned `[]`, exit 0 — zero
anti-pattern findings. The detector does not judge layout or hierarchy, so a clean scan
coexists with the structural findings below; none are detector false positives because
there were no detector findings.

**Visual inspection:** rendered locally at 390×844 and 1280×800 (screenshots alongside
this report). First arrival is interrupted by an 11-step QBank guide overlay that dims
the hub; after dismissing it, the Custom tab is the landing pane, with Test Mode and
Source Packs as numbered steps and a Test Summary rail on desktop. On mobile the tab
labels collapse to icons for inactive tabs, and the bottom tab bar overlaps the first
pack card.

## Overall Impression

Clean, competent, and anonymous. The screen is a catalogue when the product knows
enough to greet a returning student with their next action. The single biggest
opportunity is F1: surface resume/next-action on the landing pane.

## What's Working

1. **Layout-stable loading** — skeleton mirrors the grid; reserved description/footer
   heights prevent CLS as content and progress hydrate.
2. **Honest gating** — Review/Exams tabs don't exist until configured; manifest failure
   is distinguished from an empty instance with a retry.
3. **Folder rollups + RTL care** — per-folder attempted/accuracy without loading pack
   JSON; chevron/back flips, Arabic badge, ٪-before-number formatting all handled.

## Priority Issues (ranked, classified)

1. **[F1 · P1 · real defect] No resume/next-action on landing.** `savedSessions` loads
   in `home-view.tsx` but only reaches Tracker. The highest-frequency intent requires
   recall plus a tab switch. Fix: slim resume strip above the grid when a session is
   in progress (title, answered/total, Continue) and count badges on Tracker/Review.
   Suggested command: /impeccable shape, then /impeccable layout.
2. **[F3 · P1 · real defect] Icon-only inactive tabs lose accessible names** below
   36rem container width; no `role=tablist/tab`, `aria-selected`, or arrow-key pattern.
   Fix: `aria-label` on every tab, proper tab semantics, clearer Custom icon.
   Suggested command: /impeccable audit.
3. **[F4 · P1 · real defect] Nested interactive PackCard** — `div[role=button]`
   contains a real `<button>` and an `<h3>`; folder `aria-label={title}` suppresses
   stats from announcement. Fix: card action on title or sibling overlay for cache
   control; full descriptive folder label. Suggested command: /impeccable audit.
4. **[F2 · P1 · real defect] Subtitle promises a different product** — "quizzes,
   banks, written prompts, OSCE stations, and flashcards" over a hub with no OSCE or
   flashcards, repeated over Tracker/Review. Fix: per-tab subtitle.
   Suggested command: /impeccable clarify.
5. **[F6 · P2 · real defect] Broken count strings** — folder cards show bare "Packs"
   with no number; folder header counts total packs as "packs started".
   Fix: use `packsCount`; relabel or compute started. Suggested command: /impeccable clarify.
6. **[F10 · P2 · real defect] Cache ✓ is a destructive toggle** — checkmark removes
   the offline copy on tap, no confirm/undo, 28px target, hardcoded English
   "Download for offline" bypassing i18n. Fix: i18n key, confirm/undo-toast, bigger
   hit area. Suggested command: /impeccable harden.
7. **[F8/F9 · P2 · real defect] Error surfaces mislead** — empty state instructs a
   search that doesn't exist on screen; every pack-load failure blames offline state.
   Fix: name the language filter as cause; branch toast on online/error type with retry.
   Suggested command: /impeccable harden.
8. **[F5/F7/F14 · P2 · taste call with real cost] Taxonomy is unexplained** — folders
   say "Start" but browse; engine type is icon+colour only; Tracker/Review/Custom
   overlap as three doors to remediation. Fix: folder footer "Browse", engine label
   chip, one-line descriptor per tab. Suggested command: /impeccable clarify.
9. **[F12/F13 · P2 · taste call] Column misalignment and walkthrough ambush** —
   header/tabs `max-w-7xl` vs content `max-w-5xl`; guide auto-opens 1.2s after first
   arrival with no replay. Fix: one column width; defer or opt-in guide with replay.
   Suggested command: /impeccable layout, /impeccable onboard.
10. **[F11/F15/F16 · P3 · taste call / polish] Accuracy always success-green** (38%
    and 92% identical), double `<h1>`, right-click-only export. Fix: neutral or
    threshold token; heading hierarchy; overflow menu. Suggested command:
    /impeccable polish.

**Already fine (preserve):** layout-stable skeleton and reserved heights; honest
Review/Exams gating; manifest-failure retry state; folder rollups; RTL mirroring,
Arabic badge, and ٪ formatting; detector scan clean (0 findings); numbered-step
structure of the Custom builder and the desktop Test Summary rail, which together make
session construction legible once a student is in it.

## Persona Red Flags

- **Medical student:** nothing answers "what should I study / where am I weak?" — no
  weakness, due, or exam-proximity signal; Review exposes correct answers inline
  instead of testing retrieval.
- **First-timer:** Custom/Tracker/Review unexplained at the decision point; subtitle
  promises OSCE/flashcards that never appear; folder "Start" doesn't start.
- **Accessibility:** icon-only tabs without reliable names, nested interactive card,
  colour/icon-only engine type, contrast-suspect muted "Start" text, double h1.
- **Mobile, interrupted:** icon-only tabs as sole wayfinding; no landing resume, so
  return feels like starting over; 28px cache toggle inside a tappable card.
- **Content admin:** right-click-only export; blank reserved description space is
  indistinguishable from a rendering bug; broken "Packs" count hides folder structure.

## Minor Observations

Pack percent text isn't clamped (>100% after a pack shrinks; NaN% at count 0). Long
pack titles truncate with no `title` fallback. Cognitive load: 5 of 8 checklist
failures (single focus, chunking, hierarchy, one-thing-at-a-time, minimal choices,
working memory) — extraneous load from undifferentiated options, not intrinsic task
difficulty.

## Questions to Consider

1. If the hub knows my in-progress session, wrong questions, and accuracy — why does
   it greet me like a stranger with a catalogue?
2. Tracker, Review, and Custom-only-wrong: which one would you delete, and what would
   actually be lost?
3. Is "Content" the right default tab for a returning student, or just the easiest
   to render?
4. What would this screen look like designed around an exam date instead of a folder
   tree?

## All Findings

| ID | P | H | Where | What | Fix |
|----|---|---|-------|------|-----|
| F1 | P1 | 1/6/7 | Hub landing | No resume/next-action; saved session invisible | Resume strip + tab count badges |
| F2 | P1 | 2 | Header subtitle | Promises OSCE/flashcards; wrong over Tracker/Review | Per-tab subtitle |
| F3 | P1 | 6/4 | Tab strip narrow | Icon-only tabs, no accessible name or tab semantics | aria-labels + tab pattern |
| F4 | P1 | 4/6 | PackCard | Nested interactive; folder label hides stats | Restructure card action |
| F5 | P2 | 2 | Folder cards | "Start" on a browse destination | "Browse" footer; Continue when attempted |
| F6 | P2 | 4/9 | Count strings | Bare "Packs"; total labelled started | packsCount; relabel |
| F7 | P2 | 2/6 | Pack cards | Engine type icon+colour only | Engine label chip |
| F8 | P2 | 9 | Empty state | Instructs nonexistent search | Name language filter; offer all languages |
| F9 | P2 | 9/2 | Load toast | Always blames offline | Branch on error type; retry action |
| F10 | P2 | 3/5 | Cache button | Destructive ✓, no undo, hardcoded English | i18n key; confirm/undo; bigger target |
| F11 | P3 | 1/8 | Folder summary | Accuracy always success-green | Neutral/threshold token |
| F12 | P2 | 8/4 | Layout | max-w-7xl header vs max-w-5xl content; blank card space | One column; collapse reserved space |
| F13 | P2 | 10/3 | Walkthrough | Auto-opens, no replay | Defer/opt-in; replay affordance |
| F14 | P2 | 2/6 | Tabs | Three overlapping remediation doors | Per-tab descriptor; answer reveal |
| F15 | P3 | 4 | Headings | Double h1, orphan h3s | Fix hierarchy |
| F16 | P3 | 6/7 | Export | Right-click only | Overflow menu |

## First change

**F1, the resume strip.** It is the only finding that changes what the screen is for:
from catalogue to next action. It uses data the hub already loads (`savedSessions`),
needs no new backend, serves the highest-frequency intent (returning student), and
directly expresses the product promise in PRODUCT.md. Everything else makes the
catalogue clearer; this makes it Osler.
