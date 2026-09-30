"use client";

/**
 * Settings → Flashcards. Reuses the same panel the study surface docks, so a
 * reader can change card typography or the repeat algorithm without having to
 * start a session first. Rendered inline rather than as a sheet: this is a
 * full settings page, and the panel's own phone/desktop docking is meaningless
 * when it is not an overlay.
 */

import * as React from "react";
import { Layers } from "lucide-react";
import { Card } from "@/components/ui/card";
import { useI18n } from "@/components/osler/i18n-provider";
import { FlashcardSettingsPanel } from "@/components/osler/flashcard-settings-panel";

export function FlashcardsSettingsSection() {
  const { t } = useI18n();

  return (
    <div className="space-y-4">
      <Card className="p-5">
        <h2 className="text-base font-semibold flex items-center gap-2 mb-1">
          <Layers className="size-4 text-primary" />
          {t("flash.settings.title")}
        </h2>
        <p className="text-xs text-muted-foreground">{t("flash.settings.subtitle")}</p>
      </Card>

      <FlashcardSettingsPanel open onClose={() => {}} variant="inline" />
    </div>
  );
}