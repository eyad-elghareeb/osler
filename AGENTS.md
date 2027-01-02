# Osler — Agent Guidelines

## Critical Rules

1. **All interactive components must be `"use client"`.** Server components are only for static content, layouts, and metadata.

2. **Use named exports only.** Never use `export default`. Import with destructured named imports.

3. **Use `@/` path aliases.** Never use relative imports like `../../components/`. Use `@/components/osler/...`, `@/lib/osler/...`, `@/hooks/...`. Plugin code lives in the top-level `plugins/` folder (one folder per plugin, official and community alike; host runtime in `plugins/_host/`) and is imported as `@plugins/<name>/...` / `@plugins/_host/...` — never nested back under `src/`. **All** of a plugin's code and page shape/UI — components, styles, tests, scripts, assets, docs, purge declaration — live inside `plugins/<name>/` only; core and `_host/` hold only the universal connection/base (mounting, install checks, connection registries) plus the documented exceptions in `scripts/audit-plugin-boundaries.mjs`, which ratchets every outside mention (`npm run audit:plugin-boundaries`).

4. **Use `cn()` for className merging.** Import from `@/lib/utils`. Never write raw template literal class strings.

5. **All content schemas live in `@/lib/osler/types.ts`.** Never define content types elsewhere. The engine types are `quiz | bank | flashcard | written | osce | library | video | mixed`, plus `exam` — the proctored, cloud-scheduled content type whose packs never publish to the student content routes (they are served through `/v1/exams/*` with the answer key stripped; see `cloudflare/worker/src/exams.ts`).

6. **Engine metadata comes from `ENGINE_META` in `@/lib/osler/content.ts`.** Never hardcode engine labels, colors, or icons.

7. **Progress and user data uses `@/lib/osler/storage`.** This is an IndexedDB-backed reactive store with in-memory cache. Import the `storage` singleton — never access `localStorage` or IndexedDB directly. The one exception is a device-level boolean or string that has to be read synchronously before the store hydrates (a theme, a language, a flag the login screen checks on first paint): those go through `readLocal` / `writeLocal` / `removeLocal` / `readSession` / `writeSession` / `removeSession` in `@/lib/osler/local`, which swallow a refused store and report whether a write landed. `npm run audit:local-storage` fails the build on any other direct access, and on a file that grows its count; the only exemptions are the inline pre-paint `<script>` strings in `src/app/layout.tsx`, `theme-provider.tsx` and `i18n/index.ts`, which cannot import a module.

8. **Use `framer-motion` for animations.** Import `motion` from `framer-motion`. Use `AnimatePresence` for mount/unmount transitions. Keep durations under 0.3s for UI elements.

9. **Use `lucide-react` for all icons.** Import icon components by name. Never use inline SVGs or emoji as icons.

10. **Design tokens use oklch color space in `globals.css`.** The `@theme inline` block maps CSS variables to Tailwind classes. Never hardcode color values in components — use Tailwind semantic classes (e.g., `text-primary`, `bg-muted`).

11. **Support both dark and light themes.** The `.dark` class toggles via `OslerThemeProvider`. All components must look correct in both themes. Use `bg-background text-foreground` for page-level elements.

12. **Do not rewrite.** Patch, harden, and consolidate in place. No restructuring, no new frameworks, no green-field rebuilds. The IIFE engine pattern is kept; add test shims if needed.

13. **Always i18n-nize every new change.** Every user-facing string — labels, tooltips, toasts, aria-labels, placeholders, errors, button text — must go through `t()` from `useI18n()`. Never hardcode English in JSX. Add the key to BOTH dictionaries — `src/lib/osler/i18n/en.ts` and `src/lib/osler/i18n/ar.ts` (admin and walkthrough keys go in their `en-`/`ar-admin.ts` and `en-`/`ar-walkthrough.ts` splits instead) — in the same commit. If you add a key, both languages must ship together — a missing AR translation is a blocker, not a "TODO".

14. **Always wire native-feel features into new UI.** New screens, modals, and interactive surfaces must:
    - Fire `haptic()` from `@/lib/osler/native` on the primary action (button press, form submit, tab switch). Pick the right pattern: `selection` for nav, `light` for taps, `success`/`error`/`warning` for outcomes.
    - Wrap view-level navigation in `withViewTransition()` so the slide transition kicks in. The `app-shell.tsx` `handleViewChange` wrapper already does this — extend the pattern, don't bypass it.
    - Honor `prefers-reduced-motion` — the haptics + VT libs already do this; do not add motion that ignores the OS preference.
    - Use safe-area utilities (`.safe-pt`, `.safe-pb`, `.safe-screen`) for any full-screen overlay so content never sits under the notch.
    - **Never fold `env(safe-area-inset-top)` directly.** Fold `--osler-top-inset` instead (it equals the env everywhere EXCEPT under the Window Controls Overlay, where Chromium aliases the caption strip into that env — a raw env read double-counts it into a dead band or crushes a fixed-height bar). Write `h-[calc(3rem+var(--osler-top-inset,0px))]` + `.osler-titlebar-pt`, or use the `.safe-pt` utility (already var-backed). A bar that owns the window's top edge also carries `.osler-wco-bar` (drag region) and `.osler-titlebar-safe-x` (reserves the native controls column) — see the WCO pattern in `src/app/globals.css`.

15. **Prefer already-made and tested solutions over handrolling.** Before writing new code, check:
    - **shadcn/ui** (`@/components/ui/*`) — 28 primitives already vendored. Use them for dialogs, dropdowns, popovers, tabs, etc. Never re-implement a shadcn component.
    - **framer-motion** — for any animation. Never raw `requestAnimationFrame` transitions.
    - **lucide-react** — for icons. Never inline SVGs.
    - **`@/lib/osler/native`** — for Vibration, View Transitions, Network Information, Wake Lock. Never call `navigator.vibrate()` / `navigator.wakeLock.*` directly — go through the wrappers.
    - **`@/lib/osler/pdf/`** — for PDF exports (QBank test papers, Flashcard notes, Dashboard stats, Articles). Import only from the module's public barrel `@/lib/osler/pdf`; engines are lazy-loaded so jsPDF is fetched on first export. Never instantiate `jsPDF` or handle Arabic shaping manually — go through the PDF module, `arabic.ts`, and `pdf-export-dialog.tsx`.
    - **`@/lib/osler/storage`** — for any persistent state. Never touch `localStorage` or IndexedDB directly.
    - **`@/lib/osler/cloud`** — for Cloudflare Worker account sessions, Google OAuth, profile/password updates, data export, account deletion, and automated cloud sync. Never bypass `cloud.ts` or make direct fetch calls to the Worker endpoints outside of it.
    - **`@/lib/osler/sync`** — for P2P cross-device sync. Never open a new PeerJS / MQTT channel outside the existing `NetworkTransport`.
    - Prefer the existing `storage` singleton + React local state; there is no query-cache or global-store library in deps.
    - If a third-party library in `package.json` already solves the problem, use it. Do not add a new dependency when an existing one covers the case.

16. **Plan before executing.** Before writing any code:
    - Read the relevant existing files completely — do not skim. Edge cases live in the details.
    - Decide where each piece lives (lib vs hook vs component vs UI primitive) before touching the keyboard.
    - Identify which existing utilities you'll reuse and which i18n keys you'll need to add.
    - For multi-file changes, sequence the edits so the project stays buildable between each step.
    - If a change touches more than 3 files, write a one-paragraph plan as a comment at the top of the first file you edit, then delete it before committing.

17. **Write the best, straight-forward code. One line that does the job is better than three.**
    - Prefer the language's built-in: `Array.find` over a `for` loop, `Object.fromEntries` over a reduce, optional chaining over `&&` chains.
    - Avoid fragile code that breaks in edge cases: nullish coalesce (`??`) for defaults, optional chaining (`?.`) for nested access, `Array.isArray()` before `.map()` on untrusted input, `try/catch` around any `JSON.parse` / `atob` / network call.
    - Never invent a new pattern when the codebase already has one (e.g. use `cn()` for classes, `motion.div` for animated containers, `haptic()` for vibration).
    - No dead code, no commented-out code, no `// TODO` — if it's not done, it doesn't ship; file it as a GitHub issue instead (rule 22).
    - If a function has more than 3 parameters, accept an options object. If a component has more than 5 props, consider splitting it.
    - Every `useEffect` must have an exhaustive dependency array OR an `eslint-disable-next-line react-hooks/exhaustive-deps` with a comment explaining why.

18. **Stage and commit after each new change.** One logical change = one commit.
    - `git add <specific files>` — never `git add -A` or `git add .`. Be explicit so unrelated files don't sneak in.
    - Commit message format: `<short imperative summary>` on the first line (≤72 chars), blank line, then a body explaining *what changed and why*.
    - Commit message must NOT reference the agent or include "Generated with" / "Co-Authored-By" lines.
    - Build + lint must pass before committing. If `npx tsc --noEmit` or `npx eslint <files>` fails, fix it first — never commit broken code.
    - After committing, run `git status` to confirm the tree is clean before moving to the next task.

19. **Follow the Design System.** Every new view, card, button, or status indicator must use the shared design tokens, primitives, and CSS utility classes defined in [Design System](#design-system) below. Never hand-roll a Tailwind recipe for a page header, section heading, stat tile, empty state, loading state, card, or status color when a canonical version already exists. Never use hardcoded Tailwind palette colors (`text-emerald-500`, `text-amber-500`, `text-red-500`, `bg-orange-500/10`, etc.) — use the semantic `success` / `warning` / `destructive` / `info` tokens instead.

20. **Content search lives in the global search bar only.** The AppShell's global search (`GlobalSearchPanel` + `@/lib/osler/search`) is the single search surface — its index already covers articles, QBank packs, flashcard decks, OSCE stations, videos, settings, and nav. Never add per-view search inputs, filter boxes, or local search state to individual views/hubs; if a content kind isn't findable globally, extend the index in `@/lib/osler/search.ts` instead.

21. **One module, one responsibility (Unix philosophy).** A subsystem that outgrows a single file becomes a folder module under `src/lib/osler/<domain>/` with one file per concern — each file does one thing and does it well. This is the general pattern for all new subsystems (canonical example: `src/lib/osler/pdf/`):
    - **Structure**: a single public barrel (`index.ts`) + focused internal files. Layer strictly: `tokens` (colors / spacing / type-scale / durations) → stateless helpers (`text`, `fonts`, `layout`, …) → shared primitives or classes (`doc`) → per-feature engines (`generators/*`). Never import "up" the layers; never reach past the barrel from outside the module.
    - **Tokenize**: shared magic values (palette entries, spacing steps, font sizes, animation durations) live in the module's token table and are imported everywhere — never re-inlined as literals across files.
    - **Lazy-load heavy dependencies**: the barrel stays free of static engine/dependency imports; expose thin `async` wrapper functions that `await import("./engines/…")` so heavy libraries (jsPDF, mermaid, editors…) are fetched only when the feature actually runs. Callers treat these wrappers as promises.
    - **File size is a smell, not a goal**: when a file passes ~400 lines or accumulates a second concern, split it along its natural seams (the PDF split followed its own section structure). Keep behavior identical during splits — mechanical moves, no drive-by rewrites.
    - **Public API = barrel exports only**: functions and types via `index.ts`; internals are private to the module and may be restructured freely without breaking consumers.


22. **GitHub issues are the backlog.** A planned feature, or a bug found during a round that will not be fixed in that same piece of work, gets a GitHub issue before the round is reported done — not a note in chat, a `// TODO`, or a line buried in a doc. That is how the work is remembered and how outside contributors can see where help is wanted. Each issue states the problem, the evidence or reproduction, the intended scope and what is out of scope, acceptance criteria, and starting points in the code. Label it `bug` or `enhancement`, plus `planned` (accepted, not started) or `deferred` (known, intentionally postponed), an `area: …` label, and `help wanted` / `good first issue` when a contributor could realistically pick it up. Search first so the same work is not filed twice, link the issue from the pull request that fixes it (`Fixes #…`), and close or update it when the work lands or the decision changes. Security vulnerabilities never go in a public issue — follow `.github/SECURITY.md`.

---

## Design System

The Osler design system lives in three places:

1. **CSS design tokens** — `src/app/globals.css` declares the color, radius, and font tokens in the `@theme inline` block, then maps them to light/dark/custom-theme values in `:root`, `.light`, and `.theme-<id>` blocks.
2. **Shared primitives** — `src/components/osler/ui-primitives/` exports `PageHeader`, `SectionHeading`, `StatTile`, `EmptyState`, `LoadingState`, `OslerCard`, `InteractiveCard`. These are the canonical implementations of those patterns.
3. **CSS utility classes** — `src/app/globals.css` defines `.osler-*` utility classes (`.osler-page`, `.osler-page__inner`, `.osler-page-header`, `.osler-section-heading`, `.osler-card--*`, `.osler-stat-tile--*`, `.osler-empty`, `.osler-loading`, `.osler-icon-btn`) that encode the canonical Tailwind recipe for each pattern.

**When in doubt, prefer primitives over raw Tailwind.** The primitives pull the recipe from one place, so a future tweak to spacing or typography ripples through every view automatically.

### Color tokens (semantic, never hardcoded)

| Token | Light value | Dark value | Use it for |
|---|---|---|---|
| `--background` / `--foreground` | near-white / dark navy | dark navy / near-white | Page background and body text |
| `--card` / `--card-foreground` | pure white / dark navy | elevated navy / near-white | Card surfaces |
| `--primary` / `--primary-foreground` | deep navy / white | medium blue / white | Primary actions, active nav, links |
| `--secondary` / `--muted` | light gray / gray | navy-gray / muted gray | Inactive states, secondary surfaces |
| `--accent` | near-neutral gray | near-neutral gray | The neutral interactive-surface wash: outline/ghost button hover, focused menu / command / select rows, calendar range fill. **Never** a palette's brand hue — it paints at full opacity, so a saturated value turns every hover in the app into a solid block of colour. Palettes inherit it; do not override. |
| `--destructive` | warm red | red | Destructive actions (delete, sign out) |
| `--border` / `--input` / `--ring` | light gray / light gray / navy | white@8% / white@10% / blue | Borders, inputs, focus rings |
| `--success` | deep green | bright green | Correct answers, positive metrics, "complete" state |
| `--warning` | deep amber | bright amber | Accuracy %, due counts, flagged items, "in progress" |
| `--info` | deep cyan | bright cyan | Informational accents (used sparingly) |
| `--chart-1..5` | brand palette | brand palette | Per-engine accent colors in pack cards / charts |

### Font tokens

| Token | Value | Use it for |
|---|---|---|
| `--font-sans` | Geist Sans | UI body text, buttons, labels |
| `--font-mono` | Geist Mono | Generic monospace (legacy, prefer `--font-code`) |
| `--font-serif` | Newsreader | Library article body text (editorial serif) |
| `--font-display` | Playfair Display | Headings in prose, pull quotes, brand moments |
| `--font-code` | JetBrains Mono | Code blocks, inline code, technical content |

**Rules:**

- Use `font-[var(--font-display)]` (or the `--font-display` CSS variable directly) for headings inside `.library-article` and `.osler-prose` — never Geist Sans for editorial headings.
- Use `font-[var(--font-serif)]` for long-form body text (Library articles). Short UI text stays on Geist Sans.
- Use `font-[var(--font-code)]` for all code — never raw `ui-monospace` or the system monospace fallback.
- Fonts are self-hosted from `src/fonts/*.woff2` via `next/font/local` (zero layout shift, works offline). Never add a `<link>` to Google fonts. The primary LTR face (Google Sans), Geist Mono and Cairo (Arabic + Latin subsets) are preloaded with `display: swap`; Geist Sans is now a fallback (`preload: false`), as are Oswald and the content families (Newsreader, Playfair Display, JetBrains Mono) which are fetched lazily only by pages that render them. `display: "optional"` must not come back: it gives the font a ~100ms block period and then drops it for the whole page load, so on a slow connection the face silently fell back to Georgia. Keep the preload split when touching `layout.tsx`.
- Custom themes cannot override font families — they're structural, not stylistic.

**Rules:**

- **Never** use `text-emerald-500`, `text-green-500`, `text-amber-500`, `text-orange-500`, `text-red-500`, or any other Tailwind palette color in components. Use `text-success`, `text-warning`, `text-destructive`, or `text-info` instead. Tailwind v4 auto-generates these from the `--color-*` tokens in the `@theme inline` block.
- **Never** use `bg-emerald-500/15`, `border-amber-500/30`, or any palette color with opacity. Use `bg-success-soft`, `border-warning/30`, etc.
- **Never** write a theme color as a literal — not in a component's `className`, and not in a hand-written `globals.css` rule either. An `oklch(...)` in `.osler-option-correct` or `.library-article .warning` is correct in exactly one of the 16 themes. Read the token.
- **Never** put a *fill* colour where a *label* goes. `text-primary` on `bg-primary/soft` is illegible in the dark themes (3.4–3.8:1) because a primary is a fill. A badge on a primary tint labels in `text-foreground` and carries the colour in its **icon**, which owes only 3:1. Same for the status badges: the label is the status colour, the fill is that colour's `-soft` tint.
- **A `<Button>` or `<Badge>` with no `variant` inherits `bg-primary text-primary-foreground`.** tailwind-merge only overrides a background the className names as a *bare* `bg-*` — a `hover:bg-*` is a different modifier and does **not** conflict, so the resting fill survives. Any Button used as a surface (row, tile, chip, listbox option) must pass `variant="ghost"` **and** name its resting background. A filled fill is correct for a CTA, so the check is `npm run audit:button-fills`, not a blanket rule. Two different elevation tokens (`shadow-e1` vs `shadow-e2`) are also different shadows to tailwind-merge — both survive.
- The `oklch()` values for per-engine accent colors are exported from `ENGINE_META` in `@/lib/osler/content` — always read them from there, never hardcode.
- Custom themes (the built-in palettes in `src/lib/osler/themes.ts`, or an instance `themes.custom[]` override) can override `primary`, `background`, `foreground`, `border`, `destructive`, `mutedForeground`, and the `success` / `warning` / `info` tokens; `primaryBright`, `primaryHover`, `primarySoft`, `borderStrong` and `chart-1..5` are derived for them (see [Palette completeness](#theming-system)). `accent` is deliberately **not** on that list — it is the neutral hover/focus wash, so a palette inherits it from the `.dark` / `.light` base (see the color-token table above).

### Page layout

Every hub view (Dashboard, Learn, Profile, Settings desktop, QBank hub, Flashcard hub, OSCE hub, Videos hub) follows the same outer structure:

```tsx
<div className="osler-page">
  <div className="osler-page__inner">  // or __inner--wide / __inner--narrow
    <PageHeader ... />
    {/* content sections */}
  </div>
</div>
```

- **`osler-page`** — outer scroll wrapper with thin scrollbar styling and mobile bottom-tab-bar padding. Replaces the previous hand-rolled `h-full overflow-y-auto` + tabbar-padding utility string.
- **`osler-page__inner`** — centered content column at `max-w-5xl`. Use `__inner--wide` (`max-w-6xl`) for media-heavy views (Dashboard, Videos) and `__inner--narrow` (`max-w-4xl`) for text-heavy views (Profile, Settings).
- **Standard padding**: the `--osler-pad-page-*` tokens — 16px base, 20px at md (iPad), 24px at lg, inline and block alike; `--osler-gap-section` steps the same. Hand-rolled page containers mirror it as `px-4 md:px-5 lg:px-6 py-4 md:py-5 lg:py-6`.
- **Standard max-widths**: `max-w-4xl` (narrow) / `max-w-5xl` (default) / `max-w-6xl` (wide) / `max-w-7xl` (extra-wide, currently unused — the QBank hub aligns its header, tab strip and content on `max-w-5xl`). Never introduce a new max-width without adding it as a new `.osler-page__inner--*` variant.
- **Never** hardcode viewport arithmetic like `h-[calc(100vh-3.5rem)]` to subtract the app-shell header — it breaks if the header height changes. Use `h-full` and let the parent flexbox handle the layout.

### Page headers (`<PageHeader>`)

```tsx
// Stacked variant — default for hub views (Dashboard, Learn, Flashcards)
<PageHeader
  eyebrow="Good afternoon"          // optional, small uppercase label
  eyebrowIcon={Flame}               // optional lucide icon
  title={t("dash.welcomeBack", { name: username })}
  subtitle={t("dash.intro")}
/>

// Inline variant — for views with an icon chip (OSCE, Videos, Settings, Profile)
<PageHeader
  inline
  inlineIcon={Stethoscope}
  inlineIconColor={ENGINE_META.osce.color}  // optional — defaults to primary
  title={t("osce.home.title")}
  subtitle={t("osce.home.subtitle")}
  actions={<Button>...</Button>}    // optional right-aligned actions
/>
```

**Rules:**

- The page title (h1) is always `text-2xl md:text-3xl font-bold tracking-tight` in the stacked variant, or `text-xl md:text-2xl font-bold tracking-tight` in the inline variant. Never `text-xl font-semibold` or `text-lg font-bold` for a page title.
- The subtitle is always `text-sm text-muted-foreground max-w-2xl`.
- The eyebrow is always `text-xs uppercase tracking-wider text-muted-foreground` with an optional lucide icon at `size-3`.
- Use the inline variant when the view has a natural icon (OSCE Stethoscope, Videos PlayCircle, Settings gear, Profile avatar). Use the stacked variant for content-first views (Dashboard, Learn, Flashcards).

### Section headings (`<SectionHeading>`)

```tsx
<SectionHeading>{t("dash.quickActions")}</SectionHeading>
<SectionHeading icon={NotebookPen}>{t("qbank.notes.title")}</SectionHeading>
<SectionHeading actions={<Button size="sm" variant="link">View all</Button>}>
  {t("dash.recentActivity")}
</SectionHeading>
```

- Always `text-sm font-semibold uppercase tracking-wider text-muted-foreground mb-3`.
- Optional `icon` prop renders a `size-4` lucide icon before the label.
- Optional `actions` prop renders a right-aligned row of buttons/links (typically a "View all" link).
- Never hand-roll `<h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground mb-3">` — use the primitive.

### Cards

Pick exactly one padding scale per card, and prefer `.osler-card--*` CSS classes or the `<OslerCard>` / `<InteractiveCard>` primitives over hand-rolled Tailwind:

| Variant | Padding | When to use |
|---|---|---|
| `.osler-card--compact` | `p-3` | Dense grids, sidebar panels, lab-value rows |
| `.osler-card--default` | `p-4` | Default for most cards (stat tiles, quick actions, recent-activity cards) |
| `.osler-card--roomy` | `p-5` flat | Hero cards, primary content cards, profile header |
| `.osler-card--interactive` | `p-5` flat + hover | Clickable pack/module cards |

**Rules:**

- **Always** use `rounded-xl` for cards. Never `rounded-lg` or `rounded-2xl` (the Calculator modal's `rounded-2xl` is a known outlier — do not copy it).
- **Always** use `border border-border` for resting cards. Never `border-border/60` (was the old recipe — too faint).
- **Hover state**: `hover:border-primary/40 hover:shadow-e2`. Optionally add `hover:bg-primary/[0.02]` for subtle background tint on interactive cards. Never `hover:border-primary/40` alone without a shadow for clickable cards.
- **Never** use `bg-background` for a card surface — cards are always `bg-card`.
- Use `<InteractiveCard animationDelay={idx * 40}>` for the staggered fade-in mount animation that pack grids use.

### Stat tiles (`<StatTile>`)

```tsx
<StatTile
  label={t("dash.correctLabel")}
  value={stats.correct}
  icon={CheckCircle2}
  color="success"            // primary | success | warning | destructive | info
  onClick={() => onViewChange("profile")}  // optional — renders a <button>
/>
```

- **Default** size: `rounded-xl p-4` with `text-2xl font-bold tabular-nums` value.
- **Compact** size (`compact` prop): `rounded-xl p-3.5` with `text-xl font-bold` value. Use in dense 3-column grids (QBank / Flashcard hub stat bars).
- The label is always `.osler-stat-tile__label` (`text-2xs` 11px, medium, uppercase, tracking-wider, muted; +10% in Arabic).
- Never duplicate the StatTile component across views — import from `ui-primitives/`.

### Empty states (`<EmptyState>`)

```tsx
<EmptyState
  icon={Layers}
  title={t("flash.home.empty")}
  description={t("flash.home.empty")}
  actions={<Button variant="outline">Back to dashboard</Button>}
/>
```

- Always `size-14 rounded-full bg-muted/40` for the icon container.
- Always `text-base font-semibold` for the title.
- Always `text-sm text-muted-foreground max-w-sm` for the body.
- Center vertically with `py-16`. Never `py-20` or `py-12`.

### Loading states (`<LoadingState>`)

```tsx
<LoadingState label={t("videos.loading")} />           // default size-6 spinner
<LoadingState size="sm" />                              // size-5 spinner (inline)
<LoadingState size="lg" label="Loading scenarios…" />   // size-7 spinner (full hub)
```

- Always use `Loader2` from `lucide-react` with `animate-spin`.
- Always `text-muted-foreground` for the spinner (not `text-primary` — the spinner is informational, not a brand cue).
- Always `py-16`. Never `py-20`.

### Buttons

Always use `<Button>` from `@/components/ui/button` — never hand-roll a `<button>` with ad-hoc Tailwind classes for primary actions. The Button component now supports these sizes:

| Size | Height | Use it for |
|---|---|---|
| `sm` | `h-8` | Compact actions in toolbars, table rows, small CTA |
| `default` | `h-9` | Default for most buttons |
| `lg` | `h-10` | Primary CTAs in forms, login submit, modal actions |
| `icon` | `size-9` | Icon-only buttons (36×36px, default) |
| `iconSm` | `size-7` | Compact icon buttons (28×28px, e.g. session top bar) |
| `iconLg` | `size-10` | Large icon buttons (40×40px, e.g. desktop article reader toolbar) |

**Variants:** `default` (filled primary), `outline` (border + bg-background), `secondary` (bg-secondary), `ghost` (transparent, hover bg-accent), `destructive` (red), `link` (text-only with underline).

**Rules:**

- **Never** hand-roll a `<button>` element with `bg-primary text-primary-foreground text-sm font-medium` — use `<Button>` instead.
- **Never** mix `rounded-md`, `rounded-xl`, `rounded-lg` for primary actions within the same form. All login-screen actions are `<Button size="lg">`.
- **Icon buttons**: prefer `variant="ghost" size="icon"` (or `iconSm`/`iconLg`) over hand-rolled `<button className="size-9 rounded-md ...">`. The `.osler-icon-btn` CSS class is also available for non-component cases (e.g. avatar triggers in the app shell).

### Icon button sizing — old vs new

| Old (remove) | New (use) |
|---|---|
| `<button className="size-6 rounded-md ...">` | `<Button variant="ghost" size="iconSm">` |
| `<button className="size-7 rounded-md ...">` | `<Button variant="ghost" size="iconSm">` |
| `<button className="size-8 rounded-md ...">` | `<Button variant="ghost" size="icon">` |
| `<button className="size-9 rounded-md ...">` | `<Button variant="ghost" size="icon">` |
| `<button className="size-10 rounded-md ...">` | `<Button variant="ghost" size="iconLg">` |

### Tab bars

Osler uses two tab styles:

1. **Underline tabs** (nav-style) — `border-b-2 border-primary text-primary` for active, `border-b-2 border-transparent text-muted-foreground hover:text-foreground` for inactive. Use for: QBank hub tabs (Content / Custom / Tracker / Exams), Lab Values category tabs.
2. **Pill tabs** (filter-style) — `bg-primary text-primary-foreground` for active, `bg-muted/60 text-muted-foreground hover:text-foreground` for inactive. Use for: content-language filter pills, mobile folder chips, library TOC/Bookmarks toggle.

**Rules:**

- Pick the style that matches the role: nav = underline, filter = pill. Never mix within the same component.
- The desktop top-nav and mobile bottom-tab-bar have their own active-indicator styles (`bg-primary/10 border border-primary/30` for desktop, color change + top accent bar for mobile) — these are intentional form-factor differences, not inconsistencies to "fix".

### In-session top bars

Quiz session (QBank active test) uses a primary-color navy bar (`bg-primary text-primary-foreground` via inline style) — this is the exam-style quiz mode indicator and is intentionally distinct.

All other in-session top bars (Flashcard study, OSCE conversation, Library reader, Lab Values panel, Calculator modal) standardize on:

```
h-12 flex items-center px-3 sm:px-4 gap-2 shrink-0
border-b border-border bg-card/60 backdrop-blur-md safe-pt
```

- Always `h-12` (48px). Never `py-2` / `py-3` or any other implicit height.
- Always `bg-card/60 backdrop-blur-md`. Never `bg-card/40` (too faint) or `bg-card/80` (too opaque).
- Always `border-b border-border` (no opacity).
- Always include `safe-pt` so content doesn't sit under the notch on mobile.

### Article typography

Three near-identical typography systems existed (`.medos-article`, a legacy exam-skin prose class, `.library-article`). The canonical system is `.osler-prose` for QBank/Flashcard rich text and `.library-article` for the Library article viewer — the legacy exam-skin prose class was renamed to `.osler-prose` and the legacy `.medos-article` system was deleted outright.

When adding new rich-text rendering (e.g. AI chat messages, notes), reuse `.osler-prose` rather than introducing a fourth system.

### Editorial typography refinements

The following typographic patterns are applied globally to `.osler-prose` and `.library-article`:

| Pattern | Effect | Where applied |
|---|---|---|
| `hanging-punctuation: first` | Opening quote mark hangs into the margin for optically crisp edges | `blockquote` |
| `text-wrap: balance` | Even word distribution on wrap, prevents single-word orphans | All headings (h1–h3) |
| Lead paragraph | First paragraph slightly larger (`1.05rem`) to hook the reader | `> p:first-of-type` |
| Pull quote | Centered, display-serif, large opening mark — editorial break without decorative border | `.pullquote` |
| Refined inline code | JetBrains Mono + subtle border + muted tint — reads as distinct typographic element | `code` |
| Refined strong | `font-variation-settings: "wght" 550` — subtle weight bump instead of harsh 700 | `strong` |

### Visual utility classes

| Class | Purpose | When to use |
|---|---|---|
| `.osler-section-divider` | Hairline divider with optional floating label | Between major content blocks in dense views |
| `.osler-gradient-text` | Primary-to-primary-bright gradient fill | Brand moments — one per viewport (login wordmark, dashboard eyebrow). Reads `--primary-bright`, not `--accent`: accent is the neutral hover wash and would drain the gradient |
| `.osler-table` | Refined table typography with `tabular-nums` on `.numeric` cells | Data-dense views (admin, QBank results) |
| `.osler-noise` | Subtle SVG noise texture overlay (3% opacity) | Hero surfaces for tactile, premium feel |
| `.osler-float-bottom` | Bottom offset for a floating surface: the pinned bar's height, never 0 | Toasts, hints, floating pills — see "Floating surfaces" |

### Floating surfaces

**A floating surface rests ABOVE the pinned bottom bar, never on top of a control in it.** If it would overlap a control, it moves up.

Anything fixed to the viewport bottom — the toast viewport, the shortcut hint, a floating pill — takes `--osler-float-bottom` (`.osler-float-bottom`, or `bottom-[var(--osler-float-bottom)]` where a breakpoint variant is needed) and adds its own air with a margin. The value is `max(--osler-pinned-bottom, --osler-bottom-inset)`: a bar publishes its own height through `usePinnedBottomBar(ref)`, and a view with no bar falls back to the home-indicator inset. **Max, not a sum, and that is the detail that makes it work on a notched phone**: a bar's height already contains its own safe-area padding, so adding the inset on top double-counts it by the height of the home indicator (~34px) and leaves the floating surface hovering in dead space instead of resting on the bar. Fixed bars (the phone tab bar) and in-flow bars that own the bottom of a full-height column (the quiz action bar, the exam runner's `.rt-bot`) both register — the bar's position mode is irrelevant, owning the edge is what counts.

A guard for this rule exists as `scripts/e2e/specs/floating.spec.mjs`, wired into the e2e spec list (`scripts/e2e/specs/index.mjs`) so it runs with the UI flows in CI. It measures resting geometry at the widths where the overlap shipped (820 and 1280, not only 390), so a green UI run is the proof this rule still holds.

Never hardcode `bottom-4` / `bottom-24` for a floating surface. The number is only right at the width it was written for: the achievement toast at `bottom-0` covered the quiz's primary button at 820 and 1280, and the shortcut hint at `sm:bottom-8` sat on that same button, while both were clear at 390.

### Typography hierarchy summary

| Element | Recipe |
|---|---|
| Page title (h1) | `text-2xl md:text-3xl font-bold tracking-tight` (or `text-xl md:text-2xl` in inline header) |
| Editorial h1–h3 | `font-[var(--font-display)] font-bold` (Playfair Display) |
| Editorial body | `font-[var(--font-serif)]` (Newsreader) |
| Section heading (h2) | `text-sm font-semibold uppercase tracking-wider text-muted-foreground` |
| Card title (h3) | `text-sm font-semibold` or `text-base font-semibold` |
| Card subtitle / metadata | `text-xs text-muted-foreground` |
| Body text | `text-sm` (default) |
| Code | `font-[var(--font-code)]` (JetBrains Mono) |
| Caption / micro label | `text-2xs` (11px meta step of the 14/12/11 ladder) |
| Stat value | `text-2xl font-bold tabular-nums` (or `text-xl` in compact stat tiles) |

**Never** use `text-[10px]`, `text-[9px]`, or other sub-11px sizes for visible text. Use `text-2xs` (11px) instead; `npm run audit:design-tokens` enforces the floor and the token value.

### Spacing scale

| Token | Use |
|---|---|
| `gap-1.5` (6px) | Tight clusters (icon + label inside a button) |
| `gap-2` (8px) | Default gap between related items in a row |
| `gap-3` (12px) | Default gap between cards in a grid |
| `gap-4` (16px) | Gap between sections / sidebar + main |
| `gap-6` (24px) | Major page-level sections |
| `mb-3` (12px) | Below a section heading |
| `mb-6` (24px) | Between major content blocks |
| `mb-8` (32px) | Between top-level page sections |

### What to do when extending the design system

1. **Adding a new semantic token** (e.g. `--info-soft`): declare it in `:root` and `.light`, add it to the `@theme inline` mapping, then verify Tailwind generates `text-info-soft` / `bg-info-soft` utilities by using it in a component.
2. **Adding a new shared primitive**: add it to `src/components/osler/ui-primitives/`. Export it as a named export. Add a corresponding `.osler-*` CSS class in `globals.css` if the recipe is non-trivial.
3. **Adding a new CSS utility class**: declare it in `globals.css` under the `Osler Design System` section. Use `@apply` only with real Tailwind utilities — never `@apply` another custom class (Tailwind v4 rejects that).
4. **Migrating an existing view**: prefer mechanical, surgical edits that swap hand-rolled Tailwind for the shared primitive. Do not restructure the view's component tree. Keep all behavior identical.

### Cleanup backlog (known drift, not blocking)

These items are documented as known drift and may be cleaned up incrementally. Do not block new work on them, but fix them when you touch the relevant file:

- ~~The QBank session UI (active quiz mode) still uses `text-emerald-500` / `text-amber-500` / `text-red-500` for correct/wrong/flagged indicators. These should eventually migrate to `text-success` / `text-warning` / `text-destructive`.~~ **Resolved** — palette colors migrated to semantic tokens across QBank, OSCE, sync panels, library, and article modal. The last holdouts were the CSS-only `.osler-option-correct` / `-wrong` rules in `globals.css`, which had their own literal green and red (plus a literal `white` chip label) and now read `--success` / `--destructive` and their `-soft` / `-foreground` tokens.
- ~~`bg-destructive` paired with a literal `text-white`~~ **Resolved** — the two shadcn destructive variants and the eight admin call sites now read `text-destructive-foreground`, so a theme that picks a pale or very dark destructive keeps a readable label.
- ~~Custom palettes were not full themes~~ **Resolved** — `injectCustomThemeStyles` derives `primary-hover`, `primary-soft`, the `*-soft` tints, `border-strong` and `chart-1..5` from the palette's own colors. See [Palette completeness](#theming-system); `npm run audit:colors` guards it.
- ~~Status badge labels were illegible in 8 of the 16 themes~~ **Resolved** — the Content Studio's `STATUS_BADGE` / `ValidationBadge` / `NodeBadges` painted a status colour on a tint of *itself*, and the light status tokens were tuned only to clear 4.5:1 on white, so the tint dropped the label to 3.4–3.9:1. The light base is stepped down to leave headroom, dark palettes are lifted (the tint pulls the backdrop up, so the label goes up), and the badges read `-soft` fills. The audit now asserts all ten label/tint pairs at AA.
- ~~The Flashcard study top bar uses `border-border/60` instead of `border-border`. Migrate when next editing `flashcard-studio.tsx`.~~ **Resolved** — `flashcard-studio.tsx` now uses `border-border bg-card/60 backdrop-blur-md` per the in-session top bar recipe.
- ~~The OSCE session sidebar uses `bg-card/40` and `border-border/60`. Migrate when next editing `osce-studio.tsx`.~~ **Resolved** — `osce-studio.tsx` migrated to `bg-card` / `bg-card/60 backdrop-blur-md` and semantic status tokens.
- The old `medos-*` and legacy exam-skin CSS namespaces were removed project-wide: live classes were renamed to `osler-*` (scroll, fade-in, tabbar, prose, touch-target, qbank-split, …) and the documented-unused ones (`.medos-article`, `.medos-grid-bg`, `.medos-pulse`, `.medos-h-dvh`, and the legacy exam-skin tree-checkbox/grid-bg/pulse classes, …) were deleted. Remaining unused custom CSS classes in `globals.css` (`.osler-card` system, `.osler-engine-*` layout, `.osler-stat` system, `.qbank-topbar*`, `.qbank-nav-strip*`, `.qbank-choice*`, `.library-toc*`) can still be deleted when that consolidation is scheduled.
- ~~The `ENGINE_COLORS` map in `dashboard.tsx` duplicates colors that already live in `ENGINE_META` in `@/lib/osler/content`. Refactor to read from `ENGINE_META` instead.~~ **Resolved** — `ENGINE_COLORS` removed; the dashboard reads from `getEngineMeta()` directly.

### Premium primitives (added per `docs/design-library-roadmap.md`)

The shared primitives below were added to raise the craft of the existing app without introducing a parallel theme, icon set, or animation system. Each one composes the existing shadcn / Osler tokens and is documented in detail at `docs/design-library-roadmap.md`.

| Primitive | Home | Purpose | Pattern source |
|---|---|---|---|
| `<SegmentedControl>` | `ui-primitives/` | Compact 2–4 option toggle with a sliding thumb driven by Framer Motion `layout`. Use for Settings, QBank setup, Profile filters. | Origin / Coss UI |
| `<FormField>` | `ui-primitives/` | Grouped label + control + description / error / hint with consistent vertical rhythm. Composes any input / select / textarea. | Origin UI |
| `<MetricBar>` | `ui-primitives/` | Compact labelled progress bar for stat tiles and dashboard mini-charts. Reads semantic colors. | Osler |
| `<ChartCard>` | `ui-primitives/` | Lightweight chart wrapper with title + actions header. Pairs with the analytics primitives below. | Osler |
| `<ChartContainer>` / `<ChartTooltip>` / `<ChartEmpty>` / `<ChartLoading>` / `<ChartError>` / `<ChartLegend>` / `chartSeries` | `analytics-primitives.tsx` | Shared analytics vocabulary for Recharts: themed tooltip, empty / loading / error states, semantic series colors, accessible legend. | Osler (pre-Tremor wrapper) |

**CSS utility classes** added in `globals.css`:

- `.osler-segmented` + `.osler-segmented__item` + `.osler-segmented__thumb` — SegmentedControl track and thumb.
- `.osler-form-field` + `__label` / `__description` / `__error` / `__hint` — FormField rhythm.
- `.osler-metric-bar` + `__fill` — MetricBar track.
- `.osler-surface-hero` — slightly elevated card with a subtle primary-tinted radial gradient sheen. Reserved for the dashboard "continue learning" hero.
- `.osler-chart-card` + `__header` / `__title` / `__subtitle` / `__body` — ChartCard layout.

**Design tokens** added in `globals.css` (mapped in `@theme inline` so Tailwind auto-generates utilities):

- `--shadow-e1` / `--shadow-e2` / `--shadow-e3` / `--shadow-e4` — premium elevation scale. Use via `shadow-e1`, `shadow-e2`, etc.
- `--shadow-glow` — soft brand glow for a single focal element per viewport.
- `--border-strong` — slightly stronger border for raised surfaces. Use via `border-border-strong`. Its value is owned by the `:root, .dark` / `.light` blocks (and derived per custom palette), **not** by `@theme inline` — declaring it in both was a second place for it to drift.
- `--primary-bright` — the primary lifted for *text* usages (active nav, link buttons, stat accents). A fill primary often isn't light enough to be text on a dark card; use `text-primary-bright`, never `text-primary`, for a colored label that sits on `bg-card` / `bg-background` in a dark theme.
- `--primary-hover` — primary color at hover state. Use via `bg-primary-hover`.
- `--primary-soft` / `--success-soft` / `--warning-soft` / `--destructive-soft` / `--info-soft` — semantic soft tints for badges, callouts, and accent backgrounds. Use via `bg-primary-soft`, `bg-success-soft`, etc. Prefer these over `bg-success/15`-style opacity suffixes so one token owns the tint per state.
- `--callout-tip` / `--callout-question` / `--callout-pearl` / `--callout-exam-alert` / `--callout-mnemonic` — the `> [!type]` callout accents. Each has a light and a dark value tuned to clear 3:1 against its own surface, because they only ever paint a 3px inline stripe and a type icon. The callout **title text is `--foreground`**, never the accent — a 0.9em uppercase label needs 4.5:1. Callout type is carried by icon + wording; colour reinforces it. Like the fonts, these are structural and not theme-overridable.
- `--radius-2xl` — extra-large radius for hero surfaces.
- **Spacing / radius / elevation scale** (audit 2026-12-28, `docs/design-system-audit.md`): 4px Tailwind spacing scale for component gaps; page rhythm via `--osler-pad-page-inline` (16→24→32px), `--osler-pad-page-block` (24→32px), `--osler-gap-section` (24→32px), card padding `--osler-pad-card-compact` 12 / `--osler-pad-card` 16 / `--osler-pad-card-roomy` 20→24px. Radius ladder `rounded-xs` 4 (chips/checkboxes/swatches) / `sm` 8 / `md` 10 (buttons/inputs) / `lg` 12 (menus) / `xl` 16 (cards) / `2xl` 20 (sheets, PDF toolbar) / `full` (pills). Elevation only `shadow-e1..e4` + `shadow-glow` + `shadow-none`. Bare `rounded`/`shadow`, stock `shadow-xs|sm|md|lg`, arbitrary `rounded-[Npx]` and arbitrary spacing literals are banned — `npm run audit:design-tokens` enforces it (NBME/UrWorld exam skins exempt: they keep their own classic exam chrome). Alignment indents that cannot sit on the 4px scale use the named `--osler-indent-*` tokens. Borders are 1px (`--osler-border-width`): `border-border` resting, `border-border-strong` for inputs/raised edges (the affordance edge), `hover:border-primary/40` interactive. Student surfaces are comfortable density, admin compact (h-8/h-7 controls, denser rows) — same tokens, tighter steps; primary touch targets stay ≥44px (`--osler-touch-min`).

**Animation system** — single source of truth in `@/lib/osler/motion.ts` + `@/components/osler/motion-primitives.tsx`:

*Tokens* (never hardcode durations/easings/springs inline — read from these):
- `MOTION_DURATION` — `fast:0.15` / `quick:0.20` / `base:0.22` / `normal:0.25` / `slow:0.28` (all ≤0.3s; ambient loops like skeleton shimmer are the only exception).
- `MOTION_EASE.standard` — `[0.32, 0.72, 0, 1]`, the one curve for all UI motion.
- `MOTION_SPRING` — `snappy(380/30)` for layout/tabs/nav, `soft(280/26)` for cards/lists, `pop(450/24)` for bouncy entrances.
- `MOTION_TRANSITION` — presets `fast`/`quick`/`base`/`normal`/`slow` that combine duration + standard ease.
- Legacy aliases `springSnappy`, `springSoft`, `easeOut` remain for backward compat but new code should prefer the `MOTION_*` tokens.

*Variants* (Motion Primitives-inspired, all ≤0.3s):
- `fadeUp` / `fadeSlideStart` / `fadeSlideEnd` / `fade` / `scaleIn` — directional fades.
- `listItemEnter` — subtle fade + 4px lift for card grids (use inside `Stagger`).
- `staggerContainer` / `staggerContainerSlow` — stagger parents (`0.04/0.02` and `0.08/0.04`).
- `tabIndicator` — spring for shared-layout tab thumbs (`MOTION_SPRING.snappy`).
- `disclosureVariants` — height + opacity for accordion / expandable panels.
- `pressFeedback` — 0.97 scale on tap.
- `stackedPanelEnter(edge)` — directional enter/exit for sheets, drawers, stacked modals.
- `pageEnter` / `carouselSlide(dir,rtl)` — page and carousel transitions.

*Shared components* in `@/components/osler/motion-primitives.tsx` (use these instead of hand-rolling `initial`/`animate`):
- `<FadeIn y={8} delay={0} preset="normal">` — fade + lift on mount. `y=4` for dense grids, `8` for cards, `12` for heroes.
- `<Stagger slow={false}>` + `<StaggerItem variant="listItem"|"fadeUp">` — staggered list entrance. Replaces `delay: idx*0.04` loops.
- `<Pressable>` — button/div that scales to 0.97 on tap (`pressFeedback`). Replaces hand-rolled `whileTap`.
- `<HoverLift>` — subtle hover scale for interactive icons/cards.

*Scroll-aware chrome*: `useHideOnScroll(retryKey, { reservePx })` from `@/hooks/use-hide-on-scroll.ts` is the only sanctioned hide-on-scroll implementation (mobile scroll-away bar, QBank header). All mounted consumers share ONE module-level controller — one capture-phase listener over `.osler-page` scrollers, one decision pass per event, and a single shared `hidden` flag — so multi-chrome views (app bar + QBank hub header) always collapse/expand together instead of flashing out of sync. The controller SUMS every consumer's `reservePx` and collapses only when the predicted post-collapse range clears 80px; gesture state is per element (WeakMap) so stacked NavigationStack layers never pollute each other. Clamp-signature filtering discards only browser-forced clamp events (range shrank AND scrollTop pinned at new max); top-expand is skipped when the event comes from a newly-active scroller (subpage navigation); RO expands only when the ACTIVE scroller goes unscrollable; `.osler-page` sets `overflow-anchor:none` so scroll anchoring can't feed phantom reverse deltas. Bars animate via `MOTION_TRANSITION.collapseBar` (height quick/standard + opacity fast) and carry no backdrop blur (in-flow bars have nothing behind them).

All primitives animate only `opacity`/`transform` (compositor-friendly) and respect `prefers-reduced-motion` via `AnimationsProvider` + `data-animations="off"`. No component may define a new duration/easing/spring locally — add it to the token table first with a rationale.

**Button enhancements** in `@/components/ui/button.tsx`:

- `default` variant now uses `shadow-e1` at rest, `shadow-e2` on hover, and `active:translate-y-px` for tactile feedback.
- `outline` variant uses `border-border-strong` for crisper edges and `hover:border-primary/40` for clear affordance.
- New `loading` prop injects a `Loader2` spinner and force-disables the button. Use on async submits.
- `data-loading="true"` attribute set when loading, for CSS targeting if needed.

### Component adoptions (per `docs/design-library-roadmap.md` § "A deliberate adoption order")

The following individual components were stepped up by adopting patterns from the roadmap's source libraries. Each adoption composes the existing shadcn / Osler tokens — no parallel theme, icon set, or animation system was introduced.

| Surface | Pattern adopted | Source | Where it lives |
|---|---|---|---|
| `<Skeleton>` | Shimmer sweep placeholder (gradient highlight that sweeps across the surface, reads as "content arriving" rather than a flat pulse). Honours `prefers-reduced-motion` and the user's animations toggle. | 21st.dev | `@/components/ui/skeleton.tsx` |
| `<SkeletonText>` / `<SkeletonCard>` | Composed skeleton patterns for the most common loading layouts (paragraph of varied-width lines; card with header + body). Saves every view from re-rolling the same skeleton recipe. | 21st.dev | `@/components/osler/ui-primitives` |
| `<EmptyState>` | Motion Primitives staggered entrance — icon springs in, title + body + actions fade up in sequence. Reduced-motion safe via the `AnimationsProvider` wrapper. | Motion Primitives | `@/components/osler/ui-primitives` |
| `<LoadingState>` | Subtle fade + 4px lift on mount. | Motion Primitives | `@/components/osler/ui-primitives` |
| `<AnimatedDisclosure>` | Inline header button that toggles a smooth height + opacity transition on the body, with a rotating chevron. Use for Settings sections, QBank explanation panels, and any expandable content where Accordion (one-of-many) is too restrictive. | Motion Primitives | `@/components/osler/ui-primitives` |
| Login screen | Ambient primary glow + staggered brand-header entrance (icon spring → title fade → subtitle fade) + premium input focus rings (`border-border-strong` + `focus:ring-2 focus:ring-primary/20`) + form card `shadow-e1`. | Motion Primitives + Origin UI | `@/components/osler/login-screen.tsx` |
| Dashboard `QuickAction` | Cult UI progressive card pattern: icon container scales 1.05× on hover, arrow nudges 0.5× inline-end. Reads as "this card is alive" without parallax or glow. | Cult UI | `@/components/osler/dashboard.tsx` |
| Dashboard featured + recent pack cards | Same progressive hover treatment: `hover:shadow-e2` lift + `whileTap` 0.99 scale + `group-hover:text-primary` on titles. | Cult UI | `@/components/osler/dashboard.tsx` |
| Global search panel | 21st.dev-inspired command palette: shimmer loading rows (3 placeholder rows match result-group height so the panel doesn't jump), keyboard nav preserved. Active row uses a flat `bg-primary/10` tint. | 21st.dev | `@/components/osler/global-search-panel.tsx` |
| QBank explanation card | Motion Primitives entrance: fade + 6px lift when the explanation reveals. Status header uses `bg-success-soft` / `bg-destructive-soft` instead of `bg-success/10` for a perceptually consistent pair with the foreground color. | Motion Primitives | `@/components/osler/qbank-studio.tsx` |
| Settings → About section | `<AnimatedDisclosure>` wraps the "Plugins" and "GitHub" subsections so they collapse by default (informational), reducing visual noise on the About page. | Motion Primitives | `@/components/osler/settings.tsx` |
| `<HubSkeleton>` | Premium loading state for hub views. Mirrors the real layout (header → hero → stats → cards) so the transition to populated content is seamless. Replaces centered spinners in Dashboard, QBank hub, OSCE, Videos. | 21st.dev + Osler | `@/components/osler/ui-primitives` |
| Dashboard loading | `<HubSkeleton hero statCount={4} cardCount={3}>` while content + stats hydrate. | 21st.dev | `@/components/osler/dashboard.tsx` |
| QBank hub + create-test loading | `<HubSkeleton>` replaces the centered spinner. | 21st.dev | `@/components/osler/qbank-studio.tsx` |
| OSCE hub loading | `<HubSkeleton>` replaces the centered spinner. | 21st.dev | `@/components/osler/osce-studio.tsx` |
| Videos hub loading | `<HubSkeleton>` for the dynamic import fallback; shimmer video-card grid for the folder-loading state. | 21st.dev | `@/app/(app)/videos/page.tsx`, `@/components/osler/videos-studio.tsx` |
| Library article loading | Shimmer paragraph skeleton (title + meta + 10 lines) replaces the centered spinner while article content fetches. | 21st.dev | `@/components/osler/library.tsx` |
| Admin `StatsOverview` | Skeleton stat tiles while the stats fetch is in flight; each populated tile shows a `MetricBar` relating its value to the max across the row. | 21st.dev + Osler | `@/components/osler/admin/stats-overview.tsx` |
| Admin `AdminTable` | Shimmer row loading — 6 placeholder rows that mirror the real table layout (header + N rows × columns). | 21st.dev | `@/components/osler/admin/admin-table.tsx` |
| Admin sidebar nav | Motion Primitives shared-layout active indicator — a tinted background slides between nav items as the user navigates (`layoutId`). Premium brand block uses `bg-primary-soft` + `shadow-e1`. | Motion Primitives | `@/components/osler/admin/admin-shell.tsx` |
| Admin content dropzone | Kibo UI-inspired premium dropzone: dashed border on a muted tint with a subtle inner highlight; on drag-over the border turns solid primary, the surface scales 1.005×, and a soft primary glow appears. Icon container uses `bg-primary-soft` and scales 1.1× on drag-active. | Kibo UI | `@/components/osler/admin/content-dropzone.tsx`, `globals.css` |
| Admin analytics charts | All 5 analytics panels (timeseries, web-vitals, top-pages, api-performance, errors) wrapped with `<ChartCard>` + `<ChartTooltip>` + `<ChartEmpty>` + `<ChartLoading>` + `<ChartLegend>`. Series colors read from `chartSeries(index)` so they're theme-aware. Rating badges use semantic soft-tint tokens. | Osler (pre-Tremor wrapper) | `@/components/osler/admin/analytics/*.tsx` |
| Admin dashboard loading | `<HubSkeleton>` wrapped in `<Suspense>` as the fallback while `StatsOverview` mounts — the dashboard never shows a bare spinner. | 21st.dev | `@/app/admin/dashboard/page.tsx` |
| Theme preview | Mini app-surface preview replaces flat color dots in Settings → Appearance. Renders a scaled-down mock (background → card with primary dot + muted text → primary bar + secondary tint + accent) scoped to the theme's CSS class. | Osler | `@/components/osler/settings.tsx` |

### Theming system

Osler ships with **7 curated theme families** (14 variants total): the built-in Dark + Light, plus **7 custom families** each with a distinct primary hue — no two families share the same color identity:

- **Forest Rounds** (dark + light) — green primary, nature-themed.
- **Crimson ED** (dark + light) — red primary, emergency-medicine-themed.
- **Midnight** (dark + light) — violet primary, deep indigo dark. Calmest dark.
- **Slate** (dark + light) — neutral gray, lowest chroma. Distraction-free study.
- **Warm Sand** (light + dark) — terracotta primary, warm light. Easiest on eyes.
- **Starlight** (dark + light) — warm champagne/gold on warm near-black (dark) and warm ivory (light). An Apple hardware-colorway homage.
- **Sky Blue** (dark + light) — bright azure on cool white (light) and deep blue-slate (dark). Crisp and airy.

**Removed during cleanup** (documented in `config.ts`):
- Navy Clinic (dark + light) — near-duplicate of the built-in Dark + Light themes.
- Cream Journal (light) — byte-identical to Navy Clinic Light.
- Cream Journal Dark — orphaned after Cream Journal Light was removed.

Each theme is calibrated for AA contrast on its respective background and uses the semantic soft-tint tokens so status callouts read consistently across themes. Themes live in `src/lib/osler/themes.ts` (`BUILTIN_CUSTOM_THEMES`); the `OslerThemeProvider` injects them at runtime via a `<style>` block. **Stale theme validation**: if a user had previously selected a theme that was since removed (e.g. "navy-clinic"), the provider falls back to the configured default and persists the resolved id — so theme removal never leaves the user on a theme class with no matching CSS. To add another theme, append to `BUILTIN_CUSTOM_THEMES` — the theme picker in Settings → Appearance picks it up automatically.

#### Palette completeness (a custom palette is a full theme)

A palette only has to name what makes it *itself*. Everything an interactive surface also needs is **derived from the palette's own colors** by `injectCustomThemeStyles` in `theme-provider.tsx`, so no palette can silently inherit a foreign hue:

| Derived token | From | Rule |
|---|---|---|
| `--primary-bright` | `primary` (or explicit `primaryBright`) | Defaults to `primary`. A primary dark enough to be a fill is not always light enough to be text — set `primaryBright` when `primary` < ~0.62 lightness. |
| `--primary-hover` | `primary` (or explicit `primaryHover`) | `oklch(from primary calc(l - 0.04) c h)` — same hue and chroma, one step down. |
| `--primary-soft` / `--*-soft` | the matching status color | `oklch(from C l c h / p)`, 10–18% by variant. |
| `--border-strong` | `border` | Dark palettes raise the alpha (8% → 16%); light palettes step lightness ×0.9. |
| `--chart-1..5` | `primary` | Hue-rotated against four fixed anchor hues so the five stay distinct. |

`success`, `warning`, `info`, `destructive` and their `-foreground`s are **not** derived — a palette inherits them from the `.dark` / `.light` base of its variant, and `audit:themes` does **not** require a palette to declare one. Override a status only to deliberately retint it; if a palette sets a *light* `destructive` on a dark variant it must also set `destructiveForeground`, since nothing can infer it. Ten palettes used to restate the base `destructive`, which is how seven of them pinned the pre-audit value and kept it after the base was corrected — the fix is to delete the restatement, not to keep it in sync.

**A status colour is a LABEL, and a label usually sits on a tint of itself.** `bg-success-soft text-success` is a pair that must clear **4.5:1** — not the 3:1 that a bare status colour owes as an icon. That is why the light base's `success` / `warning` / `info` / `destructive` are stepped *down* from what the page alone would need: a colour tuned to just clear 4.5:1 on white has no headroom once its own 18% tint raises the backdrop behind it (measured 3.4–3.9:1 before the fix). On a dark card the correction runs the other way — the tint pulls the backdrop *up* toward the label, so the colour is lightened. Never assume a direction; solve it against that palette's own card.

Two rules keep the derivations honest:
- **Use relative-color alpha, never `color-mix(… p%, transparent)`, for anything derived from a color that may already be translucent.** `color-mix` multiplies the source's alpha — a dark palette's `border: oklch(1 0 0 / 8%)` mixed at 20% lands at 1.6%, which is how `--border-strong` ended up *weaker* than `--border`.
- **A palette value must survive `isSafeThemeColor`.** That guard is anchored at both ends (hex, one balanced colour function, or a bare keyword) and cannot admit a `;`, `{`, `}` or `@`, so it does not need to blacklist `/` or `\` — and must not, because `oklch(1 0 0 / 8%)` is how a dark palette spells its border. It used to blacklist `/`, which silently dropped `--border` and `--input` from all 7 dark palettes. `npm run audit:guard` pins the behaviour: 11 legitimate values accepted (including every translucent form) against 15 breakout attempts rejected.
- **Never put a theme's color in a component or a `globals.css` rule as a literal.** It is correct in exactly one theme. The quiz answer key, the article `.warning` blockquote and the five callout accents were all caught doing this during the Sep 2026 audit.

**Palettes are code, not config.** The built-in set is `BUILTIN_CUSTOM_THEMES` in `src/lib/osler/themes.ts`; `public/osler.config.json` carries only `themes.default`. An instance may still replace the whole set with a **non-empty** `themes.custom` array (absent/empty = the built-in set, so an old verbatim copy and a deleted key render identically). `audit:colors` audits whichever set renders and says which source it used; `audit:config-themes` diffs an override against the built-ins. The Sep 2026 audit found 9 live failures that only appeared once the audit looked at the palettes the app actually renders — keep auditing the rendered set, not a copy.

**After editing any palette value, any base token, or any derivation, run `npm run audit:colors`.** It recomputes the effective token set for all 16 themes (base blocks + palettes + derivations), prints contrast for 30 foreground/background pairs per theme, the `primary-hover` hue drift, and the `border-strong`-vs-`border` ratio, and exits with a failure count. A palette that looks right in isolation can still fail against its own card.

**After touching the provider or the palette schema, also run `npm run audit:themes`.** `audit:colors` checks the *math* over the palette values; `audit:themes` runs the real `injectCustomThemeStyles` and checks the *emitted stylesheet* — that every palette gets a complete variable set, that nothing is declared twice, that no value can break out of its declaration, and that every derived tint uses relative-color alpha. The two find different bugs: the contrast math cannot see a value the provider silently rejects.

**One known, reported failure — the "active chip" label.** `bg-primary/10 text-primary` is the app's idiom for an active tab, segmented-control option, view-mode toggle, badge or selected row, and it is used ~60 times. The label is text, so the pair owes 4.5:1, and it reads **3.43:1 (dark), 3.51 (crimson-ed), 3.52 (midnight), 4.38 (warm-sand)**; at a 15% tint it drops to 3.26. `npm run audit:colors` prints this on every run under *REPORTED* and deliberately does **not** count it as a failure, because there is no token that fixes it: `primary-bright` is still short (4.31 / 4.16 / 4.38). The only version that clears all 16 themes is moving the label to `foreground` and letting the border carry the colour — which changes how every active chip reads, so it is a decision for the design owner, not a silent refactor. The one place it has already been applied is the Content Studio managed badge.


**Theme preview** (Settings → Appearance): each theme variant button now shows a mini app-surface preview instead of flat color dots. The preview renders a scaled-down mock of an app surface (background → card with primary accent dot + muted text line → primary bar + secondary tint + accent), scoped to the theme's CSS class so the CSS variables resolve to the theme's actual values. Reads as "this is what the theme looks like" instead of "these are its colors".

### Language selector (data-driven)

The Settings → Language section is now fully data-driven from `LANGUAGES` in `src/lib/osler/i18n/languages.ts`. **Adding a new language is a one-file edit** (well, three files, but no settings code changes):

1. Create `src/lib/osler/i18n/<code>.ts` mirroring `en.ts`.
2. Add an entry to `LANGUAGES` in `languages.ts`.
3. Import + register it in `src/lib/osler/i18n/index.ts`.

The UI language selector and the content-language filter both derive their options from `LANGUAGES` automatically. The content-filter label falls back to a generic `settings.language.contentLangOnly` template (`{name} content only`) when a per-language override key (`contentLangEn`, `contentLangAr`, …) is absent — so a new language gets a sensible default label without any i18n work. The language icon (globe vs. first-letter-of-native-name) is auto-detected from whether the native name uses Latin script.

**Adoption rules followed** (per `docs/design-library-roadmap.md` § "Non-negotiable integration contract"):

- Every adopted component composes the existing `@/components/ui` primitives, `cn()`, Lucide icons, and Osler semantic tokens. No new global state mechanism, no second icon set, no parallel theme.
- Every animation stays ≤0.3s and respects `prefers-reduced-motion` via the `AnimationsProvider` wrapper and the `[data-animations="off"]` CSS escape hatch.
- Hover-only affordances always enhance — never replace — comprehension. The disclosure chevron and interactive cards have keyboard-focus equivalents (`focus-visible:ring-2 focus-visible:ring-primary/40`).
- RTL is preserved via Tailwind logical properties (`ms-`/`me-`/`inline-start`/`inline-end`) and the `rtl` flag from `useI18n()`.



---

## Conventions

### Project structure

- `src/components/osler/admin/editors/` — the admin structured editors. `item-clipboard.ts` (copy/duplicate/paste envelope + id re-stamping) and `blocks.ts` / `blocks-panel.tsx` (20-item chapter splitting) are framework-free logic; `structured/shared.tsx` holds the shared row primitives and `structured/*.tsx` the eight per-engine editors.
- `src/components/osler/admin/` — admin panel (content studio, review queue, users, tickets, audit, analytics, settings)
- `src/components/osler/` — app-specific components (including `pdf-export-dialog.tsx` for PDF customization)
- `src/components/ui/` — shadcn/ui primitives (27 files, do not add custom logic here)
- `src/lib/osler/` — business logic, types, data loading, storage, grading. Larger subsystems are folder modules with a single public barrel — e.g. the PDF engine lives in `src/lib/osler/pdf/` (`tokens` / `text` / `fonts` / `icons` / `layout` / `types` / `doc` / `generators/*`, lazy-loaded via `index.ts`). See also `arabic.ts`, `pdf-fonts.ts`.
- `src/hooks/` — shared React hooks: `useContentTree`, `useArticleHighlighter`, `useGestures`, `useContentCache`, `useQuizSettings`, `useResizableSidebar`, `useShortcuts` (`useShortcutBindings` / `useShortcutListener` / `useShortcutSequenceReset`), `useSwipeBackDismiss`, `useSwipeTabs`, `useToast`, `usePlatform`, `useMobile`, `useNative`, `useCountUp`
- `public/osler-content/` — folder-based content (see Content system)
- `scripts/` — manifest generator and build helpers
- `native-instance-manager/` — the desktop app (Rust, egui); `crates/osler-core/` — the logic it shares with the Worker tooling

### Code style

- TypeScript strict mode with `noImplicitAny: false`
- ESLint is intentionally permissive (most rules off) — use judgment, not linter configuration
- `prefer-const` is not enforced — use `const` by convention, only `let` when reassignment is required
- Comments are minimal and explain *why*, not *what*

### CSS

- Tailwind CSS v4 with `@tailwindcss/postcss` plugin (not v3 `tailwindcss` PostCSS plugin)
- Use Tailwind utility classes and semantic design tokens (`bg-background`, `text-primary`, `border-border`)
- Use `oklch()` for color values in `globals.css`
- Resting cards use `border border-border`; opacity suffixes like `border-border/60` are drift and are being phased out (see cleanup backlog)

### Keyboard shortcuts

- Defined in `@/lib/osler/shortcuts.ts` with scopes: `global`, `qbank`, `reader`, `videos`
- Handled via `useShortcutListener` / `useShortcutBindings` from `@/hooks/use-shortcuts.ts`
- User-customizable in Settings > Keyboard

### Content system (folder-based)

- All content lives under `public/osler-content/` in category folders: `flashcard/`, `qbank/`, `osce/`, `library/`, `videos/`
- **Folder name = title** — no separate metadata file needed; name is title-cased for display
- **Type inheritance**: content under `flashcard/` is auto-type "flashcard"; `qbank/` types auto-detected from file keys (`questions` → `quiz`, `passages` → `bank`, `prompts` → `written`); `osce/` → "osce"; `videos/` → "video"
- **Multiple `.json` files per leaf folder**: all files fetched and merged (arrays concatenated)
- **Branch nodes** (folders with subfolders) → grouping decks; **Leaf nodes** (no subfolders) → content items
- **Images**: a leaf node may declare an `images: [...]` file list and ship an `images/` subfolder. Bare filenames in rich text / card fields resolve against the node's `images/` subfolder automatically (`src/lib/osler/richtext.ts`, `articles.ts`). Library article images live in `<articleDir>/images/`.
- **Article metadata sidecar**: library article metadata (title, specialty, system, read time, tags, lang) lives OUTSIDE the .md body — in `<article>.meta.json` next to the file (raw/published) or the managed object's `assets/meta.json` draft asset. The student app merges sidecar fields over frontmatter (`articles.ts`, negative-cached); the admin editor's Metadata panel writes it on every save and mirrors it next to the published copy at publish time. `.meta.json` files are excluded from both manifest generators, the worker backfill walk, and the studio explorer tree — never treat one as a content data file.
- **Question exhibits**: a quiz/bank/mixed question may carry an `exhibits` array (`{ id, type, title?, content?, src?, images?, mime? }`) for Exam-style supporting material — HTML/Markdown tables, documents, audio, video, images or iframes. Both quiz players render multiple exhibits behind a tab strip (`src/components/osler/qbank/exhibit-panel.tsx` for Osler, `urworld-surfaces.tsx` for UrWorld). Exhibit refs resolve against the pack's `images/` subfolder like other content images; scheduled exam exhibits travel through the ticket-authed exam asset route.
- **Flashcard types**: `basic` (front/back) and `cloze` (Anki `{{c1::answer::hint}}` syntax). Cloze cards split into one review unit per distinct cloze index; SM-2 tracks each separately. Markdown is supported in all fields; images resolve via the pack's `images/` subfolder. Anki export (`.txt`) is available for basic + cloze decks.
- Auto-generate manifests via `npm run generate-manifests` (script: `scripts/generate-content-manifests.js`) — re-run after adding/removing content or images

### Content loading

- `loadCategoryTree(type)` — loads the tree for a category (from `manifest.json`)
- `loadNodeContent(node)` — fetches and merges all JSON files in a leaf node
- `loadCategoryTrees()` — loads all enabled category manifests (no content), keyed by engine type
- `loadContentForTypes(types)` — loads manifests + leaf content for an explicit set of engine types
- `loadContentByUid(uid)` — loads a single content pack by UID
- `flattenTree(node)` — flattens a tree node into an array of leaf nodes
- `useContentTree(options?)` — React hook for flashcards: paints the hub from the manifest, warms leaf content in the background, exposes `ensureLoaded(node)`; helpers: `collectLeafUids`, `mergeCards`, `nodeCardCount`, `nodeDueCount`
- All content is JSON fetched from `/osler-content/`
- Library articles are Markdown (.md) files rendered to HTML via `unified`/`remark`/`rehype` pipeline at runtime

### State management

- Component-local state with `React.useState` for UI state
- `storage` singleton (IndexedDB-backed reactive store with in-memory cache) for progress and user data
- `React.useReducer` only for complex state machines within a component
- Avoid global state libraries — none is in deps

### i18n & RTL

- UI translation lives in `@/lib/osler/i18n/` — flat key→string dictionaries in `en.ts` and `ar.ts` (admin strings in `en-admin.ts` / `ar-admin.ts`, walkthrough strings in `en-walkthrough.ts` / `ar-walkthrough.ts`), behind the `index.ts` barrel
- `useI18n()` from `@/components/osler/i18n-provider.tsx` provides `t(key)`, `tList(key)`, `rtl`, `lang`, `dir`, `contentFilter`, `setLang`, `setContentFilter`
- UI language decoupled from content language
- Content packs declare `lang?: ContentLang` (`"en" | "ar"`) on `ContentTreeNode` and `ContentMeta`
- Use Tailwind logical properties (`ms-`/`me-`/`text-start`/`text-end`) instead of `ml-`/`mr-`/`text-left`/`text-right`
- Use `.rtl-flip-x` utility (defined in `globals.css`) to mirror animated arrow/chevron icons
- Cairo font loaded as `--font-cairo` CSS variable in `layout.tsx`
- **Every new key must land in BOTH `en` and `ar` in the same commit.** A missing AR translation is a blocker.

### Native app feel (PWA features)

Osler is a PWA that should feel like a native app. The native-feature library lives at `@/lib/osler/native/` with framework-agnostic implementations + React hooks at `@/hooks/use-native.ts`. Always go through these wrappers — never call the underlying browser APIs directly.

| Module | Browser API | Use it for |
|---|---|---|
| `haptics.ts` | Vibration API | `haptic("selection")` on tab taps, `haptic("success")` on form submit, `haptic("error")` on validation failure. iOS Safari silently no-ops — that's expected. |
| `view-transitions.ts` | View Transitions API | `withViewTransition(() => setState(...), "forward")` for any view-level navigation. Direction is `forward` / `backward` / `none`. The `app-shell.tsx` `handleViewChange` wrapper is the canonical example. |
| `network-info.ts` | Network Information API | `useNetworkInfo()` hook exposes `{ type, effectiveType, downlink, rtt, saveData, online }`. iOS Safari reports `available: false` — handle it. |
| `wake-lock.ts` | Screen Wake Lock API | `acquireWakeLock(predicate)` / `releaseWakeLock()`. Auto re-acquires on visibility regained. Used in `videos-studio.tsx` player view. |
| `blur-effects.ts` | (preference, no browser API) | `isBlurEffectsEnabled()` / `setBlurEffectsEnabled()` / `applyBlurEffectsFlag()`. Frosted (backdrop-blur) surfaces are OFF by default; opting in via Settings → Native Features sets `data-blur="on"` on `<html>` (globals.css resolves blurred materials to solid tokens when off). An explicit opt-in wins over `data-perf="low"` and OS `prefers-reduced-transparency` — those only shape the blur-off default. |
| `permissions.ts` | Permissions API + getUserMedia | `queryMediaPermission(kind)` / `requestMediaPermission(kind)` for `microphone` / `camera`. Request must run on a user gesture; browsers without the descriptors (iOS Safari, Firefox) fall back to `"prompt"`. Used by the onboarding Permissions step; OSCE voice mode and the written-answer photo capture need these at runtime. |

Rules:
- Every interactive surface should fire at least one haptic on user action. Pick the right pattern from `HAPTIC_PATTERNS`.
- Every view-level navigation should go through `withViewTransition()`. Don't bypass it with raw `setState`.
- All native features must degrade gracefully — feature-detect before use, fall back to a no-op or the legacy behavior when the API is unavailable.
- Honor `prefers-reduced-motion` — the libs do this automatically, but don't add raw CSS animations that ignore it.
- For full-screen overlays (video player, OSCE simulator, sync modal), use `.safe-screen` / `.safe-pt` / `.safe-pb` so content doesn't sit under the notch.

### Swipe-back navigation (Learn sub-views)

Learn sub-views (Library, Flashcards, OSCE, Videos) support iOS-style swipe-back to return to the Learn hub:

- Use `useSwipeBackDismiss` from `@/hooks/use-swipe-back-dismiss` with `direction: "horizontal"`.
- Wrap the component root in `<motion.div {...swipeDismissProps}>` to enable the gesture.
- **Disable the gesture** during immersive states where swipe conflicts with content interaction:
  - Flashcards: `disabled: mode === "study" || mode === "complete"`
  - Videos: `disabled: !!activeVideo`
  - Library: `disabled: (isMobile ? !!activeFile : false) || hlCtrl.tool !== null` (disable when reading on mobile, and whenever a highlighter tool is armed — text-selection drags must never dismiss)
  - OSCE: `disabled: phase !== "select"` (only enable on the scenario picker)
- The hook already handles RTL, haptic feedback, velocity-aware dismiss, and snap-to-origin.
- Do NOT add edge-zone detection — the existing hook works from anywhere on the page.
- View transitions via `withViewTransition()` in `app-shell.tsx` handle the slide animation automatically.

### Testing

- **The gate is `npm run prebuild`** — it runs the `prebuild:chain` list in `package.json` in one sweep through `scripts/run-chain.mjs`, which resolves `npm run <alias>` steps without spawning npm per step and times every step. `npx tsc --noEmit` and `npx eslint <files>` run alongside it.
- **The worker has its own vitest suite** under `cloudflare/worker` (`npm test` there), separate from the root sweep.
- **CI lives in `.github/workflows/`** — `ci.yml` on every push, plus `deploy.yml`, `migrate.yml`, `release.yml` and `update.yml`, guarded to `main` by `scripts/deploy-guard.mjs` and `scripts/migrate-guard.mjs`.

---

## Configuration system (`osler.config.json`)

Osler is driven by one admin config document (`public/osler.config.json` in
the repo, `_osler.config.json` in R2 when deployed; never served as a file —
students see only its public projection, see `docs/feature-flags.md` for the
full flag inventory). The schema lives in `src/lib/osler/config.ts` (palettes
in `src/lib/osler/themes.ts`); the loader merges the projection over
`DEFAULT_CONFIG` so every field is optional and the app always boots.

### What the config drives

| Section | Drives |
|---|---|
| `site.{name,shortName,tagline,githubRepo,organisation,supportEmail}` | `<title>`, OG/Twitter metadata, PWA manifest name, in-app brand mark, in-app About section, admin sidebar footer link |
| `engines.<id>.{enabled,label,singular,color,icon}` | Engine plugin enable/disable; per-engine label/color/icon overrides via `getEngineMeta(type)` |
| `themes.default` | Default theme id (palettes are code in `themes.ts`; a non-empty `themes.custom` replaces the set) |
| `defaults.language.{ui,content}` | Default UI language + content-language filter for a new student |
| `defaults.ai.{model,gatewayUrl,writtenGradeMode}` | Default AI model, BYOK gateway, written-grading mode for a new student |
| `cloud.{enabled,apiUrl,syncQbank,syncFlashcards,syncContent}` | Cloud accounts + per-kind progress sync |
| `email.enabled` | Transactional email switch |
| `wizard.{completed,completedAt,version}` | First-time wizard state (admin-only, never projected) |
| `worker.*` | Admin-only Worker switches (plan, access, cohorts, billing, cache, analytics…) — never projected except the billing shop window |

### Engine plugin system

> **Terminology:** "engine plugins" (this section) are the built-in
> content engines toggled by the instance admin in `osler.config.json`.
> They are unrelated to **student plugins** — declarative third-party
> manifests students install per-account from GitHub-raw sources, with
> signed webhooks and no code execution. Student-plugin contract:
> [`docs/plugins.md`](docs/plugins.md); skill:
> `skills/osler-plugin-authoring/SKILL.md`. Do not conflate the two.

The 7 folder-content engine types (`quiz | bank | written | flashcard | osce | library | video`)
are each treated as a toggleable plugin; the opt-in `exam` engine is gated by the same config section but is not in `ENGINE_PLUGIN_IDS` (cloud-scheduled, never folder content — see the exams paragraph under App routing). Disabling an engine:

- Hides its module from the Learn hub (`learn.tsx` filters `ALL_MODULES` by `isEngineEnabled`).
- Skips its category in `loadCategoryTrees()` / `loadContentForTypes()` / `loadContentByUid()` — content is
  never fetched from disk.
- Does NOT delete content on disk — re-enabling the engine brings it back.

**Engine plugins are admin-controlled, not user-controlled** (student
plugins, above, are the opposite: per-student installs under super-admin
governance). The decision of which engines to include is made by the instance admin via `osler.config.json` and
applies to every user of the instance. There is no end-user UI to toggle
plugins — the in-app Settings → About section shows the enabled plugins as
read-only badges with an explicit "Admin-controlled" tag. Two admin surfaces
write plugin state: **Admin → Settings → Sections** in the web admin
(`src/components/osler/settings/engines-section.tsx`, live through a section
patch to `PATCH /v1/admin/config`, no rebuild) and the desktop app (Setup
Wizard, Instance Generator, Config Editor). The config document is
instance-admin only at every door (PATCH/PUT/MCP share
`cloudflare/worker/src/config-validation.ts`); see
`docs/feature-flags.md` "Build copy vs live copy".

**The switch holds in three places.** Disabling an engine (a) removes it from
the Learn hub, the QBank tab, the mobile tab bar and the dashboard quick
actions; (b) makes its route render an explanation instead of an empty hub
(`EngineGate` in `src/components/osler/engine-gate.tsx`); and (c) makes the
Worker answer 404 for that engine's packs and manifests
(`cloudflare/worker/src/engine-gate.ts`, read from the same cached config the
plan flag uses). Content is **never deleted** — switching the engine back on
restores everything.

Per-engine overrides (label, color, icon) are surfaced through
`getEngineMeta(type)` (override-aware); import `ENGINE_META` directly only when
you intentionally want the built-in defaults.

> 📖 **Self-hosting guide:** [`SELF-HOSTING.md`](docs/SELF-HOSTING.md) covers forking,
> white-labelling, plugin selection, deployment, and the branding checklist.

### Custom themes

Palettes live in `src/lib/osler/themes.ts` (`BUILTIN_CUSTOM_THEMES`), in
addition to the built-in `dark` / `light`; an instance's non-empty
`themes.custom[]` replaces that set wholesale.
Each entry has `id`, `name`, `variant` ("dark" / "light"), and optional oklch
color overrides (`primary`, `background`, `foreground`, `border`,
`destructive`, `mutedForeground`). `accent` is inherited from the variant's
base, not declared — see the color-token table. The theme provider injects a single
`<style id="osler-custom-themes">` block into `<head>` with one rule per
custom theme, scoped to `.theme-<id>`. Switching to a custom theme adds both
`.theme-<id>` and the variant class to `<html>` so existing `.dark` / `.light`
checks (e.g. Mermaid) keep working.

### Desktop app integration

The desktop app reads and writes the config through
`crates/osler-core/src/config_edit.rs` and the screens in
`native-instance-manager/src/screens/`:

- reading returns the parsed JSON and errors if the file is missing;
- writing pretty-prints the file and keeps its key order;
- the Instance Generator scaffolds a brand-new Osler project into a target
  directory with the user's site identity, engines and theme patched into a
  fresh `osler.config.json`;
- the Configure screen is the structured editor for every section of
  `osler.config.json`, with a raw-JSON tab for power users.

### Adding a new engine plugin

1. Add the id to `EngineType` in `src/lib/osler/types.ts`.
2. Add a default entry to `ENGINE_META` in `src/lib/osler/content.ts`.
3. Add the id to `ENGINE_PLUGIN_IDS` and `DEFAULT_CONFIG.engines` in `src/lib/osler/config.ts`.
4. Add the id to the engine list the desktop app's wizard and Configure screens
   read, so the admin UI surfaces it.
5. Add the id to the bundled template in
   `native-instance-manager/src/screens/instance_gen.rs`.
6. Add rendering support (a studio component + a branch in `page.tsx`).
7. Add i18n keys for the new engine's labels (both `en` and `ar`).

---

## Developer Commands

| Command | Purpose |
|---|---|
| `npm run dev` | Start dev server on port 3000 |
| `npm run dev:worker` | Start Cloudflare Worker locally (port 8787) |
| `npm run dev:full` | Start both frontend + Worker concurrently |
| `npm run build` | Production build + standalone output |
| `npm run start` | Run standalone server (after build) |
| `npm run lint` | ESLint check |
| `npm run audit:colors` | Recompute every theme's effective tokens and report contrast / hue-drift / border-step failures. Run after any palette, base-token, or theme-provider derivation change. |
| `npm run audit:config-themes` | Diff the theme palettes in `public/osler.config.json` against `DEFAULT_CONFIG` in `config.ts`, field by field. Run after editing either. |
| `npm run audit:themes` | Run the real `injectCustomThemeStyles` against every palette and assert the emitted `<style>` is well-formed and complete. `-- --print <theme-id>` dumps one block. Run after touching the provider or the palette schema. |
| `npm run audit:guard` | Assert `isSafeThemeColor` still rejects CSS-breakout attempts while accepting every legitimate palette value. Run after touching that guard. |
| `npm run audit:button-fills` | Find `<Button>` / `<Badge>` surfaces that render as a filled brand CTA because their className never names a bare `bg-*`. `--all` lists the whole population including real CTAs. |
| `npm run audit:heavy-libs` | After a build: assert the heavy client libraries (recharts / plyr / epubjs / peerjs / Milkdown / PDF.js / KaTeX / jsPDF and the drawing editor) never leak into any page's first-load script set (dynamic-import boundary audit against `out/`; CI runs it after the build, since prebuild has no export to read). |
| `npm run audit:bundle-budget` | After a build: fail when a route's first-load JS exceeds its checked-in budget in `scripts/bundle-budget.json`, a route has no budget entry, or an entry outlives its route. `-- --write` regenerates the budget from the current build; review every number that moved. `npm run report:chunks` prints the same measurement without failing. |
| `npm run generate-manifests` | Regenerate content manifests after adding/removing content |
| `npm run osler -- ops --json` | The operations catalog: every operational job and its CLI (see below) |

### Operations: one CLI for every job

Every operational job — setup, running locally, verify gates, health,
deploy, migrations, content publishing, backup/restore — has instructions
and a CLI an agent can run without inventing a recipe. The index is
[`docs/agent-operations.md`](docs/agent-operations.md); the command is
`npm run osler -- <command>` (`scripts/osler.mjs`), which delegates to the
existing scripts/endpoints rather than reimplementing them.

- Start with `npm run osler -- ops --json`, then `osler <command> --help`.
- Writes are **dry-run plans until `--live`**; remote/destructive work also
  needs `--confirm <target>`. Read the plan before adding `--live`.
- `--json` on every command; exit `0` ok/plan, `1` refused/failed, `2` bad
  command line. Secrets come from the environment only, never argv.
- A new operational script/endpoint is not done until it is in the index
  with `--help`, a safe default, and a test (`scripts/test-agent-cli.mjs`,
  wired into `prebuild`, enforces the mechanical half).

## Build Quirks

- `next.config.ts`: `output: "export"`, `trailingSlash: true`, `images.unoptimized: true`, no `typescript.ignoreBuildErrors` (type errors fail the build), `reactStrictMode: false`
- Build produces `out/` (static export) — the `start` script serves it via `npx serve out -p 3000`
- The service worker is built separately by `scripts/build-sw.js` (esbuild) into `public/sw.js`, before `next build` runs
- Deployment via Cloudflare Pages (`npm run deploy:pages`) + Cloudflare Worker (`npm run deploy:worker`); see `docs/cloudflare-static-worker.md`
- Windows deploy: `scripts/build-deliverable.ps1`
- Linux deploy: `scripts/build-deliverable.sh`
- `.env.local` supplies `NEXT_PUBLIC_INVIDIOUS_HOST` (YouTube alt frontend for video player) and optionally `NEXT_PUBLIC_CLOUD_API_URL` (Worker URL, baked at build time; otherwise read from `public/osler.config.json`)
- No `.env` file required for basic dev — AI assistant Gemini key is configured in-app (Settings > AI Assistant)

## Architecture

### App routing

The app uses **static Next.js App Router route files** with query parameters for selected content (for example, `/qbank/?uid=<pack>`, `/library/?article=<id>`, and `/settings/?section=<section>`). There are no dynamic path-segment routes. App views live under the `(app)` route group; each page reads its query parameters with `useSearchParams()` and renders its hub or selected content.

Navigation goes through `useOslerRouter()` / `routeFor()` in `@/lib/osler/navigation.ts`:

- `VIEW_ORDER` in `navigation.ts` defines the stable view order used to compute slide-transition direction.
- `useCurrentView()` derives the active `OslerView` from the pathname.
- `navigate(view, params?)` fires `haptic("selection")`, wraps the `router.push` in `withViewTransition(direction)`, and intentionally does NOT maintain a custom history stack (the browser's real history is the single source of truth).

### Deep links into content

Two id spaces reach the app, and **both must resolve**:

| Param | Names | Opens |
|---|---|---|
| `?uid=` | a content **PACK** (engine-prefixed manifest leaf uid: `quiz-…`, `bank-…`, `written-…`, `flashcard-…`, `video-…`, `library-…`, `osce-…`) | that pack — for videos/library, the pack's **first** item |
| `?video=` / `?article=` | an **ITEM** inside a pack (a video's stable id `<packUid>::<rawId>`, a library article's file path) | that exact item |

`@/lib/osler/deep-link.ts` is the single place that turns a content link (`{kind, uid}` — the shape the study tracker, the admin curriculum editor and the global search all carry) into a route:

- `isPackUid(id)` tells the two id spaces apart. A stable video id STARTS with a pack uid, so the `::` check must come first.
- `linkToRoute(link)` → `{view, params}`; `contentHref(link)` → the shareable path. Use these instead of hand-writing `navigate("videos", {video})` — the tracker chip and the global search both go through them, so a link attached in one place opens the same content everywhere.
- `routeForContentNode(node)` → the `data-ctx-link` route for a content card (right-click / long-press → Copy link). A library card links its exact article; a video card links its pack.
- `syncUrlParam(param, value)` writes the open content into the address bar with `history.replaceState` (never a router push — the hubs stay mounted by design, so a push would add a history entry per item glanced at). The URL mirrors what is on screen, which is what "Copy link" in the global context menu shares. A reload reopens the same item.

Route gating is enforced **client-side** by `RouteGuard` (`src/components/osler/route-guard.tsx`) — there is no server middleware (static export has no server runtime). Cloud sessions are stored in `sessionStorage` (per-tab fast path) mirrored to `localStorage` (cross-tab / cross-restart persistence) so an active account never silently degrades to a local-only session; local guest sessions use `osler-local-session` in both tiers. Session lifetime is sliding: the client rotates the token via `POST /v1/auth/refresh` before expiry and on 401 (`refreshCloudSession()` in `src/lib/osler/cloud.ts`), and the sync loop retries transient failures/conflicts with exponential backoff. **Cloud sync is enabled by default per device** (`getCloudSyncEnabled()` / Settings → Sync): every signed-in device syncs automatically and only an explicit opt-out (a stored `false`) stops it — an opted-out device makes zero sync requests, no push, pull, or socket. Cross-device convergence is driven by the realtime WebSocket hub (`src/lib/osler/cloud/realtime.ts`): pokes trigger pulls, local changes trigger pushes, and a foreground pull covers pokes missed while hidden — there is no idle polling. Cross-tab logins/logouts sync via `BroadcastChannel` (see `src/lib/osler/cloud.ts`). There is deliberately no "logged in by name only" half-state — a user is either fully authenticated or on `/login`. Unauthenticated requests redirect to `/login?next=<path>`; the `next` param is validated with `isSafeLocalPath()` to prevent open redirect. See [`docs/cloudflare-static-worker.md`](docs/cloudflare-static-worker.md) for the architecture notes.

Available views are the `VIEW_ORDER` list in `src/lib/osler/navigation.ts` — read it there rather than from a copied list here — plus routes outside that order such as `/exams/` and `/admin`.

Library, Flashcards, OSCE, and Videos are sub-views under the **Learn** hub. They keep their own `OslerView` values but no longer appear in the nav bars. The Learn tab stays highlighted while inside any sub-view via `LEARN_SUBVIEWS` in `app-shell.tsx`.

Scheduled exams are a **4th tab inside the QBank hub** (`HomeTab = "content" | "create" | "tracker" | "exams"`), rendered by the embedded variant of `ExamsView` (`src/components/osler/exams/exams-view.tsx`). Exams keep their own `OslerView` value and `/exams/` route as a deep-link landing for notification-center alerts, tracker result cards, and the global search — no desktop nav entry and no mobile tab bar; the QBank tab stays highlighted on `/exams/` instead. Exam mode is an **opt-in plugin**: `engines.exam.enabled` (default `false` in `DEFAULT_CONFIG`, not listed in `ENGINE_PLUGIN_IDS` because exams are cloud-scheduled, never folder content) gates every student and admin surface — the QBank tab, `/exams/` page, admin nav/quick-actions/command-palette/dashboard tile, and the `/admin/exams` console. Exams run ONLY on the dedicated `EXAMS_DB` D1 binding (no core-DB fallback; the binding is required): when it's missing every exam route answers 503 and the hubs show a "not configured" state.

### Studio components

| View | Component | Handles |
|---|---|---|
| Quiz/Bank/Written | `src/components/osler/qbank-studio/` (~2,290 lines) | Session orchestrator; screens live in `qbank/`, the pack self-loader in `hooks.ts` |
| Flashcards | `src/components/osler/flashcard-studio/` (~2,810 lines) | Deck browser + spaced repetition; hooks, rate bar and Anki dialog are their own files |
| OSCE | `src/components/osler/osce-studio/` (~2,900 lines) | Clinical OSCE simulator + AI voice interaction; the debrief is its own file |
| Videos | `src/components/osler/videos-studio/` (~2,430 lines) | Video player with YouTube/Plyr/Invidious; player, controls and thumbnail are their own files |

### Viewport quirks

- `html, body { overflow: hidden; height: 100%; }` in globals.css
- `viewportFit: "cover"` in layout metadata; pinch zoom stays enabled (no `maximumScale: 1` / `userScalable: false` — both fail the axe meta-viewport check; `touch-action: manipulation` on `body` suppresses accidental double-tap zoom instead)
- Desktop nav hidden at `<768px`, replaced by `MobileTabBar`
- Touch targets must meet 44px minimum
- **Tablet band (768–1023px)**: the desktop top nav stays, but multi-pane
  studio layouts go compact — use `useIsTablet()` (`@/hooks/use-mobile`) and
  the shared `isMobile = isPhone || isTablet` alias so split panes stack
  (`.osler-qbank-split` stacks below 1024px), overlays replace sidebars
  (OSCE station sidebar, quiz sticky tabs), and coarse-pointer devices grow
  28px icon buttons to 36px (globals.css `pointer: coarse` block). Tablet
  landscape (≥1024px) gets the full desktop layout.

### Sync system

- Sync library: `@/lib/osler/sync/` (protocol, helpers, file, network transport, index)
- Two methods: WebRTC (PeerJS + MQTT relay), file backup (`.osler-backup`)
- Sync settings UI in `@/components/osler/sync/` (`sync-modal.tsx`, `sync-settings-section.tsx`, `network-sync-panel.tsx`, `file-sync-panel.tsx`, `network-info-badge.tsx`)

### Offline content cache

- Service worker (`src/sw.ts`, esbuild-bundled by `scripts/build-sw.js` into `public/sw.js`) precaches the app shell and caches content on demand.
- `useContentCache` hook (`src/hooks/use-content-cache.ts`) drives per-pack precaching: a leaf node's data files plus any `images/` URLs are computed via `nodeUrls` and pushed to the SW's runtime cache.
- UI surfaces: `content-cache-button.tsx` (per-pack download/remove in QBank/Flashcard/OSCE/Videos hubs) and the Offline section in `settings.tsx`.
- Images are always precached alongside their pack so decks/articles render fully offline.

---

## Workflows

### Adding a new view

1. Add view name to `OslerView` type in `app-shell.tsx`
2. Create component in `src/components/osler/`
3. Create the static route page under `src/app/(app)/<view>/`; selected content rides in query parameters (`?uid=`, `?article=`, `?video=`, `?section=`) read with `useSearchParams()` — no dynamic segments (the cohort routes under `src/app/(app)/c/` are the exception)
4. Add nav entry in `AppShell` and/or `MobileTabBar` (or add to `LEARN_SUBVIEWS` if it belongs under the Learn hub)
5. Add keyboard shortcut in `shortcuts.ts`
6. Add the new view to `VIEW_ORDER` in `src/lib/osler/navigation.ts` so the slide-transition direction heuristic works correctly
7. Add i18n keys for every label/string in the new view — both `en` and `ar` in the same commit
8. Wire `haptic()` calls into the view's primary interactions (button taps, form submits)
9. If the view has full-screen overlays, use `.safe-screen` / `.safe-pt` / `.safe-pb`
10. Stage and commit after the view is buildable and lint-clean

### Adding a new content type

1. Define TypeScript interface in `@/lib/osler/types.ts`
2. Add it to the `AnyContent` union type
3. Add type guard in `@/lib/osler/content.ts`
4. Add entry in `ENGINE_META`
5. Add rendering support (QBankStudio / FlashcardStudio / OsceStudio / new studio)
6. Add type detection key in `scripts/generate-content-manifests.js` (`fileKeyMap`)
7. Add category folder under `public/osler-content/`
8. Add an admin structured editor in `src/components/osler/admin/editors/structured/<name>-editor.tsx` and register it in `structured-editors.tsx` + `FormEditorSwitch` in `content-editor.tsx`

### Admin structured editors

Every list editor must compose `structured/shared.tsx` rather than hand-rolling row chrome. The contract:

- **All hooks before any early return.** The value shape can flip between renders (adding the first subdeck adds a `subdecks` array); a conditional hook crashes React.
- **Collapse is keyed by `rowKey(item)`, never by index.** Lists are reorderable and deletable, so index keys scramble every other row's open/closed state. `rowKey` falls back to a content fingerprint for items with no `id`.
- **Mutate with `onChange({ ...value, <key>: next })`.** Never mutate, never clobber a sibling key — that's what lets `MixedEditor` embed three sub-editors over one object.
- **New ids via `freshId(prefix)`** (from `item-clipboard.ts`). `Date.now()` alone repeats when two items are added in the same millisecond.
- **Reorder via `arrayMove`**, and pass `dragScope={React.useId()}` so drops can't cross list boundaries.
- **Copy/duplicate/paste via `useListActions`** — never re-derive them per editor; the id re-stamping and toast copy would drift.
- **Use `CompactRow`** (not `ItemRow`) for dense two- or three-field grids like video chapters or data-table rows.
- **Render `ChaptersEditor`** to inherit the Blocks panel for free.

Reordering affordances are pointer-only by design (HTML5 drag), so the **up/down buttons are the keyboard and screen-reader path** — don't remove them, and don't gate them behind `readOnly` when the row is otherwise editable.

### Adding a new native-feature integration

If you need to use a new browser API (e.g. Contacts, File System Access, Web Share):
1. Add a new module under `src/lib/osler/native/<feature>.ts` — framework-agnostic, feature-detected, gracefully degrading.
2. Export it through `src/lib/osler/native/index.ts`.
3. If it needs React state, add a hook to `src/hooks/use-native.ts`.
4. Add i18n keys for any UI strings it surfaces (both `en` and `ar`).
5. Wire it into the consuming component via the wrapper — never call the browser API directly from a component.
6. Update the table in this file's "Native app feel" section.
7. Stage + commit.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Native Instance Manager (Rust)

`native-instance-manager/` is the desktop app - it replaced the Tauri app in
0.6.0 - and `crates/osler-core/` is the logic it shares with the Worker tooling.
Rules for that work live in `native-instance-manager/AGENTS.md`; the two that
matter most:

- **Never lay out text by hand.** Arabic is only correct through fastframe-ui's
  `bidi::layout_job` / `bidi::layout_field` on the patched egui fork. A hand-made galley
  renders Arabic sentences in the wrong order and looks perfect in English.
- **`native-instance-manager/` is the shipped app.** Its Windows setup is built
  by `native-instance-manager/packaging/windows/build-installer.ps1` and published
  from `.github/workflows/release.yml`; `PARITY.md` there records what it covers.
