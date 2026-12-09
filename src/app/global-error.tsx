"use client";

import * as React from "react";
import { haptic } from "@/lib/osler/native";

/**
 * Last-resort error boundary: `global-error.tsx` (Next.js requires a default
 * export here, like `page.tsx`).
 *
 * `src/app/error.tsx` is a *route-segment* boundary, so it can only catch
 * throws from the page it wraps. Anything thrown by the root layout's own
 * provider chain — `SerwistProvider`, `OslerThemeProvider`,
 * `OslerI18nProvider`, `OslerSessionProvider`, `RouteGuard` — happens strictly
 * ABOVE that boundary and therefore had no handler at all. React unmounts the
 * tree, `error.tsx` never runs, and the student gets a blank white page with no
 * message and no way forward.
 *
 * That is not hypothetical: `getConfig()` deep-cloned the defaults with
 * `structuredClone`, a WebKit/iOS 15.4 global. On any older device the first
 * config read threw inside `OslerSessionProvider` and produced exactly the
 * silent white screen reported from iOS. `config.ts` no longer uses it, but the
 * shape of the bug is what this file closes: any future throw above the
 * segment boundary now has to render something a student can act on.
 *
 * The root layout is REPLACED by this component, so it must render its own
 * `<html>`/`<body>` — and it cannot rely on globals.css having loaded, which is
 * often the very thing that failed. Critical styles are therefore inline and
 * read only semantic tokens.
 *
 * Copy ships in both languages, selected by `<html lang>`, which
 * `LANG_INIT_SCRIPT` already sets from the stored choice. `t()` is genuinely
 * unavailable here: this component sits outside the i18n provider by design.
 */
export default function GlobalError({ error }: { error: Error & { digest?: string } }) {
  const [lang, setLang] = React.useState<"en" | "ar">("en");

  React.useEffect(() => {
    console.error("[osler] app failed to start:", error);
    haptic("error");
    setLang(document.documentElement.lang === "ar" ? "ar" : "en");
  }, [error]);

  const copy = {
    en: {
      title: "Osler couldn’t start",
      body: "This is a bug on our side, not something you did. Reloading usually fixes it.",
      reload: "Reload",
    },
    ar: {
      title: "تعذّر تشغيل Osler",
      body: "هذه مشكلة لدينا وليست منك. غالبًا ما يحلّها إعادة تحميل الصفحة.",
      reload: "إعادة التحميل",
    },
  }[lang];

  return (
    <html lang={lang} data-blur="off" suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewportFit=cover" />
        <style>{CRITICAL_CSS}</style>
      </head>
      <body
        style={{
          margin: 0,
          // vh, not dvh: dvh is itself WebKit/iOS 15.4, which is exactly the
          // floor this component exists to survive.
          minHeight: "100vh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "1.5rem",
          background: "var(--background, #050911)",
          color: "var(--foreground, #f9fcff)",
          // Cairo first: this screen renders Arabic copy too, and Geist is a
          // Latin-only face. With Geist first the Arabic fell through to the
          // system face while the Latin text stayed on Geist.
          fontFamily:
            "var(--font-cairo), var(--font-geist-sans), system-ui, -apple-system, 'Segoe UI', sans-serif",
        }}
      >
        <div style={{ maxWidth: "24rem", textAlign: "center" }}>
          <h1 style={{ fontSize: "1rem", fontWeight: 600, margin: "0 0 0.5rem" }}>
            {copy.title}
          </h1>
          <p style={{ fontSize: "0.875rem", lineHeight: 1.5, opacity: 0.75, margin: "0 0 1.25rem" }}>
            {copy.body}
          </p>
          {/* A full reload, not reset(): a throw this far up usually means a
              chunk never executed, and only a reload re-fetches it. Matches the
              boot gate's retry. */}
          <button
            type="button"
            onClick={() => {
              haptic("light");
              location.reload();
            }}
            style={{
              font: "inherit",
              fontSize: "0.875rem",
              fontWeight: 600,
              padding: "0.55rem 1.1rem",
              borderRadius: "0.6rem",
              border: "1px solid var(--border, rgba(255,255,255,0.12))",
              background: "var(--primary, #2f6df6)",
              color: "var(--primary-foreground, #fff)",
              cursor: "pointer",
            }}
          >
            {copy.reload}
          </button>
          {error.digest ? (
            <p style={{ fontSize: "0.6875rem", opacity: 0.5, marginTop: "1.5rem" }}>
              {error.digest}
            </p>
          ) : null}
        </div>
      </body>
    </html>
  );
}

/**
 * Mirrors the boot gate's palette: semantic tokens with a literal fallback, so
 * the surface is legible in every theme AND when the token block never parsed.
 */
const CRITICAL_CSS = `:root{--background:#050911;--foreground:#f9fcff;--primary:#2f6df6;--primary-foreground:#fff;--border:rgba(255,255,255,.12)}@media (prefers-color-scheme:light){:root{--background:#f9fcff;--foreground:#0b1626;--primary:#1d4ed8}}button:focus-visible{outline:2px solid var(--primary);outline-offset:2px}`;
