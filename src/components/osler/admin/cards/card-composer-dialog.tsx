"use client";

/** Reusable "make a card" surface for admin data views. The full CardStudio
 *  is embedded with a pre-filled spec, so the admin can fine-tune copy/style
 *  and export in place instead of retyping data into a separate page. */

import * as React from "react";
import { Share2 } from "lucide-react";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription,
} from "@/components/ui/dialog";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import type { CardSpec } from "@/lib/osler/cards";
import { CardStudio } from "./card-studio";

export interface CardComposerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spec: CardSpec | null;
  title?: string;
}

export function CardComposerDialog({ open, onOpenChange, spec, title }: CardComposerDialogProps) {
  const { t } = useI18n();
  React.useEffect(() => {
    if (open) haptic("selection");
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined} className="max-h-[92dvh] max-w-6xl overflow-y-auto osler-scroll safe-screen">
        <DialogHeader className="safe-pt">
          <DialogTitle className="flex items-center gap-2">
            <Share2 className="size-4 text-primary" />
            {title ?? t("admin.cards.composer.title")}
          </DialogTitle>
          <DialogDescription>{t("admin.cards.composer.hint")}</DialogDescription>
        </DialogHeader>
        {spec && <CardStudio initialSpec={spec} compact />}
      </DialogContent>
    </Dialog>
  );
}
