"use client";

import * as React from "react";
import {
  Download,
  Info,
} from "lucide-react";
import type {
  ContentTreeNode,
} from "@/lib/osler/types";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useI18n } from "@/components/osler/i18n-provider";



/** Confirm-before-export dialog for Anki TSV. Exporting used to start the
 *  download immediately while a permanent info card below the buttons
 *  explained the text-only scope — the card ate vertical space on every
 *  folder page whether or not the user ever exports. The explanation now
 *  lives in this dialog, shown only when the Export button is tapped. */
export function AnkiExportDialog({
  node,
  exporting,
  onClose,
  onConfirm,
}: {
  node: ContentTreeNode | null;
  exporting: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog open={node !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("flash.anki.title")}</DialogTitle>
          {node && (
            <DialogDescription>
              {t("flash.anki.confirmFor", { title: node.title })}
            </DialogDescription>
          )}
        </DialogHeader>
        <div className="flex items-start gap-2.5 rounded-xl border border-border bg-card p-4">
          <Info className="size-4 shrink-0 mt-0.5 text-info" aria-hidden />
          <div className="min-w-0">
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t("flash.anki.textOnly")}
            </p>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {t("flash.anki.howTo")}
            </p>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={exporting}>
            {t("common.cancel")}
          </Button>
          <Button onClick={onConfirm} loading={exporting}>
            <Download className="size-4" />
            {t("flash.exportAnki")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

