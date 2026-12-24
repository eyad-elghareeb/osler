"use client";

/**
 * Download-bundle dialog — the export half of the offline round-trip.
 *
 * Lists how many managed packs are selected and offers the images toggle:
 * plain JSON (bodies only) or a zip with bundle.json plus each pack's draft
 * images. The heavy lifting lives in actions.exportPacks; this dialog only
 * owns the option + the click.
 */

import * as React from "react";
import { Archive } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { ContentTreeNode } from "@/components/osler/admin/content-tree-pane";

export function ExportBundleDialog({
  open,
  nodes,
  onClose,
  onDownload,
}: {
  open: boolean;
  nodes: ContentTreeNode[];
  onClose: () => void;
  onDownload: (opts: { includeImages: boolean }) => Promise<void>;
}) {
  const { t } = useI18n();
  const [includeImages, setIncludeImages] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const managed = nodes.filter((n) => n.cloudObject?.id).length;

  React.useEffect(() => {
    if (open) {
      setIncludeImages(false);
      setBusy(false);
    }
  }, [open]);

  async function handleDownload() {
    if (busy) return;
    haptic("light");
    setBusy(true);
    try {
      await onDownload({ includeImages });
      onClose();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-sm p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>{t("admin.studio.exportBundle")}</DialogTitle>
          <DialogDescription>{t("admin.studio.exportHint", { count: String(managed) })}</DialogDescription>
        </DialogHeader>
        <label className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-border px-3 py-2.5">
          <Checkbox aria-label={t("admin.studio.exportIncludeImages")} checked={includeImages} onCheckedChange={(v) => setIncludeImages(v === true)} />
          <span className="text-sm">
            {t("admin.studio.exportIncludeImages")}
            <span className="block text-xs text-muted-foreground">{t("admin.studio.exportIncludeImagesHint")}</span>
          </span>
        </label>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button disabled={busy || managed === 0} loading={busy} onClick={() => void handleDownload()}>
            <Archive className="me-1.5 size-4" />
            {t("admin.studio.download")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
