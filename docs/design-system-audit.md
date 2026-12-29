# Design-system audit — 2026-12-28

Scope: student **and** admin surfaces. Method: code inventory of every
spacing/radius/shadow/border value in `src/`, plus a real-browser measurement
(prod build, stubbed Worker, admin session) of dashboard, library, learn,
QBank, PDFs, settings, admin dashboard and login at 1280px and 390px, in
English LTR and Arabic RTL — computed padding/margin/border/radius/shadow,
distinct-value counts, horizontal overflow, and sub-44px targets. Principles:
Don Norman (affordances, signifiers, feedback, constraints, mapping) and
Steve Krug (don't make me think: scannability, conventions, obvious next
action), under the standing Impeccable + Emil Kowalski apple-design
discipline, Arabic RTL prevailing on conflict.

## What was already consistent (measured)

- Page rhythm is one system: `.osler-page__inner*` computed padding
  16px inline on phones → 24px (md) → 32px (lg), 24→32px block; page headers
  sit one section gap (24→32px) above content on every hub measured,
  student and admin, EN and AR. Overflow was 0 on all 32 route/locale/
  viewport combinations.
- Cards: 16px radius, 1px `border-border`, `shadow-e1` at rest everywhere;
  card padding steps 12/16/20→24px (compact/default/roomy). Buttons and
  inputs share 10px radius; menus 12px; pills fully round.
- Borders are uniformly 1px. `--border-strong` is the input/raised
  affordance edge — the signifier that says "type/tap here" (Norman) — and
  is deliberately far stronger than the resting border.
- Density differs by audience, on purpose: admin is compact (h-8/h-7
  controls, p-3/p-4 rows, gap-2/gap-1.5), student surfaces comfortable
  (h-9/h-10, p-4/p-5 cards). Same tokens, tighter steps — now documented
  as a rule instead of an accident.
- Flush desktop tabs, mobile two-row search and tappable library folder
  cards (standing decisions) all measured as designed.

## Inconsistencies found and fixed in this change

1. **Bare `rounded` (90+ class sites, mostly admin chips/code badges)** —
   Tailwind's 4px default, outside the radius ladder, so small elements
   silently disagreed with the cards beside them. Now a named step:
   `--radius-xs` (4px), `rounded-xs`. Computed radius unchanged.
2. **Stock shadows** — `shadow-xs` (17), `shadow-sm` (3), `shadow-md`,
   `shadow-lg` bypassed the `shadow-e1..e4` elevation scale (inputs,
   selects, checkboxes, switch, selected tiles, one floating dock). Mapped
   onto the scale (xs/sm→e1, md→e2, lg→e3).
3. **Arbitrary radii** — `rounded-[10px]`, `rounded-[20px]`,
   `rounded-[5px]`, `rounded-[3px]`, `rounded-[4px]`, `rounded-[2px]`
   spelled token values out as literals (PDF panels, checkboxes, swatches,
   tooltip arrow). Snapped to `rounded-md/2xl/xs`.
4. **Arbitrary spacing** — `ps-[42px]`/`ms-[42px]` (walkthrough text under
   an icon chip), `ms-[18px]`/`ms-[14px]` (tracker tree guide lines),
   `p-[3px]` (segmented track). These are alignment indents, not rhythm;
   they are now named tokens (`--osler-indent-icon`, `--osler-indent-tree`,
   `--osler-indent-tree-tight`, `--osler-segment-inset`) so the alignment
   survives a future icon-size change in one place.
5. **Raw CSS radii/shadow in `globals.css`** — ~40 `border-radius: Npx`
   literals and one raw elevation shadow now read the radius/shadow tokens
   (3px/5px→xs, 6px→sm, 999px→`--radius-pill`). Focus rings and the modal
   scrim keep their literal shadows: they are not elevation.
6. **Page/card rhythm was re-derived per class** — `.osler-page__inner*`,
   page-header margin and card-variant padding now read semantic tokens
   (`--osler-pad-page-inline/block`, `--osler-gap-section`,
   `--osler-pad-card*`, plus `--osler-border-width`, `--osler-control-h*`,
   `--osler-touch-min`). Computed values are identical to before; there is
   now one place to change them.
7. **Stale documentation** — the `--border-strong` comment claimed 16%
   white while the value is 48% (the input-edge pass); `AGENTS.md`
   prescribed `hover:shadow-md` and a `shadow-xs` merge note; `DESIGN.md`
   still said icons are lucide-only. All corrected to match the code.

Guard: `npm run audit:design-tokens` (wired into the prebuild chain) fails
on bare `rounded`/`shadow`, stock shadow steps, arbitrary radius and
arbitrary spacing literals. Exempt by design: the NBME/UrWorld exam skins
(they keep their own classic exam chrome — Osler's ladder would make them less
faithful), and files owned by open PRs at audit time
(`annotations-bar.tsx`, `ink-layer.tsx`, `tool-icons.tsx`, admin AI
settings files) — each exemption is listed in the script and is removed by
the PR that next touches that file.

## Not changed — needs Eyad's consultation first

Typography and icons alter the design system's identity, so nothing below
was implemented. Options with samples are in the audit report to Eyad.

- **Type scale**: `text-2xs` and `text-xs` were both 12px — the documented
  "11px floor" was not what rendered, and the two tokens were
  indistinguishable. Eyad asked for a trial and a judgement; option (b)
  was measured in Chromium (Arabic RTL + English, 390/820/1280, light and
  dark, dashboard/library/QBank/settings/admin settings) and implemented:
  `text-2xs` is now a true 11px meta step, completing the 14/12/11 ladder.
  Ellipsised meta text on mobile settings roughly halved, no new clipping
  or horizontal overflow appeared, and touch targets were unchanged in
  count. The trial also found the Arabic +10% label rule resolving against
  the 16px parent (all three label recipes rendered 17.6px); it now adds
  10% to each label's own step. `text-xs` (1,571 uses) still dominates
  `text-sm` (780) and six families still ship — density and family count
  remain open, separate decisions.
- **Icons**: Lucide in 303 files; Phosphor only in the PDF toolbar (Eyad's
  pick there). Options: (a) keep Lucide app-wide, Phosphor in PDF only,
  unify size/stroke tokens; (b) migrate app-wide to Phosphor (large,
  visual-identity change); (c) hybrid by surface. Icon sizes today are
  ad-hoc `size-3/3.5/4/5` with no token.
- **Small targets**: desktop settings/QBank show many sub-44px controls
  (dense admin/settings rows). On touch widths the primary actions meet
  44px; whether dense desktop rows should also grow is a density decision,
  not a bug fix.

## ملخص بالعربي

تدقيق نظام التصميم شمل واجهات الطالب والأدمن معاً: جرد كامل لقيم
الهوامش والحشو والحدود وأنصاف الأقطار والظلال في الكود، وقياس فعلي
في المتصفح (داشبورد، مكتبة، QBank، PDF، إعدادات، أدمن) بالإنجليزي
والعربي على مقاسين. الإيقاع الأساسي سليم وموحّد أصلاً (حشو الصفحة
16←24←32، كروت 16px، أزرار 10px، حدود 1px، ولا فيض أفقي). اللي اتصلح:
`rounded` العارية برا سلم أنصاف الأقطار بقت توكن `rounded-xs`، الظلال
الجاهزة (`shadow-xs/sm/md/lg`) دخلت سلم `shadow-e1..e4`، القيم العشوائية
زي `rounded-[10px]` و`ps-[42px]` بقت توكنز مسماة، وإيقاع الصفحة والكروت
بقى يقرأ من توكنز دلالية واحدة، مع حارس `audit:design-tokens` يمنع
رجوع القيم العشوائية. الخطوط والأيقونات ما اتغيروش — دي قرارات هوية
محتاجة اختيار عياد أولاً، والخيارات معروضة عليه بعينات.
