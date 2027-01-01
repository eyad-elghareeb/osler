"use client"

import * as React from "react"
import * as SheetPrimitive from "@radix-ui/react-dialog"
import { XIcon } from "lucide-react"

import { cn } from "@/lib/utils"
import { useI18n } from "@/components/osler/i18n-provider"
import {
  ReturnFocusProvider,
  useReturnFocusHandler,
} from "@/components/ui/return-focus"

function Sheet({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Root>) {
  // Mirror the open state (controlled or not) so the return-focus capture
  // sees the same closed→open flip the dialog primitive does.
  const [uncontrolled, setUncontrolled] = React.useState<boolean>(
    defaultOpen ?? false,
  )
  const shown = open ?? uncontrolled
  return (
    <ReturnFocusProvider open={shown}>
      <SheetPrimitive.Root
        data-slot="sheet"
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

function SheetTrigger({
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Trigger>) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />
}

function SheetClose({
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Close>) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />
}

function SheetPortal({
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Portal>) {
  return <SheetPrimitive.Portal data-slot="sheet-portal" {...props} />
}

function SheetOverlay({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Overlay>) {
  return (
    <SheetPrimitive.Overlay
      data-slot="sheet-overlay"
      className={cn(
        // pointer-events-none while closed: the scrim is visually gone the
        // moment it starts leaving, and a scrim that still catches clicks is a
        // wall the user cannot see. Without this, a real click cannot reach the
        // row behind an exiting sheet, so the surface cannot be re-opened
        // during its own exit — only a scripted click can.
        "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fill-mode-both data-[state=closed]:duration-200 data-[state=closed]:pointer-events-none fixed inset-0 z-50 bg-black/50",
        className
      )}
      {...props}
    />
  )
}

function SheetContent({
  className,
  overlayClassName,
  children,
  side = "right",
  onCloseAutoFocus,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Content> & {
  side?: "top" | "right" | "bottom" | "left"
  /** Extra classes for the scrim — e.g. a z-index above a host modal. */
  overlayClassName?: string
}) {
  const { t } = useI18n()
  const handleCloseAutoFocus = useReturnFocusHandler(onCloseAutoFocus)
  return (
    <SheetPortal>
      <SheetOverlay className={overlayClassName} />
      <SheetPrimitive.Content
        data-slot="sheet-content"
        onCloseAutoFocus={handleCloseAutoFocus}
        aria-modal="true"
        data-side={side}
        className={cn(
          // Enter at the slow motion token (280ms), exit faster — surfaces
          // should leave quicker than they arrive. Previously the enter ran
          // 500ms, well past the app's ≤0.3s motion budget.
          "bg-card data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=open]:[animation-fill-mode:backwards] data-[state=closed]:[animation-fill-mode:both] fixed z-50 flex flex-col gap-4 shadow-e3 transition ease-out data-[state=closed]:duration-200 data-[state=open]:duration-[280ms]",
          side === "right" &&
            "data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right inset-y-0 right-0 h-full w-3/4 border-l sm:max-w-sm",
          side === "left" &&
            "data-[state=closed]:slide-out-to-left data-[state=open]:slide-in-from-left inset-y-0 left-0 h-full w-3/4 border-r sm:max-w-sm",
          side === "top" &&
            "data-[state=closed]:slide-out-to-top data-[state=open]:slide-in-from-top inset-x-0 top-0 h-auto border-b safe-pt",
          side === "bottom" &&
            // iOS-style bottom sheet: generous top radius so the sheet reads
            // as a card floating over the dimmed page; overflow-hidden keeps
            // children inside the curve.
            "data-[state=closed]:slide-out-to-bottom data-[state=open]:slide-in-from-bottom inset-x-0 bottom-0 h-auto overflow-hidden rounded-t-2xl border-t safe-pb",
          className
        )}
        {...props}
      >
        {children}
        <SheetPrimitive.Close className="osler-sheet-close ring-offset-background focus-visible:ring-ring data-[state=open]:bg-secondary absolute top-1.5 end-1.5 flex size-9 items-center justify-center rounded-xs opacity-70 transition-opacity hover:opacity-100 focus-visible:ring-2 focus-visible:ring-offset-2 focus:outline-hidden disabled:pointer-events-none">
          <XIcon className="size-4" />
          <span className="sr-only">{t("common.close")}</span>
        </SheetPrimitive.Close>
      </SheetPrimitive.Content>
    </SheetPortal>
  )
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-header"
      className={cn("flex flex-col gap-1.5 p-4", className)}
      {...props}
    />
  )
}

function SheetFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn("mt-auto flex flex-col gap-2 p-4", className)}
      {...props}
    />
  )
}

function SheetTitle({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Title>) {
  return (
    <SheetPrimitive.Title
      data-slot="sheet-title"
      className={cn("text-foreground font-semibold", className)}
      {...props}
    />
  )
}

function SheetDescription({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Description>) {
  return (
    <SheetPrimitive.Description
      data-slot="sheet-description"
      className={cn("text-muted-foreground text-sm", className)}
      {...props}
    />
  )
}

export {
  Sheet,
  SheetTrigger,
  SheetClose,
  SheetPortal,
  SheetOverlay,
  SheetContent,
  SheetHeader,
  SheetFooter,
  SheetTitle,
  SheetDescription,
}
