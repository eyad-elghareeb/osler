"use client";

/**
 * The one host menu for contextual plugin actions (question, flashcard,
 * article and notes-editor toolbars). It renders only declarative actions the
 * student consented to for that surface — plugin name beside every
 * label, an explicit confirm naming the destination before anything
 * leaves Osler or writes progress, and nothing at all while a
 * restricted (timed/official exam) session is running. The server
 * re-checks permission, toggle, slot and kind on dispatch; this menu
 * is presentation, never the authorization.
 */

import * as React from "react";
import { Blocks } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { useOslerRouter } from "@/lib/osler/navigation";
import { isRestrictedSession, useRestrictedSession } from "@/lib/osler/restricted-session";
import { cn } from "@/lib/utils";
import { ACCOUNT_SCOPE_EVENT } from "./api";
import {
  eligibleSurfaceActions, localizedText, runSurfaceAction, surfaceActionHost,
  usePluginSurfaces, type ActionSurface,
} from "./surfaces";
import type { PluginAction } from "./types";

export function PluginActionMenu({
  surface,
  context,
  disabled = false,
  disabledTitle,
  placement = "bottom",
  buttonClassName,
  onOpenChange,
}: {
  surface: ActionSurface;
  /** Identifiers only — the server keeps just the keys this surface owns. */
  context: { packUid?: string; questionRef?: string; cardId?: string; articleRef?: string; noteId?: string; videoRef?: string };
  disabled?: boolean;
  disabledTitle?: string;
  placement?: "bottom" | "top";
  buttonClassName?: string;
  /** Hosts with session keyboard shortcuts gate them on this: an open menu
   *  owns the keyboard, so digits/arrows must not act on the card or
   *  question behind it. */
  onOpenChange?: (open: boolean) => void;
}) {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const { navigate } = useOslerRouter();
  const restricted = useRestrictedSession();
  const surfaces = usePluginSurfaces();
  const [open, setOpen] = React.useState(false);
  const [confirmKey, setConfirmKey] = React.useState<string | null>(null);
  const [busyKey, setBusyKey] = React.useState<string | null>(null);
  const rootRef = React.useRef<HTMLDivElement>(null);
  const menuId = `plugin-action-menu-${React.useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const onOpenChangeRef = React.useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  React.useEffect(() => {
    onOpenChangeRef.current?.(open);
  }, [open]);
  // Unmounting while open must not leave the host gating its keyboard on a
  // menu that no longer exists.
  React.useEffect(() => () => onOpenChangeRef.current?.(false), []);

  const items = React.useMemo(
    () => (restricted ? [] : eligibleSurfaceActions(surfaces.actions, surface)),
    [restricted, surfaces.actions, surface],
  );

  React.useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
        setConfirmKey(null);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        setConfirmKey(null);
      }
    };
    const onAccountScope = () => {
      setOpen(false);
      setConfirmKey(null);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    window.addEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
    };
  }, [open]);

  if (!items.length) return null;

  const run = (action: PluginAction, confirmed = false) => {
    const key = `${action.pluginId}:${action.id}`;
    // Re-check at action time: an attempt starting while the menu is
    // open must not let a banned tool through.
    if (isRestrictedSession() || disabled) {
      setOpen(false);
      setConfirmKey(null);
      return;
    }
    // Anything that leaves Osler or writes progress confirms first,
    // naming the plugin and destination — confirm is never derived
    // from the action's own flags.
    const needsConfirm = action.kind !== "page" && action.kind !== "widget";
    if (needsConfirm && !confirmed) {
      setConfirmKey(key);
      return;
    }
    setBusyKey(key);
    void (async () => {
      try {
        const result = await runSurfaceAction(action.pluginId!, action.id, {
          surface,
          ...context,
          confirm: confirmed,
        });
        setOpen(false);
        setConfirmKey(null);
        if (result.kind === "page") navigate("plugin-page", { plugin: result.pluginId, pluginPage: result.pageId });
        else if (result.kind === "link") window.open(result.href, "_blank", "noopener,noreferrer");
        else if (result.kind === "widget") { /* opened by runSurfaceAction */ }
        else if (result.kind === "progress") {
          toast({ title: t(result.written > 0 ? "plugins.progressDone" : "plugins.nothingQueued") });
        } else {
          toast({ title: t(result.queued > 0 ? "plugins.actionQueued" : "plugins.nothingQueued") });
        }
      } catch {
        toast({ title: t("plugins.failed"), variant: "destructive" });
      } finally {
        setBusyKey(null);
      }
    })();
  };

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={t("plugins.pluginActions")}
        title={disabled && disabledTitle ? disabledTitle : t("plugins.pluginActions")}
        onClick={() => {
          haptic("selection");
          setOpen((value) => !value);
          setConfirmKey(null);
        }}
        className={cn(
          "osler-icon-btn size-9 disabled:cursor-not-allowed disabled:opacity-40",
          buttonClassName,
        )}
      >
        <Blocks className="size-4" />
      </button>
      {open ? (
        <div
          id={menuId}
          role="menu"
          aria-label={t("plugins.pluginActions")}
          className={cn(
            "absolute end-0 z-[110] min-w-[220px] max-w-[calc(100vw-1rem)] rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-e4",
            placement === "top" ? "bottom-full mb-2" : "top-full mt-2",
          )}
        >
          {items.map((action) => {
            const key = `${action.pluginId}:${action.id}`;
            const pluginName = localizedText(action.pluginName, lang) || action.pluginId!;
            const host = surfaceActionHost(action);
            if (confirmKey === key) {
              return (
                <div key={key} role="menuitem" className="max-w-[320px] space-y-2 rounded-lg px-3 py-2 text-sm">
                  <p dir="auto" className="break-words font-medium">
                    {t("plugins.actionConfirm", {
                      action: localizedText(action.label, lang),
                      name: pluginName,
                    })}
                  </p>
                  {host ? (
                    <p dir="ltr" className="break-all text-xs text-muted-foreground">
                      {t("plugins.actionDestination", { host })}
                    </p>
                  ) : null}
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={busyKey === key}
                      onClick={() => { haptic("light"); run(action, true); }}
                      className="osler-touch-target min-h-9 flex-1 rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground disabled:opacity-50"
                    >
                      {t("plugins.confirmAction")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmKey(null)}
                      className="osler-touch-target min-h-9 rounded-lg border border-border px-3 text-sm"
                    >
                      {t("plugins.cancel")}
                    </button>
                  </div>
                </div>
              );
            }
            return (
              <button
                key={key}
                type="button"
                role="menuitem"
                disabled={busyKey === key}
                onClick={() => { haptic("light"); run(action); }}
                className="osler-touch-target flex min-h-9 w-full items-center gap-2.5 rounded-lg px-3 py-1 text-start text-sm text-foreground transition-colors hover:bg-primary/10 hover:text-primary-bright focus-visible:bg-primary/10 focus-visible:text-primary-bright focus-visible:outline-none disabled:opacity-50"
              >
                <Blocks className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span dir="auto" className="block truncate">{localizedText(action.label, lang)}</span>
                  <span dir="auto" className="block truncate text-xs text-muted-foreground">{pluginName}</span>
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
