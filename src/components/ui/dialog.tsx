"use client"

import * as React from "react"
import * as DialogPrimitive from "@radix-ui/react-dialog"
import { XIcon } from "lucide-react"
import { AnimatePresence, m as Motion, useReducedMotion } from "framer-motion"

import { cn } from "@/lib/utils"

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
      <DialogPrimitive.Root
        data-slot="dialog"
        open={shown}
        onOpenChange={(next) => {
          setUncontrolled(next)
          onOpenChange?.(next)
        }}
        {...props}
      />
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
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean
  /** The element that opened this dialog. When given, the surface scales from
   *  it rather than from its own centre (apple-design §7, anchored origins).
   *  Pass the trigger's ref at the call site — do not look one up in the DOM,
   *  which breaks the moment two surfaces are open at once. */
  anchorRef?: React.RefObject<HTMLElement | null>
}) {
  const { open } = React.useContext(DialogStateCtx)
  const reduceMotion = useReducedMotion()
  const contentRef = React.useRef<HTMLDivElement>(null)
  const [origin, setOrigin] = React.useState<string>("50% 50%")

  React.useLayoutEffect(() => {
    const anchor = anchorRef?.current
    const el = contentRef.current
    if (!open || !anchor || !el) {
      setOrigin("50% 50%")
      return
    }
    // Measured from the *untransformed* box. This effect runs on the first
    // frame of the entry spring, when the surface is already at 0.96 scale, so
    // getBoundingClientRect() returns a shrunken rect and pulls the origin off
    // by ~2% of the box (17px at 390). offsetLeft/offsetTop are layout values
    // and ignore the transform; the centring `translate` on the class has to be
    // added back, because that one does move the box on screen.
    const a = anchor.getBoundingClientRect()
    const w = el.offsetWidth
    const h = el.offsetHeight
    if (!w || !h) return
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
    const x = a.left + a.width / 2 - (el.offsetLeft + tx)
    const y = a.top + a.height / 2 - (el.offsetTop + ty)
    setOrigin(`${Math.round(x)}px ${Math.round(y)}px`)
  }, [open, anchorRef])

  const enter = reduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: 8 }
  const rest = reduceMotion ? { opacity: 1 } : { opacity: 1, scale: 1, y: 0 }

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
              className="fixed inset-0 z-50 bg-black/50"
            />
          </DialogPrimitive.Overlay>
        )}
      </AnimatePresence>
      <AnimatePresence>
        {open && (
          <DialogPrimitive.Content asChild forceMount key="osler-dialog-content" {...props}>
            <Motion.div
              ref={contentRef}
              data-slot="dialog-content"
              initial={enter}
              animate={rest}
              exit={enter}
              transition={
                reduceMotion
                  ? { duration: 0.16 }
                  : { type: "spring", bounce: 0, duration: 0.32 }
              }
              style={{ transformOrigin: origin }}
              className={cn(
                "bg-card fixed top-[50%] left-[50%] z-50 grid w-full max-w-[calc(100%-2rem)] max-h-[min(85dvh,calc(100dvh-var(--osler-keyboard-height,0px)))] overflow-y-auto translate-x-[-50%] translate-y-[-50%] gap-4 rounded-xl border p-6 shadow-e3 sm:max-w-lg [&>*]:min-w-0",
                className
              )}
            >
              {children}
              {showCloseButton && (
                <DialogPrimitive.Close
                  data-slot="dialog-close"
                  className="ring-offset-background focus-visible:ring-ring data-[state=open]:bg-accent data-[state=open]:text-muted-foreground absolute top-4 end-4 rounded-xs opacity-70 transition-opacity hover:opacity-100 focus-visible:ring-2 focus-visible:ring-offset-2 focus:outline-hidden disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"
                >
                  <XIcon />
                  <span className="sr-only">Close</span>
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
