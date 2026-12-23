"use client";

import * as React from "react";
import { Download, Check, Loader2, CloudOff, AlertCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { useContentCache } from "@/hooks/use-content-cache";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { ToastAction } from "@/components/ui/toast";
import { haptic } from "@/lib/osler/native";

/**
 * ContentCacheButton — small per-pack download/remove button.
 *
 * Shows one of:
 *   • Download icon (not cached / unknown) — click to precache
 *   • Spinner (downloading) — shows progress count
 *   • Check icon (cached) — click to remove from cache
 *   • Alert icon (error) — click to retry
 *
 * The button is a "small download button" as requested: it's a single
 * icon-only control that fits inside a pack card without disrupting the
 * layout. Calls `e.stopPropagation()` so it works inside a clickable card.
 */
interface ContentCacheButtonProps {
  packId: string;
  /** URLs to cache for this pack (manifest + data files). */
  urls: string[];
  className?: string;
  /** Visual size — matches the surrounding card icon size. */
  size?: "sm" | "md";
  /** Tone — "default" for light backgrounds, "muted" for subtle card chrome. */
  tone?: "default" | "muted";
}

export function ContentCacheButton({
  packId,
  urls,
  className,
  size = "sm",
  tone = "muted",
}: ContentCacheButtonProps) {
  const { getState, getProgress, checkStatus, precache, remove, swReady } = useContentCache();
  const state = getState(packId);
  const progress = getProgress(packId);

  // Check cache status once on mount (and when SW becomes ready)
  React.useEffect(() => {
    if (swReady && state === "unknown") {
      checkStatus(packId, urls);
    }
  }, [packId, urls, state, checkStatus, swReady]);

  const { toast } = useToast();
  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    if (!swReady) return;
    if (state === "cached") {
      // Removing the offline copy is destructive but reversible: undo
      // re-downloads instead of a confirm dialog training click-through.
      haptic("warning");
      remove(packId, urls);
      toast({
        title: t("cache.removed"),
        action: (
          <ToastAction altText={t("cache.undo")} onClick={() => { haptic("light"); precache(packId, urls); }}>
            {t("cache.undo")}
          </ToastAction>
        ),
      });
    } else if (state !== "downloading") {
      // "partial" lands here too: its label promises re-download, so the
      // tap completes the download instead of removing what arrived.
      haptic("light");
      precache(packId, urls);
    }
  };

  const sizeClass = size === "sm" ? "size-8" : "size-9";
  const iconSize = size === "sm" ? "size-4" : "size-[1.125rem]";

  const { t } = useI18n();
  // Choose icon + color based on state
  let icon: React.ReactNode;
  let label = t("cache.download");
  let colorClass: string;

  if (!swReady) {
    // SW not available (dev mode or unsupported) — don't render the button
    return null;
  }

  switch (state) {
    case "downloading":
      icon = <Loader2 className={cn(iconSize, "animate-spin")} />;
      label = progress
        ? t("cache.downloading", { done: progress.done, total: progress.total })
        : t("cache.downloadingSimple");
      colorClass = "text-primary";
      break;
    case "cached":
      icon = <Check className={iconSize} />;
      label = t("cache.cached");
      colorClass = "text-success";
      break;
    case "partial":
      icon = <Check className={iconSize} />;
      label = t("cache.partial");
      colorClass = "text-warning";
      break;
    case "error":
      icon = <AlertCircle className={iconSize} />;
      label = t("cache.error");
      colorClass = "text-destructive";
      break;
    case "not-cached":
    case "unknown":
    default:
      icon = <Download className={iconSize} />;
      label = t("cache.download");
      colorClass =
        tone === "muted"
          ? "text-muted-foreground/60 hover:text-foreground hover:bg-muted/60"
          : "text-muted-foreground hover:text-foreground hover:bg-muted/60";
      break;
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      title={label}
      aria-label={label}
      aria-pressed={state === "cached" || state === "partial"}
      disabled={state === "downloading"}
      className={cn(
        "rounded-lg flex items-center justify-center transition-colors shrink-0 osler-touch-target",
        sizeClass,
        colorClass,
        state === "downloading" && "cursor-wait",
        className
      )}
    >
      {icon}
    </button>
  );
}

/**
 * Helper — build the list of URLs for a content pack given its node.
 * Used by all studios (qbank, flashcard, osce) to feed ContentCacheButton.
 * Includes the pack's data files plus any images in its `images/` subfolder
 * so offline mode has full visual assets.
 */
export function buildPackUrls(
  basePath: string,
  files: string[] | undefined,
  images?: string[]
): string[] {
  const urls: string[] = [];
  if (files && files.length > 0) {
    for (const file of files) {
      urls.push(`${basePath}${file}`);
    }
  }
  if (images && images.length > 0) {
    for (const img of images) {
      urls.push(`${basePath}images/${img}`);
    }
  }
  return urls;
}

// Re-export for convenience
export { CloudOff };
