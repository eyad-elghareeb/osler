"use client"

import * as React from "react"
import * as DialogPrimitive from "@radix-ui/react-dialog"
import { XIcon } from "lucide-react"
import { AnimatePresence, m as Motion, useReducedMotion } from "framer-motion"

import { modalMaterialise, settleMaterialise } from "@/lib/osler/motion"
import { pressRect, type PressRect } from "@/lib/osler/press-origin"
import { useCoveredMotionPause } from "@/hooks/use-covered-motion-pause"
import { isConstrainedDevice } from "@/lib/osler/performance"
import { cn } from "@/lib/utils"
import { useI18n } from "@/components/osler/i18n-provider"
import {
  ReturnFocusProvider,
  useReturnFocusHandler,
} from "@/components/ui/return-focus"

/**
 * The dialog's open state is mirrored into a context so the content can run its
 * own exit. Radix unmounts on close, which rules out both a CSS-keyframe exit
 * and a framer one — `AnimatePresence` needs the child to stay rendered for the
 * length of the exit, so the primitive owns the state and hands it down.
 *
 * Why (apple-design §3): a dialog that is closing and gets re-opened must carry
 * on from where it is on screen, not restart. A spring re-targets from the
 * presentation value; a keyframe cannot. The exit is the exact reverse of the
 * entry (§7 — leave along the path you arrived on).
 */
/* The press capture lives in lib/osler/press-origin.ts, because the alert
 * dialog needs the same one: two primitives with two private press records
 * would disagree the moment a confirm opens from a press the other module
 * never saw. */

const DialogStateCtx = React.createContext<{ open: boolean }>({ open: false })

function Dialog({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root>) {
  // Controlled when `open` is passed: the prop stays the single source of
  // truth, so a parent that refuses to close does not flicker. Uncontrolled
  // otherwise.
  const [uncontrolled, setUncontrolled] = React.useState<boolean>(defaultOpen ?? false)
  const shown = open ?? uncontrolled
  return (
    <DialogStateCtx.Provider value={{ open: shown }}>
      <ReturnFocusProvider open={shown}>
        <DialogPrimitive.Root
          data-slot="dialog"
          open={shown}
          onOpenChange={(next) => {
            setUncontrolled(next)
            onOpenChange?.(next)
          }}
          {...props}
        />
      </ReturnFocusProvider>
    </DialogStateCtx.Provider>
  )
}

function DialogTrigger({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />
}

function DialogClose({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fill-mode-both data-[state=closed]:duration-200 fixed inset-0 z-50 bg-black/50",
        className
      )}
      {...props}
    />
  )
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  anchorRef,
  onCloseAutoFocus,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean
  /** The element that opened this dialog. When given, the surface scales from
   *  it rather than from its own centre (apple-design §7, anchored origins).
   *  Pass the trigger's ref at the call site — do not look one up in the DOM,
   *  which breaks the moment two surfaces are open at once. */
  anchorRef?: React.RefObject<HTMLElement | null>
}) {
  const { t } = useI18n()
  const { open } = React.useContext(DialogStateCtx)
  const handleCloseAutoFocus = useReturnFocusHandler(onCloseAutoFocus)
  const reduceMotion = useReducedMotion()
  // The page under the modal stops moving while it is up (see the hook).
  useCoveredMotionPause(open)
  // A callback ref, not a plain one: AnimatePresence mounts the surface a
  // frame after `open` flips, so the first layout effect of an opening sees a
  // null ref and bails. Mirroring the node into state re-runs the origin
  // effect the moment the element actually exists.
  const [contentNode, setContentNode] = React.useState<HTMLDivElement | null>(null)
  const contentRef = React.useCallback((node: HTMLDivElement | null) => setContentNode(node), [])
  const [origin, setOrigin] = React.useState<string>("50% 50%")

  React.useLayoutEffect(() => {
    const el = contentNode
    if (!open || !el) {
      setOrigin("50% 50%")
      return
    }
    // An explicit anchor wins. Otherwise the press that opened this dialog is
    // the anchor, which is what makes the origin work at every call site
    // without a prop; failing both, the surface grows from its own centre.
    const explicit = anchorRef?.current
    const anchorRect: PressRect | null = explicit
      ? (() => {
          const r = explicit.getBoundingClientRect()
          return { x: r.left, y: r.top, w: r.width, h: r.height }
        })()
      : pressRect()
    if (!anchorRect) {
      setOrigin("50% 50%")
      // Say so in the DOM. A silent centre fallback is the failure mode this
      // design invites, and a browser flow can list every dialog that took it
      // with `[data-slot="dialog-content"][data-origin="centre"]`.
      el.setAttribute("data-origin", "centre")
      return
    }
    // Measured from the *untransformed* box: the surface is already scaling
    // through its entry spring when this runs, so getBoundingClientRect() would
    // return a shrunk rect and pull the origin off by ~2% of the box (17px at
    // 390). offsetWidth/offsetLeft ignore the transform; the centring
    // `translate` on the class has to be added back, because that one moves the
    // box on screen.
    const measure = (): boolean => {
      const w = el.offsetWidth
      const h = el.offsetHeight
      if (!w || !h) return false
      const cs = getComputedStyle(el)
      const px = (token: string | undefined, basis: number) => {
        if (!token || token === "none") return 0
        const n = Number.parseFloat(token)
        if (Number.isNaN(n)) return 0
        return token.trim().endsWith("%") ? (n / 100) * basis : n
      }
      const parts = cs.translate?.split(" ") ?? []
      const tx = px(parts[0], w)
      const ty = px(parts[1], h)
      const x = anchorRect.x + anchorRect.w / 2 - (el.offsetLeft + tx)
      const y = anchorRect.y + anchorRect.h / 2 - (el.offsetTop + ty)
      setOrigin(`${Math.round(x)}px ${Math.round(y)}px`)
      el.setAttribute("data-origin", explicit ? "anchor" : "press")
      return true
    }
    if (measure()) return
    // A surface whose content renders after it opens has no box yet on the
    // first frame. Measure again as it settles, and stop at the first one that
    // lands: the origin is expressed in the box's own space, so it has to be
    // taken against the box the user will actually see.
    if (typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(() => {
      if (measure()) ro.disconnect()
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [open, anchorRef, contentNode])

  // Materialise, not just fade-and-zoom: the surface comes up out of a blur,
  // so it reads as forming in front of the page rather than as a flat card
  // sliding over it. Blur runs on the surface, which is a small, transient
  // layer - the scrim keeps its plain fade so the page behind it does not
  // re-rasterise every frame of the transition.
  const materialise = modalMaterialise()
  const enter = reduceMotion
    ? { opacity: 0 }
    : { ...materialise.enter, y: 8 }
  const rest = reduceMotion
    ? { opacity: 1 }
    : { ...materialise.rest, y: 0 }

  return (
    <DialogPrimitive.Portal data-slot="dialog-portal" forceMount>
      {/* One AnimatePresence per animated element, with the Radix primitive as
       * the direct child via `asChild` so the motion element underneath it
       * receives the presence context. A single AnimatePresence wrapping both
       * in a Fragment does not work: a Fragment is not a motion component, so
       * nothing runs an exit and the surface unmounts instantly (measured:
       * gone 90ms after Escape, before the exit could start). */}
      <AnimatePresence>
        {open && (
          <DialogPrimitive.Overlay asChild forceMount key="osler-dialog-overlay">
            <Motion.div
              data-slot="dialog-overlay"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.18, ease: [0.32, 0.72, 0, 1] }}
              // The dim is a material, not just a colour: the page behind a
              // modal blurs back, so the two surfaces read as one screen with
              // something on top of it. A class rather than an inline style, so
              // the app-wide [data-blur="off"] rule keeps reaching it; the tier
              // is read directly rather than borrowed from the materialise
              // decision, because a full-screen backdrop pass is the most
              // expensive thing in this work.
              className={cn(
                "fixed inset-0 z-50 bg-black/50",
                !isConstrainedDevice() && "backdrop-blur-md",
              )}
            />
          </DialogPrimitive.Overlay>
        )}
      </AnimatePresence>
      <AnimatePresence>
        {open && (
          <DialogPrimitive.Content asChild forceMount key="osler-dialog-content" onCloseAutoFocus={handleCloseAutoFocus} {...props}>
            <Motion.div
              ref={contentRef}
              data-slot="dialog-content"
              aria-modal="true"
              initial={enter}
              animate={rest}
              exit={enter}
              transition={
                reduceMotion
                  ? { duration: 0.16 }
                  : { type: "spring", bounce: 0, duration: 0.32 }
              }
              style={{ transformOrigin: origin }}
              // Drop the filter once the surface has settled. blur(0px) is
              // still a live filter layer, which keeps the whole dialog
              // rasterised for as long as it is open for no visual gain; the
              // exit re-adds it when the surface animates back out.
              onAnimationComplete={() => {
                if (!reduceMotion) settleMaterialise(contentNode)
              }}
              className={cn(
                "bg-card fixed top-[50%] left-[50%] z-50 grid w-full max-w-[calc(100%-2rem)] max-h-[min(85dvh,calc(100dvh-var(--osler-keyboard-height,0px)))] overflow-y-auto translate-x-[-50%] translate-y-[-50%] gap-4 rounded-xl border p-6 shadow-e3 sm:max-w-lg [&>*]:min-w-0",
                className
              )}
            >
              {children}
              {showCloseButton && (
                <DialogPrimitive.Close
                  data-slot="dialog-close"
                  className="ring-offset-background focus-visible:ring-ring data-[state=open]:bg-accent data-[state=open]:text-muted-foreground absolute top-1.5 end-1.5 flex size-9 items-center justify-center rounded-xs opacity-70 transition-opacity hover:opacity-100 focus-visible:ring-2 focus-visible:ring-offset-2 focus:outline-hidden disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"
                >
                  <XIcon />
                  <span className="sr-only">{t("common.close")}</span>
                </DialogPrimitive.Close>
              )}
            </Motion.div>
          </DialogPrimitive.Content>
        )}
      </AnimatePresence>
    </DialogPrimitive.Portal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col gap-2 text-center sm:text-left", className)}
      {...props}
    />
  )
}

function DialogFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "flex flex-col-reverse flex-wrap gap-2 sm:flex-row sm:justify-end",
        className
      )}
      {...props}
    />
  )
}

function DialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn("text-lg leading-none font-semibold", className)}
      {...props}
    />
  )
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn("text-muted-foreground text-sm", className)}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
}
