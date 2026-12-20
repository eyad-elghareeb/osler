/**
 * The pre-hydration first-run card.
 *
 * The first useful screen in this app is the onboarding wizard's welcome step,
 * and it cannot be in the static export: `/login` decides `showOnboarding` from
 * a device-local flag that does not exist at build time, so the export contains
 * neither the wizard nor the login form and the first run paints the branded
 * splash until hydration, session restore and a client redirect have all
 * finished. On a mid-range phone that is seconds of render delay on the LCP
 * element (`docs/onboarding-first-paint.md`).
 *
 * This module ships a static copy of that screen, built at BUILD time from the
 * same i18n strings and the same site config the app renders, and injected
 * before hydration by an inline script. It is not a second implementation of the
 * wizard: it is the wizard's first frame, with the same classes, so the real step
 * replaces it without moving anything.
 *
 * Rules this file has to keep:
 *
 *   - **Static export only.** Everything here is computed at build time and baked
 *     into the layout's HTML. No request-time config, no fetch of
 *     `/osler.config.json`: the strings come from the i18n tables and the name
 *     from `getBuildTimeSiteConfig()`, exactly like the rest of the prerendered
 *     head.
 *   - **Never JSX.** The node is created by the inline script with raw DOM, the
 *     same way the boot gate is. A previous JSX-rendered gate node corrupted the
 *     fiber tree on removal and broke every later navigation commit (see the #332
 *     note in `src/app/layout.tsx`); a script-owned node is outside React.
 *   - **Fixed, so it cannot shift anything.** The card covers the viewport and
 *     takes no part in layout, so removing it when the app paints cannot move
 *     another element. Its own geometry mirrors the wizard frame so the swap is
 *     invisible.
 *   - **Only where it belongs.** `/` and `/login`, no stored onboarding flag, no
 *     session marker, and never over a bearer link (`?reset=`, `?verify=`,
 *     `?cloudAuthError=`, `#cloudAuth`) or an admin path.
 *   - **Never interactive.** `pointer-events: none` and `aria-hidden`, so a tap in
 *     the first second reaches nothing and screen readers wait for the real step.
 */
import { en } from "./i18n/en";
import { ar } from "./i18n/ar";
import { getBuildTimeSiteConfig } from "./config.server";
import { FIRST_PAINT_CARD_ID } from "./first-paint-card-id";

export { FIRST_PAINT_CARD_ID };

/** Steps in the real wizard (`onboarding-wizard.tsx` STEPS). */
const TOTAL_STEPS = 10;

const site = getBuildTimeSiteConfig();

/**
 * The brand mark's art, from `src/components/osler/osler-mark.tsx`.
 *
 * Copied rather than rendered through `renderToStaticMarkup` because Next refuses
 * `react-dom/server` from a module a Server Component imports. The gradient ids
 * are fixed on purpose: this node exists alone (the wizard mounts only after it
 * is removed), so there is nothing to collide with. `test:first-paint-card` pins
 * the path data against the component.
 */
const MARK_ART = `<defs>
    <linearGradient id="osler-fpc-bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#1e3a8a" />
      <stop offset="100%" stop-color="#0f172a" />
    </linearGradient>
    <linearGradient id="osler-fpc-accent" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#60a5fa" />
      <stop offset="100%" stop-color="#3b82f6" />
    </linearGradient>
  </defs>
  <rect x="0" y="0" width="512" height="512" rx="112" ry="112" fill="url(#osler-fpc-bg)" />
  <g transform="translate(256, 256)">
    <path d="M -160 0 L -90 0 L -50 -80 L -10 80 L 30 -40 L 70 0 L 160 0" stroke="url(#osler-fpc-accent)" stroke-width="24" stroke-linecap="round" stroke-linejoin="round" fill="none" />
    <g opacity="0.18" fill="#60a5fa">
      <rect x="-30" y="-110" width="60" height="220" rx="14" />
      <rect x="-110" y="-30" width="220" height="60" rx="14" />
    </g>
  </g>`;

const LINE_MARK = `<svg viewBox="-200 -120 400 240" role="img" aria-label="${site.name}" class="size-6 text-primary shrink-0" fill="none" stroke="currentColor" stroke-width="40" stroke-linecap="round" stroke-linejoin="round"><path d="M -160 0 L -90 0 L -50 -80 L -10 80 L 30 -40 L 70 0 L 160 0" /></svg>`;

const STEP_MARK = `<svg viewBox="0 0 512 512" role="img" aria-label="${site.name}" class="w-14 h-14 rounded-xl shadow-e2 mx-auto mb-4">${MARK_ART}</svg>`;

/**
 * Chip labels in the order `welcome-step.tsx` lists them, with the icon box kept
 * as an empty 14px span: the icon's width plus the chip's `gap-1.5` is what
 * decides where each chip wraps, and the wrap decides the chip row's height,
 * which is what positions the subtitle. Same geometry, no icon markup.
 */
const CHIPS = [
  "onboarding.welcome.chip.language",
  "onboarding.welcome.chip.theme",
  "onboarding.welcome.chip.tour",
  "onboarding.welcome.chip.goal",
  "onboarding.welcome.chip.ai",
  "onboarding.welcome.chip.install",
  "onboarding.welcome.chip.permissions",
  "onboarding.welcome.chip.consent",
] as const;

const ICON_BOX = '<span class="inline-block size-3.5 shrink-0" aria-hidden="true"></span>';

type Lang = "en" | "ar";

const table = (lang: Lang) => (lang === "en" ? en : ar);

function chips(lang: Lang): string {
  return CHIPS.map(
    (key) =>
      `<span class="inline-flex items-center gap-1.5 rounded-full bg-muted/60 px-3 py-1.5 text-xs font-medium text-muted-foreground">${ICON_BOX}${table(lang)[key]}</span>`,
  ).join("");
}

function title(lang: Lang): string {
  return table(lang)["onboarding.welcome.title"].replace("{name}", site.name);
}

function progress(lang: Lang): string {
  return table(lang)["onboarding.progress"].replace("{current}", "1").replace("{total}", String(TOTAL_STEPS));
}

const DOTS = Array.from(
  { length: TOTAL_STEPS },
  (_, i) =>
    `<i class="inline-block h-1.5 rounded-full ${i === 0 ? "bg-primary" : "bg-muted"}" style="width:${i === 0 ? 24 : 12}px"></i>`,
).join("");

/** The wizard frame, the welcome step and the chip row, in both languages. */
function languageBlock(lang: Lang): string {
  const t = table(lang);
  return `<div lang="${lang}" class="fpc-lang">
      <div class="flex items-center justify-between mb-6">
        <div class="flex items-center gap-2.5">${LINE_MARK}<span class="text-sm font-semibold">${t["app.name"]}</span></div>
        <span class="inline-flex h-8 items-center rounded-md px-2.5 text-xs font-medium text-muted-foreground">${t["onboarding.skip"]}</span>
      </div>
      <div class="flex items-center gap-3 mb-4">
        <span class="text-2xs text-muted-foreground tabular-nums shrink-0">${progress(lang)}</span>
        <div class="flex-1 flex items-center gap-1.5 justify-end">${DOTS}</div>
      </div>
      <div class="bg-card border border-border rounded-xl p-6 shadow-e1">
        <div class="text-center">
          ${STEP_MARK}
          <h1 class="text-2xl font-bold tracking-tight">${title(lang)}</h1>
          <p class="text-sm text-muted-foreground mt-2">${t["onboarding.welcome.subtitle"]}</p>
          <p class="text-xs font-semibold uppercase tracking-wider text-muted-foreground mt-6 mb-2.5">${t["onboarding.welcome.includes"]}</p>
          <div class="flex flex-wrap justify-center gap-1.5">${chips(lang)}</div>
        </div>
      </div>
      <div class="flex items-center gap-2 mt-4">
        <span class="inline-flex h-11 flex-1 items-center justify-center gap-2 rounded-md bg-primary px-6 text-sm font-medium text-primary-foreground">${t["onboarding.continue"]}</span>
      </div>
    </div>`;
}

const CARD_HTML = `<div class="fpc-glow" aria-hidden="true"></div>
  <div class="h-full overflow-y-auto relative">
    <div class="min-h-full flex items-center justify-center px-4 py-6 sm:p-4">
      <div class="w-full max-w-lg relative">${languageBlock("en")}${languageBlock("ar")}</div>
    </div>
  </div>`;

/**
 * Inline because the stylesheet can be one of the files that failed to load, and
 * because the language toggle has to work before the i18n provider exists.
 */
export const FIRST_PAINT_CARD_CSS = `#${FIRST_PAINT_CARD_ID}{position:fixed;inset:0;z-index:5;background:var(--background);color:var(--foreground);pointer-events:none}
#${FIRST_PAINT_CARD_ID} .fpc-glow{position:absolute;inset:0;opacity:.6;pointer-events:none;background:radial-gradient(60% 50% at 50% 35%,color-mix(in oklch,var(--primary) 14%,transparent),transparent 70%)}
#${FIRST_PAINT_CARD_ID} .fpc-lang{display:none}
html:not([lang="ar"]) #${FIRST_PAINT_CARD_ID} .fpc-lang[lang="en"]{display:block}
html[lang="ar"] #${FIRST_PAINT_CARD_ID} .fpc-lang[lang="ar"]{display:block}`;

/** Bilingual payload; the stylesheet above renders exactly one language. */
export const FIRST_PAINT_CARD_SCRIPT = `(function(){try{
var p=location.pathname.replace(/\\/+$/,'')||'/';
if(p!=='/'&&p!=='/login')return;
var q=location.search||'',h=location.hash||'';
if(/[?&](reset|verify|cloudAuthError)=/.test(q))return;
if(h.indexOf('#cloudAuth')===0)return;
var done=true;
try{done=localStorage.getItem('osler-onboarding-complete')!==null}catch(e){return}
if(done)return;
try{
if(localStorage.getItem('osler-local-session'))return;
if(localStorage.getItem('osler-cloud-refresh-v1'))return;
if(sessionStorage.getItem('osler-cloud-session-v1'))return;
}catch(e){}
if(document.getElementById('${FIRST_PAINT_CARD_ID}'))return;
var el=document.createElement('div');
el.id='${FIRST_PAINT_CARD_ID}';
el.setAttribute('aria-hidden','true');
el.innerHTML=${JSON.stringify(CARD_HTML)};
(document.body||document.documentElement).appendChild(el);
}catch(e){}})();`;
