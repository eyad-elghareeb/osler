"use client"

import * as React from "react"

/**
 * Focus return for controlled modal surfaces.
 *
 * Radix returns focus to its Trigger on close, but most Osler surfaces are
 * controlled (`open` + `onOpenChange`, opened from a plain button, a menu
 * item, or a keyboard shortcut) and have no Trigger at all. Those closes
 * dropped focus to <body>: a keyboard or switch user who opened the admin
 * nav drawer, a goal dialog, or a confirm lost their place and had to tab
 * from the top of the page again. The mobile search sheet carried a
 * hand-rolled fix for exactly this; this is that fix, once, for every
 * Dialog / Sheet / AlertDialog primitive.
 *
 * The root captures `document.activeElement` on the closed→open flip. A
 * layout effect in the root runs before Radix's FocusScope autofocus
 * (passive effects), so the capture is still the opener, not the first
 * control inside the surface. The content's `onCloseAutoFocus` then
 * focuses the opener back — unless the call site supplied its own handler
 * that already decided (the search sheet's), or the opener has since
 * unmounted (a menu item), gone inert, or been hidden, in which case
 * Radix's default stands.
 */

type OpenerRef = React.RefObject<HTMLElement | null>

const ReturnFocusCtx = React.createContext<OpenerRef | null>(null)

export function ReturnFocusProvider({
  open,
  children,
}: {
  open: boolean
  children: React.ReactNode
}) {
  const openerRef = React.useRef<HTMLElement | null>(null)
  const wasOpenRef = React.useRef(false)
  React.useLayoutEffect(() => {
    if (open && !wasOpenRef.current) {
      const el = document.activeElement
      openerRef.current =
        el instanceof HTMLElement && el !== document.body ? el : null
    }
    wasOpenRef.current = open
  }, [open])
  return (
    <ReturnFocusCtx.Provider value={openerRef}>
      {children}
    </ReturnFocusCtx.Provider>
  )
}

/**
 * The `onCloseAutoFocus` a modal content should pass to Radix: the call
 * site's own handler first, then focus back to the captured opener.
 */
export function useReturnFocusHandler(
  caller?: (event: Event) => void,
): (event: Event) => void {
  const openerRef = React.useContext(ReturnFocusCtx)
  return React.useCallback(
    (event: Event) => {
      caller?.(event)
      if (event.defaultPrevented) return
      const el = openerRef?.current
      if (!el || !el.isConnected) return
      if (el.closest("[inert]")) return
      // getClientRects, not offsetParent: a fixed tab-bar button (the admin
      // drawer's More tab) has no offsetParent in Chrome and is exactly the
      // opener this exists for. A display:none opener has no rects.
      if (el.getClientRects().length === 0) return
      event.preventDefault()
      el.focus()
    },
    [caller, openerRef],
  )
}
