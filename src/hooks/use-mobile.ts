import * as React from "react"

const MOBILE_BREAKPOINT = 768
// Tablet portrait / small-landscape band: wide enough for the desktop top
// nav, too narrow for side-by-side studio panes (qbank split, OSCE sidebar).
const TABLET_MAX_BREAKPOINT = 1024

export function useIsMobile() {
  // Read the width synchronously on first render (not in the effect below)
  // so phones paint the mobile layout immediately. The previous
  // effect-only init always first-rendered the desktop tree, then swapped
  // a frame later — a full-layout flash on every cold load on mobile.
  // SSR/prerender keeps `undefined` (→ false), matching the server HTML.
  const [isMobile, setIsMobile] = React.useState<boolean | undefined>(() =>
    typeof window === "undefined" ? undefined : window.innerWidth < MOBILE_BREAKPOINT,
  )

  React.useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`)
    // `mql.matches`, not `window.innerWidth`. The initialiser above may read
    // innerWidth because nothing else exists on the first render and the phone
    // must paint its layout immediately; a LISTENER may not, because the value
    // it would read is whatever the browser has got round to updating. On iOS
    // during an orientation change the media-query change can be delivered
    // while innerWidth still reports the old width, so a listener that
    // re-derived from it stored the old answer - and since the query never
    // changed again, nothing corrected it until a reload. That was the stuck
    // split/swipe mode on his iPad. The query's own `matches` is the answer the
    // browser keeps consistent, so it is the only thing a listener may write.
    const onChange = () => setIsMobile(mql.matches)
    mql.addEventListener("change", onChange)
    setIsMobile(mql.matches)
    return () => mql.removeEventListener("change", onChange)
  }, [])

  return !!isMobile
}

/** 768–1023px (iPad portrait and friends): the desktop chrome works, but
 *  multi-pane studio layouts stack into their compact variants. */
export function useIsTablet() {
  // Same synchronous first render as useIsMobile (see above).
  const [isTablet, setIsTablet] = React.useState<boolean | undefined>(() =>
    typeof window === "undefined"
      ? undefined
      : window.innerWidth >= MOBILE_BREAKPOINT && window.innerWidth < TABLET_MAX_BREAKPOINT,
  )

  React.useEffect(() => {
    const mql = window.matchMedia(`(min-width: ${MOBILE_BREAKPOINT}px) and (max-width: ${TABLET_MAX_BREAKPOINT - 1}px)`)
    // Same rule as useIsMobile above: the listener writes the query's answer,
    // never a fresh innerWidth read.
    const onChange = () => setIsTablet(mql.matches)
    mql.addEventListener("change", onChange)
    setIsTablet(mql.matches)
    return () => mql.removeEventListener("change", onChange)
  }, [])

  return !!isTablet
}
