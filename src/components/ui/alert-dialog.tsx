"use client"

import * as React from "react"
import * as AlertDialogPrimitive from "@radix-ui/react-alert-dialog"

import { anchoredOrigin, pressRect, rectOf } from "@/lib/osler/press-origin"
import { useCoveredMotionPause } from "@/hooks/use-covered-motion-pause"
import { isConstrainedDevice } from "@/lib/osler/performance"
import { cn } from "@/lib/utils"
import { buttonVariants } from "@/components/ui/button"
import {
  ReturnFocusProvider,
  useReturnFocusHandler,
} from "@/components/ui/return-focus"

function AlertDialog({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Root>) {
  const [uncontrolled, setUncontrolled] = React.useState<boolean>(
    defaultOpen ?? false,
  )
  const shown = open ?? uncontrolled
  return (
    <ReturnFocusProvider open={shown}>
      <AlertDialogPrimitive.Root
        data-slot="alert-dialog"
        open={shown}
        onOpenChange={(next) => {
          setUncontrolled(next)
          onOpenChange?.(next)
        }}
        {...props}
      />
    </ReturnFocusProvider>
  )
}

function AlertDialogTrigger({
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Trigger>) {
  return (
    <AlertDialogPrimitive.Trigger data-slot="alert-dialog-trigger" {...props} />
  )
}

function AlertDialogPortal({
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Portal>) {
  return (
    <AlertDialogPrimitive.Portal data-slot="alert-dialog-portal" {...props} />
  )
}

function AlertDialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Overlay>) {
  return (
    <AlertDialogPrimitive.Overlay
      data-slot="alert-dialog-overlay"
      className={cn(
        "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fill-mode-both data-[state=closed]:duration-200 fixed inset-0 z-50 bg-black/50",
        // Same material as the dialog overlay. Class not inline style, so
        // [data-blur="off"] still reaches it; tier read directly, same as the
        // dialog.
        !isConstrainedDevice() && "backdrop-blur-md",
        className
      )}
      {...props}
    />
  )
}

function AlertDialogContent({
  className,
  anchorRef,
  onCloseAutoFocus,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Content> & {
  /** The element that opened this confirm. When given, the surface grows from
   *  it rather than from its own centre. */
  anchorRef?: React.RefObject<HTMLElement | null>
}) {
  // Anchored origin, driven through a custom property because this surface
  // animates in CSS rather than framer: the keyframes scale it, and
  // transform-origin (set from --osler-dialog-origin in globals.css) decides
  // where that scale is measured from. Same three values as the dialog
  // primitive - anchor, press, centre - so a browser flow can assert one
  // vocabulary across every modal.
  // The content mounts only while the confirm is open, so mount == covered.
  useCoveredMotionPause(true)
  const handleCloseAutoFocus = useReturnFocusHandler(onCloseAutoFocus)
  const [node, setNode] = React.useState<HTMLDivElement | null>(null)
  const setContentNode = React.useCallback(
    (el: HTMLDivElement | null) => setNode(el),
    [],
  )
  React.useLayoutEffect(() => {
    const el = node
    if (!el) return
    const anchor = rectOf(anchorRef?.current) ?? pressRect()
    if (!anchor) {
      el.dataset.origin = "centre"
      el.style.setProperty("--osler-dialog-origin", "50% 50%")
      return
    }
    const measure = () => {
      const origin = anchoredOrigin(el, anchor)
      if (!origin) return false
      el.style.setProperty("--osler-dialog-origin", origin)
      el.dataset.origin = anchorRef?.current ? "anchor" : "press"
      return true
    }
    if (measure()) return
    // A confirm whose content renders after it opens has no box yet on the
    // first frame; take the origin against the box the user will see.
    if (typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(() => {
      if (measure()) ro.disconnect()
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [node, anchorRef])

  return (
    <AlertDialogPortal>
      <AlertDialogOverlay />
      <AlertDialogPrimitive.Content
        ref={setContentNode}
        data-slot="alert-dialog-content"
        onCloseAutoFocus={handleCloseAutoFocus}
        aria-modal="true"
        className={cn(
          // The materialise animation lives in globals.css (a CSS keyframe is
          // the only way to reach a surface tw-animate-css animates rather
          // than framer). The tw-animate classes stay as the fallback: if that
          // rule ever stops matching, the confirm still fades and zooms
          // instead of snapping in with no transition at all.
          "bg-card data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[state=open]:[animation-fill-mode:backwards] data-[state=closed]:[animation-fill-mode:both] fixed top-[50%] left-[50%] z-50 grid w-full max-w-[calc(100%-2rem)] max-h-[min(85dvh,calc(100dvh-var(--osler-keyboard-height,0px)))] overflow-y-auto translate-x-[-50%] translate-y-[-50%] gap-4 rounded-xl border p-6 shadow-e3 duration-200 sm:max-w-lg [&>*]:min-w-0",
          className
        )}
        {...props}
      />
    </AlertDialogPortal>
  )
}

function AlertDialogHeader({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-dialog-header"
      className={cn("flex flex-col gap-2 text-center sm:text-left", className)}
      {...props}
    />
  )
}

function AlertDialogFooter({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-dialog-footer"
      className={cn(
        "flex flex-col-reverse flex-wrap gap-2 sm:flex-row sm:justify-end",
        className
      )}
      {...props}
    />
  )
}

function AlertDialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Title>) {
  return (
    <AlertDialogPrimitive.Title
      data-slot="alert-dialog-title"
      className={cn("text-lg font-semibold", className)}
      {...props}
    />
  )
}

function AlertDialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Description>) {
  return (
    <AlertDialogPrimitive.Description
      data-slot="alert-dialog-description"
      className={cn("text-muted-foreground text-sm", className)}
      {...props}
    />
  )
}

function AlertDialogAction({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Action>) {
  return (
    <AlertDialogPrimitive.Action
      className={cn(buttonVariants(), className)}
      {...props}
    />
  )
}

function AlertDialogCancel({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Cancel>) {
  return (
    <AlertDialogPrimitive.Cancel
      className={cn(buttonVariants({ variant: "outline" }), className)}
      {...props}
    />
  )
}

export {
  AlertDialog,
  AlertDialogPortal,
  AlertDialogOverlay,
  AlertDialogTrigger,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogAction,
  AlertDialogCancel,
}
