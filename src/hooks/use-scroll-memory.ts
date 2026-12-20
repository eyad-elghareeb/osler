"use client";

import * as React from "react";
import { usePathname } from "next/navigation";
import { recallScroll, rememberScroll, scrollKey } from "@/lib/osler/native/scroll-memory";

/**
 * Keeps the app's scroll container where the user left it.
 *
 * Why this exists: the browser restores the *document* scroll on back and
 * forward, and this app never scrolls the document (`html, body { overflow:
 * hidden }` — globals.css:341). Every view mounts its own `.osler-page`, so
 * the offset has to be saved and re-applied by hand. Measured before this
 * hook: a tab round-trip (Q-Bank scrolled to 600 → Learn → Q-Bank) came back
 * at 0.
 *
 * Save path: one capture-phase scroll listener on the document, so it follows
 * whichever `.osler-page` the current view mounted without every view having
 * to opt in. The key is the live location (pathname + query), read at event
 * time, so a drill-in has its own slot and the hub it came from keeps its own.
 *
 * Restore path: after the route commits the new scroller does not exist yet on
 * the first frame, and its content may still be laying out, so this retries
 * across a bounded number of frames until the offset actually lands. It stops
 * the moment it lands, so it never fights a user scroll.
 *
 * Deliberately not using useSearchParams: this runs in the app shell, and a
 * search-params read there would need a Suspense boundary for the static
 * export. The location is read inside effects instead.
 */
const SCROLLER = ".osler-page";
const MAX_FRAMES = 40; // ~650ms at 60fps — longer than a view takes to paint

export function useScrollMemory(): void {
  const pathname = usePathname() || "/";

  React.useEffect(() => {
    const onScroll = (e: Event) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      const el = target.closest<HTMLElement>(SCROLLER);
      if (!el) return;
      rememberScroll(scrollKey(window.location.pathname, window.location.search), el.scrollTop);
    };
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => document.removeEventListener("scroll", onScroll, true);
  }, []);

  React.useEffect(() => {
    const wanted = recallScroll(scrollKey(window.location.pathname, window.location.search));
    if (wanted === null) return;
    let frame = 0;
    let raf = 0;
    const attempt = () => {
      const el = document.querySelector<HTMLElement>(SCROLLER);
      if (el && el.scrollHeight > el.clientHeight) {
        el.scrollTop = wanted;
        if (Math.abs(el.scrollTop - wanted) <= 2) return;
      }
      if (++frame < MAX_FRAMES) raf = requestAnimationFrame(attempt);
    };
    raf = requestAnimationFrame(attempt);
    return () => cancelAnimationFrame(raf);
  }, [pathname]);
}
