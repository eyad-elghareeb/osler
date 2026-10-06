"use client";

/**
 * Confirmation for irreversible bulk studio operations.
 *
 * `publish-staged`, `discard-staged`, `gc-orphans` and `backfill` all take a
 * whole subtree and have no undo. They previously fired straight from a
 * context menu or a detail-panel button with no confirmation and no progress
 * state, so one mis-click on a folder could permanently delete every R2
 * object under it. Per Apple §16.2, a confirmation is for genuinely
 * irreversible actions — these qualify; copying a path does not.
 */

import * as React from "react";
import { AlertTriangle, Download } from "lucide-react";
import { cn } from "@/lib/utils";
import { useI18n } from "@/components/osler/i18n-provider";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

export type BulkDanger = "discardStaged" | "gcOrphans" | "backfill" | "unpublish";

/** Actions that destroy something. Everything else is additive and reversible —
 *  importing creates records that can be deleted again, so it must NOT be
 *  dressed in the same red "cannot be undone" as a delete. Over-warning a
 *  reversible action is how an operator learns to click straight through the
 *  one dialog that actually matters. */
const DESTRUCTIVE: ReadonlySet<BulkDanger> = new Set<BulkDanger>(["discardStaged", "gcOrphans", "unpublish"]);

export function BulkConfirmDialog({
  danger,
  count,
  targetName,
  busy,
  onCancel,
  onConfirm,
}: {
  danger: BulkDanger | null;
  /** How many objects the operation will touch, when known. */
  count?: number;
  /** Single-node target name (unpublish), so the dialog states what leaves. */
  targetName?: string;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  if (!danger) return null;
  const destructive = DESTRUCTIVE.has(danger);

  return (
    <AlertDialog open onOpenChange={(open) => { if (!open) onCancel(); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2">
            <span className={cn(
              "flex size-7 shrink-0 items-center justify-center rounded-lg",
              destructive ? "bg-destructive-soft text-destructive" : "bg-primary-soft text-primary",
            )}>
              {destructive ? <AlertTriangle className="size-4" /> : <Download className="size-4" />}
            </span>
            {t(`admin.studio.confirm.${danger}.title` as never)}
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="min-w-0 space-y-2 text-start">
              <p>{t(`admin.studio.confirm.${danger}.body` as never)}</p>
              {targetName && (
                <p className="max-w-full truncate font-mono text-xs text-foreground" title={targetName}>
                  {targetName}
                </p>
              )}
              {count != null && count > 1 && (
                <p className={cn("text-xs font-medium tabular-nums", destructive ? "text-destructive" : "text-primary")}>
                  {t("admin.studio.confirm.affects", { n: String(count) })}
                </p>
              )}
              <p className="text-xs text-muted-foreground">
                {destructive ? t("admin.studio.confirm.noUndo") : t("admin.studio.confirm.reversible")}
              </p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{t("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            onClick={(e) => {
              // Keep the dialog mounted while the request is in flight so the
              // busy state is visible instead of the dialog vanishing and the
              // operation silently running.
              e.preventDefault();
              onConfirm();
            }}
            disabled={busy}
            className={buttonVariants({ variant: "destructive" })}
          >
            {t(`admin.studio.confirm.proceed.${danger}` as never)}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
