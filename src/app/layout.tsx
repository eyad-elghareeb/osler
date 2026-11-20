import type { Metadata } from "next";
import { Geist, Geist_Mono, Cairo, Newsreader, Playfair_Display, JetBrains_Mono, Google_Sans, Oswald } from "next/font/google";
import "./globals.css";
import { Toaster } from "@/components/ui/toaster";
import { OslerThemeProvider, THEME_INIT_SCRIPT } from "@/components/osler/theme-provider";
import { OslerI18nProvider } from "@/components/osler/i18n-provider";
import { AnimationsProvider } from "@/components/osler/animations-provider";
import { SerwistProvider } from "@/components/osler/serwist-provider";
import { AnalyticsProvider } from "@/components/osler/analytics-provider";
import { LANG_INIT_SCRIPT } from "@/lib/osler/i18n";
import { getBuildTimeSiteConfig } from "@/lib/osler/config.server";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

// English UI face — a quiet geometric sans that keeps dense admin tables and
// long study lists legible. LTR only: Arabic stays on Cairo (see globals.css).
const googleSans = Google_Sans({
  variable: "--font-google-sans",
  subsets: ["latin"],
  display: "swap",
  // Arabic users never render this Latin face — don't preload it for them.
  preload: false,
});

// Condensed display face for English section labels and numeric stat values.
// Lazy like the other content faces: it is fetched only where it is used.
const oswald = Oswald({
  variable: "--font-oswald",
  subsets: ["latin"],
  weight: ["500", "600", "700"],
  display: "swap",
  preload: false,
});

// Editorial serif for Library article body — high readability, warm tone.
// Content font: NOT preloaded (fetched lazily only by pages that render it)
// and `swap` — first paint never blocks on it; the service worker caches the
// files so repeat visits render the real face instantly.
//
// WHY `swap` AND NOT `optional`: `optional` gives the font a ~100ms block
// period and then PERMANENTLY drops it for that page load — the browser
// never swaps it in later. On a slow connection the download was skipped and
// the heading silently fell back to Georgia for the whole session ("Welcome
// back," on the dashboard rendering in the wrong face, intermittently, on
// exactly the slow devices that notice). `swap` always fetches the face and
// swaps it in when it arrives; next/font's metric-adjusted local fallback
// keeps the reflow invisible.
const newsreader = Newsreader({
  variable: "--font-newsreader",
  subsets: ["latin"],
  weight: ["400"],
  style: ["normal", "italic"],
  display: "swap",
  preload: false,
});

// Display serif for headings, pull quotes, brand moments — high contrast, elegant.
// Same lazy/swap treatment as Newsreader (see the note above).
const playfair = Playfair_Display({
  variable: "--font-playfair",
  subsets: ["latin"],
  weight: ["400", "700", "900"],
  style: ["normal", "italic"],
  display: "swap",
  preload: false,
});

// Purpose-built monospace for code — better legibility than Geist Mono at small sizes.
// Same lazy/swap treatment as Newsreader (see the note above).
const jetbrainsMono = JetBrains_Mono({
  variable: "--font-jetbrains-mono",
  subsets: ["latin"],
  weight: ["400", "500", "700"],
  display: "swap",
  preload: false,
});

// Cairo covers Latin + Arabic; we load it as a variable font so the same family
// can render both UI English and UI Arabic without reflow.
const cairo = Cairo({
  variable: "--font-cairo",
  subsets: ["arabic", "latin"],
  display: "swap",
});

/**
 * Read the site identity from `osler.config.json` at build time so the static
 * metadata (`<title>`, OpenGraph, PWA manifest name) reflects the user's
 * customisation. Falls back to "Osler" defaults when the config is absent.
 *
 * On the client, the i18n provider overlays the same config values on
 * `t("app.name")` / `t("app.tagline")` so the in-app brand mark and document
 * title stay in sync after hydration.
 */
const siteConfig = getBuildTimeSiteConfig();
const siteName = siteConfig.name;
const siteTagline = siteConfig.tagline;
const siteShortName = siteConfig.shortName;

/** How long the app may take to hydrate before the boot gate speaks up. */
const BOOT_GATE_MS = 10000;

/**
 * Pre-hydration WCO snapshot (see the script tag below). Mirrors the
 * subscriber's publication: html[data-wco] plus the measured --osler-controls-*.
 */
const WCO_INIT_SCRIPT = `(function(){try{var o=window.navigator.windowControlsOverlay;if(!o)return;var d=document.documentElement;var t=o.visible&&!(document.fullscreenElement);if(t){d.dataset.wco="on";var b=o.getTitlebarAreaRect&&o.getTitlebarAreaRect();if(b){var w=Math.ceil(Math.max(0,window.innerWidth-b.right)),l=Math.ceil(Math.max(0,b.x));if(w>0)d.style.setProperty("--osler-controls-w",w+"px");if(l>0){d.style.setProperty("--osler-controls-left",l+"px");d.dataset.wcoLeft="on";}}}}catch(e){}})();`;

/**
 * Critical CSS for the boot gate, inlined so it renders even when the app
 * stylesheet is one of the files that failed to load. Semantic tokens only —
 * the gate must be legible in all 16 themes without knowing which is active.
 */
const BOOT_GATE_CSS = `
#osler-boot-gate{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;padding:1.5rem;background:var(--background);color:var(--foreground);font-family:var(--font-geist-sans),system-ui,-apple-system,sans-serif}
#osler-boot-gate[hidden]{display:none}
.osler-boot-gate__card{max-width:24rem;text-align:center}
.osler-boot-gate__title{font-size:1rem;font-weight:600;margin:0 0 .5rem}
.osler-boot-gate__body{font-size:.875rem;line-height:1.5;opacity:.75;margin:0 0 1.25rem}
.osler-boot-gate__btn{font:inherit;font-size:.875rem;font-weight:600;padding:.55rem 1.1rem;border-radius:.6rem;border:1px solid var(--border);background:var(--primary);color:var(--primary-foreground);cursor:pointer}
.osler-boot-gate__btn:hover{background:var(--primary-hover)}
#osler-boot-gate [lang="ar"]{display:none}
html[lang="ar"] #osler-boot-gate [lang="en"]{display:none}
html[lang="ar"] #osler-boot-gate [lang="ar"]{display:inline}
`;

/**
 * Arms the boot gate. Runs before any bundle, so it works precisely when the
 * bundle does not: no timer here ever fires once the route has marked itself
 * ready, and `<RouteReady />` removes the node on mount.
 *
 * The gate node is created with raw DOM APIs, NEVER as React JSX. It used to
 * be a `<div>` rendered by this layout — and `<RouteReady />` removed it with
 * `getElementById().remove()`. Deleting a React-managed node behind React's
 * back corrupts the fiber tree: the very next navigation commit then throws
 * `insertBefore`/`removeChild` "not a child of this node" errors and the new
 * route renders empty, while a full reload (fresh tree) works fine. That was
 * the "every navigation shows an error, reload fixes it" report. A node React
 * never rendered is invisible to the reconciler, so native removal is safe.
 */
const BOOT_GATE_SCRIPT = `(function(){var t=${BOOT_GATE_MS};var HTML='<div class="osler-boot-gate__card"><p class="osler-boot-gate__title"><span lang="en">Still loading…</span><span lang="ar">\\u0644\\u0627 \\u064a\\u0632\\u0627\\u0644 \\u0627\\u0644\\u062a\\u062d\\u0645\\u064a\\u0644 \\u062c\\u0627\\u0631\\u064a\\u064b\\u0627\\u2026</span></p><p class="osler-boot-gate__body"><span lang="en">This page is taking longer than usual. It may need a connection to finish loading.</span><span lang="ar">\\u062a\\u0633\\u062a\\u063a\\u0631\\u0642 \\u0647\\u0630\\u0647 \\u0627\\u0644\\u0635\\u0641\\u062d\\u0629 \\u0648\\u0642\\u062a\\u064b\\u0627 \\u0623\\u0637\\u0648\\u0644 \\u0645\\u0646 \\u0627\\u0644\\u0645\\u0639\\u062a\\u0627\\u062f. \\u0642\\u062f \\u062a\\u062d\\u062a\\u0627\\u062c \\u0625\\u0644\\u0649 \\u0627\\u062a\\u0635\\u0627\\u0644 \\u0644\\u0625\\u0643\\u0645\\u0627\\u0644 \\u0627\\u0644\\u062a\\u062d\\u0645\\u064a\\u0644.</span></p><button type="button" class="osler-boot-gate__btn" data-retry="1"><span lang="en">Reload</span><span lang="ar">\\u0625\\u0639\\u0627\\u062f\\u0629 \\u0627\\u0644\\u062a\\u062d\\u0645\\u064a\\u0644</span></button></div>';function ready(){return window.__OSLER_ROUTE_READY__===true}function ensure(){try{if(ready())return null;var el=document.getElementById("osler-boot-gate");if(!el){el=document.createElement("div");el.id="osler-boot-gate";el.setAttribute("hidden","");el.innerHTML=HTML;var b=el.querySelector("[data-retry]");if(b)b.addEventListener("click",function(){location.reload()});(document.body||document.documentElement).appendChild(el)}return el}catch(e){return null}}function gate(){var el=ensure();if(el){try{el.removeAttribute("hidden")}catch(e){}}}document.addEventListener("DOMContentLoaded",ensure);setTimeout(gate,t);window.addEventListener("load",function(){setTimeout(gate,t)});document.addEventListener("visibilitychange",function(){if(document.visibilityState==="visible")setTimeout(gate,1500)});window.addEventListener("online",function(){setTimeout(gate,1500)})})();`;

/**
 * Absolute base for og:image / twitter:image / og:url resolution. Next
 * defaults to `http://localhost:3000` when this is unset, which bakes an
 * insecure localhost URL into the static HTML and breaks link previews on
 * other devices. Prefer the configured canonical origin, falling back to
 * the Cloudflare Pages build URL when deploying there.
 */
const siteUrl = siteConfig.url ?? process.env.CF_PAGES_URL;
const metadataBase = siteUrl ? new URL(siteUrl) : undefined;

export const metadata: Metadata = {
  ...(metadataBase ? { metadataBase } : {}),
  title: `${siteName} — ${siteTagline}`,
  description:
    `${siteName} — Quiz, Question Bank, Flashcards, Written Prompts, and OSCE clinical cases.`,
  keywords: [
    siteName,
    "medical",
    "USMLE",
    "quiz",
    "flashcards",
    "OSCE",
    "question bank",
  ],
  authors: [{ name: siteConfig.organisation }],
  manifest: "/manifest.webmanifest",
  applicationName: siteName,
  appleWebApp: {
    capable: true,
    // NOTE (iPadOS 26 PWA experiment): statusBarStyle intentionally OMITTED.
    // Opaque black was tested and did not clear the glass smear; community
    // reports say 26.1+ ignores the tag. Absent may take a different OS path
    // than any explicit value — testing that before finalizing the spacer.
    title: siteShortName,
  },
  formatDetection: {
    telephone: false,
  },
  icons: {
    icon: [
      { url: "/assets/favicon.png", sizes: "32x32", type: "image/png" },
      { url: "/assets/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/assets/icons/icon-512.png", sizes: "512x512", type: "image/png" },
      { url: "/assets/icon.svg", sizes: "any", type: "image/svg+xml" },
    ],
    apple: [{ url: "/assets/icons/apple-touch-icon.png" }],
  },
  openGraph: {
    title: `${siteName} — ${siteTagline}`,
    description: `${siteName} — High-yield question bank, active recall flashcards, OSCE simulation, and clinical reference library. Adaptive, offline-ready, and open-source.`,
    siteName: siteName,
    type: "website",
    // Relative URL — instance-agnostic, crawlers resolve against page URL.
    // PNG is used for widest preview support (SVG isn't rendered as an
    // og:image by most crawlers, including Facebook/Meta's and Twitter/X's).
    // Section routes (qbank, flashcards, osce, library, videos) override
    // this with a more specific image via their own layout.tsx metadata —
    // see scripts/generate-social-images.js for how these are generated.
    images: [{ url: "/assets/og-image.png", width: 1200, height: 630, alt: `${siteName} — ${siteTagline}`, type: "image/png" }],
  },
  twitter: {
    card: "summary_large_image",
    title: `${siteName} — ${siteTagline}`,
    description: `${siteName} — High-yield question bank, active recall flashcards, OSCE simulation, and clinical reference library.`,
    images: ["/assets/og-image.png"],
  },
};

export const viewport = {
  // Standard mobile viewport.
  width: "device-width",
  initialScale: 1,
  // Pinch zoom stays enabled for accessibility (low-vision users) — the
  // `touch-action: manipulation` rule on `body` in globals.css already
  // suppresses the accidental double-tap zoom that breaks the immersive
  // feel, so there is no need for `maximumScale: 1, userScalable: false`
  // (both fail the axe meta-viewport accessibility check).
  // `cover` extends the layout under the iOS notch / Dynamic Island and
  // the Android status bar / navigation bar. The .safe-pt / .safe-pb /
  // .safe-screen utilities in globals.css then add the correct env()
  // padding so content never sits underneath the system chrome.
  viewportFit: "cover",
  // When the virtual keyboard opens, resize the layout viewport instead of
  // overlaying it: dvh-based fullscreen shells shrink and flex composers
  // (AI / OSCE chat bars, reader toolbar) re-flow above the keyboard rather
  // than being covered by it. Honored by Chrome 108+ / Safari 26+, ignored
  // (harmless no-op) everywhere else.
  interactiveWidget: "resizes-content",
  // Tell iOS Safari this is a standalone-capable PWA — the OS will hide
  // the URL bar and add the native app-switcher snapshot when launched
  // from the home screen.
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: "#050911" },
    { media: "(prefers-color-scheme: light)", color: "#f9fcff" },
  ],
} as const;

import { OslerSessionProvider } from "@/lib/osler/session-context";
import { RouteGuard } from "@/components/osler/route-guard";
import { AccountConflictDialog } from "@/components/osler/account-conflict-dialog";

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`dark ${geistSans.variable} ${geistMono.variable} ${newsreader.variable} ${playfair.variable} ${jetbrainsMono.variable} ${cairo.variable} ${googleSans.variable} ${oswald.variable}`}
      data-blur="off"
    >
      <head>
        <meta name="theme-color" content="#050911" media="(prefers-color-scheme: dark)" />
        <meta name="theme-color" content="#f9fcff" media="(prefers-color-scheme: light)" />
        {/* Resource hints — warm the critical cross-origin sockets before first
            fetch. DNS prefetch + preconnect pair helps on older browsers. Only
            the 3 most-used origins are hinted to avoid wasting slots. */}
        <link rel="dns-prefetch" href="https://generativelanguage.googleapis.com" />
        <link rel="preconnect" href="https://generativelanguage.googleapis.com" crossOrigin="anonymous" />
        <link rel="dns-prefetch" href="https://www.youtube.com" />
        <link rel="preconnect" href="https://www.youtube.com" crossOrigin="anonymous" />
        <link rel="dns-prefetch" href="https://0.peerjs.com" />
        <link rel="apple-touch-icon" href="/assets/icons/apple-touch-icon.png" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="mobile-web-app-capable" content="yes" />
        {/* status-bar-style meta intentionally absent (see appleWebApp above) */}
        <meta name="apple-mobile-web-app-title" content={siteShortName} />
        <meta name="mobile-web-app-title" content={siteShortName} />
        <meta name="format-detection" content="telephone=no" />
        <script dangerouslySetInnerHTML={{ __html: LANG_INIT_SCRIPT }} />
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        {/* WCO pre-init: raw inline script per the boot-scripts contract (constraint
         * #333) — next/script would defer it and the first WCO frame would paint
         * with Chromium's env(safe-area-inset-top) alias double-counting into the
         * bars and no controls reservation yet (bars ~40px too tall, tools under
         * the caption cluster until React's subscriber catches up). Snapshot only;
         * the subscriber in native/window-controls.ts re-publishes the same shape. */}
        <script dangerouslySetInnerHTML={{ __html: WCO_INIT_SCRIPT }} />
        {/* Pre-hydration boot gate.
         *
         * A cached route shell whose JS chunks are missing (offline, a cache
         * eviction, a deploy mid-load) paints the static HTML and never boots
         * React — a blank page that no error boundary can catch, because the
         * boundary is part of the bundle that failed. This is the iPad-class
         * report verbatim: the dashboard works, another route is empty.
         *
         * The gate node is created by the inline script below with raw DOM
         * APIs — never as JSX. A previous version rendered the node in this
         * layout and removed it natively on boot, which corrupted the fiber
         * tree and broke every later navigation commit (see BOOT_GATE_SCRIPT).
         * Styled with semantic tokens inline (not globals.css) so it is
         * legible even when the stylesheet is one of the files that broke.
         *
         * Copy is shipped in both languages and selected by <html lang>, which
         * `LANG_INIT_SCRIPT` sets from the user's stored choice — pre-hydration
         * markup cannot reach the i18n provider. */}
        <style>{BOOT_GATE_CSS}</style>
        <script dangerouslySetInnerHTML={{ __html: BOOT_GATE_SCRIPT }} />
      </head>
      <body
        className="antialiased bg-background text-foreground"
      >
        <SerwistProvider>
          <OslerThemeProvider>
            <OslerI18nProvider>
              <OslerSessionProvider>
                <RouteGuard>
                  <AnalyticsProvider>
                    <AnimationsProvider>{children}</AnimationsProvider>
                  </AnalyticsProvider>
                </RouteGuard>
                {/* Account-switch / guest-upgrade conflict prompt. Mounted at
                    the root layout (not inside AppShell) so it can also fire
                    on /login after a register — the user picks a resolution
                    before the RouteGuard redirects them to the app. */}
                <AccountConflictDialog />
              </OslerSessionProvider>
            </OslerI18nProvider>
          </OslerThemeProvider>
        </SerwistProvider>
        <Toaster />
      </body>
    </html>
  );
}
