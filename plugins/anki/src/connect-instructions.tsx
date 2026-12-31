"use client";

import { ExternalLink } from "lucide-react";

import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";

/** Official AnkiWeb add-on page for AnkiConnect (add-on code 2055492159). */
export const ANKI_CONNECT_URL = "https://ankiweb.net/shared/info/2055492159";
export const ANKI_CONNECT_CODE = "2055492159";

/**
 * Step-by-step setup for the optional AnkiConnect desktop path.
 * Shown in Settings and in the export dialog so a student whose
 * connection test fails can install it without leaving Osler to guess.
 */
export function AnkiConnectInstructions() {
  const { t } = useI18n();
  return (
    <div className="space-y-2">
      <div className="text-sm font-semibold">{t("anki.connectSetupTitle")}</div>
      <ol className="list-decimal space-y-1 ps-5 text-sm text-muted-foreground">
        <li>
          {t("anki.connectStep1")}{" "}
          <a
            href={ANKI_CONNECT_URL}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => haptic("light")}
            className="inline-flex items-center gap-1 font-medium text-primary-bright underline underline-offset-2"
          >
            {t("anki.connectDownload")}
            <ExternalLink className="size-3.5" aria-hidden />
          </a>
        </li>
        <li>
          {t("anki.connectStep2")}{" "}
          <code dir="ltr" className="rounded-md border border-border px-1.5 py-0.5 font-[var(--font-code)] text-xs text-foreground">
            {ANKI_CONNECT_CODE}
          </code>
        </li>
        <li>{t("anki.connectStep3")}</li>
        <li>{t("anki.connectStep4")}</li>
      </ol>
    </div>
  );
}
