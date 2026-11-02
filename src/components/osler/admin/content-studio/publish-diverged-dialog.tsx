"use client";

/**
 * Publish-diverged dialog — shown when a publish is refused because the live
 * student file changed since the last publish (direct hotfix or an upload
 * outside the draft flow).
 *
 * Blindly publishing would delete the live-only content (on one instance
 * this wiped 5 appended exam questions in a single click), so the admin
 * picks explicitly:
 *   - Load the student version into the draft (recovery; discards the
 *     stored draft edits, which the hint names).
 *   - Publish my version anyway (explicit force; deletes the outside change).
 *
 * Shared by the editor publish flow and the studio tree publish action.
 */

import * as React from "react";
import { AlertTriangle } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

/**
 * Matches the worker's live-divergence refusal
 * ("Refusing to publish: the live student file … changed since the last
 * publish …"). The silent-move refusal starts with "Refusing to move" and
 * draft-conflict errors say "changed since you opened it", so this marker
 * selects exactly the divergence case on both publish surfaces.
 */
export const LIVE_DIVERGED_MARKER = "changed since the last publish";

export interface PublishDivergedDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Pack title shown in the heading row. */
  packTitle: string;
  /** The worker refusal message (counts of live vs draft items). */
  detail: string;
  /** Which action is in flight, if any. */
  busy: null | "live" | "force";
  onUseLive: () => void;
  onForcePublish: () => void;
}

export function PublishDivergedDialog({
  open,
  onOpenChange,
  packTitle,
  detail,
  busy,
  onUseLive,
  onForcePublish,
}: PublishDivergedDialogProps) {
  const { t } = useI18n();
  const working = busy !== null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <AlertTriangle className="size-4 shrink-0 text-warning" />
            {t("admin.studio.publishDivergedTitle")}
          </DialogTitle>
          <DialogDescription>{t("admin.studio.publishDivergedDesc")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3 py-2">
          <p className="truncate text-xs font-semibold text-muted-foreground" title={packTitle}>{packTitle}</p>
          <p className="break-words rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
            {detail}
          </p>
          <div className="space-y-1.5 text-xs">
            <p>
              <span className="font-semibold">{t("admin.studio.useLiveVersion")}</span>
              <span className="text-muted-foreground"> — {t("admin.studio.useLiveVersionHint")}</span>
            </p>
            <p>
              <span className="font-semibold">{t("admin.studio.publishAnyway")}</span>
              <span className="text-muted-foreground"> — {t("admin.studio.publishAnywayHint")}</span>
            </p>
          </div>
        </div>

        <DialogFooter className="flex-col gap-2 sm:flex-row sm:justify-end">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={working}>
            {t("common.cancel")}
          </Button>
          <Button
            onClick={() => { haptic("light"); onUseLive(); }}
            disabled={working}
            loading={busy === "live"}
          >
            {t("admin.studio.useLiveVersion")}
          </Button>
          <Button
            variant="destructive"
            onClick={() => { haptic("warning"); onForcePublish(); }}
            disabled={working}
            loading={busy === "force"}
          >
            {t("admin.studio.publishAnyway")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
