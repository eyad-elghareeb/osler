# Frontend performance harnesses (dev-only)

 play nothing in production and are never imported by the app.

| Script | What it does |
| --- | --- |
| `run.mjs` | Cold-load + soft-navigation smoothness sweep against a running `npx serve out -l 3001 --no-clipboard`. `--cpu=4` (default for cold) throttles CPU to model osler's low-end tablet target, `--warm` runs at native speed. Logs biggest long-task durations per boot and long frames per transition. |
| `scroll.mjs` | Scripted scroll sweeps over the `.osler-page` scroller on `/`, `/library/`, `/qbank/` at 4x CPU; reports rAF delta p50/p95/worst (the app body is `overflow:hidden`, the page scroller is `.osler-page` — not `document.scrollingElement`). |
| `boot-attr.mjs` | `long-animation-frame` attribution for boot's worst tasks on a single route (`node scripts/perf/boot-attr.mjs /library/`) — shows eval time + source chunk for each script in the top tasks. |
| `dashboard-transition.mjs` | LoAF sub-phase attribution for the nav transition into Dashboard (render/style vs script eval). |
| `gestures.mjs` | Gesture smoothness probe for the two heavy gesture surfaces — NavigationStack folder swipe-back (QBank content tab) and the quiz vertical page gallery (crossings + slow-scroll-then-cross). Real pointer drags, rAF deltas + long tasks per gesture window at 4x CPU; `--rounds`, `--cpu`, `--tier=constrained` (emulates the SM-T580 target: 4 cores / 2 GB → `data-perf="low"` + the constrained warm paths). |
| `route-bytes.mjs` | Static analysis of `out/*.html`: counts executed `<script src>` tags and totals gzip sizes per route. |

All are `playwright-core` + real Chrome (`channel: "chrome"`). Run them only against a
locally served static export (`npx serve out -l 3001 --no-clipboard`), never against a
deployed instance: they poke localStorage session keys and drive real navigation.
