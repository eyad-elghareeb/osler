"use client";

/**
 * /pdf-spike — the EmbedPDF evaluation route, behind the `embedpdf`
 * experiment flag (`?exp=embedpdf` turns it on for this device).
 *
 * The page is deliberately ordinary Osler: the app shell, a PageHeader,
 * an EmptyState when no document is chosen, and the viewer in a card.
 * If the candidate cannot sit in that frame without looking foreign,
 * that is a finding of the spike, not something to hide by giving it a
 * bare full-screen page of its own.
 *
 * `?src=` opens a document by address; otherwise a file picker reads a
 * local PDF. The viewer itself is a dynamic import, so its engine is
 * fetched only when this route is opened with the flag on.
 */

import * as React from "react";
import dynamic from "next/dynamic";
import { FileSearch, FlaskConical } from "lucide-react";
import { PageHeader, EmptyState } from "@/components/osler/ui-primitives";
import { Button } from "@/components/ui/button";
import { RouteReady } from "@/components/osler/route-ready";
import { useI18n } from "@/components/osler/i18n-provider";
import { isExperimentalOn } from "@/lib/osler/experimental";
import { haptic } from "@/lib/osler/native";

const EmbedPdfSpike = dynamic(
  () =>
    import("@/components/osler/pdf-reader/embedpdf-spike").then(
      (mod) => mod.EmbedPdfSpike,
    ),
  { ssr: false },
);

export default function PdfSpikePage() {
  const { t } = useI18n();
  const [on, setOn] = React.useState<boolean | null>(null);
  const [src, setSrc] = React.useState<string | null>(null);
  const fileRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    setOn(isExperimentalOn("embedpdf"));
    const fromQuery = new URLSearchParams(window.location.search).get("src");
    if (fromQuery) setSrc(fromQuery);
  }, []);

  const pick = (file: File | undefined) => {
    if (!file) return;
    haptic("selection");
    setSrc((previous) => {
      if (previous?.startsWith("blob:")) URL.revokeObjectURL(previous);
      return URL.createObjectURL(file);
    });
  };

  return (
    <div className="osler-page flex-1 min-h-0 w-full">
      <RouteReady />
      <div className="osler-page__inner osler-page__inner--wide flex h-full min-h-0 flex-col pb-24 md:pb-8">
        <PageHeader
          inline
          inlineIcon={FlaskConical}
          title={t("pdf.spike.title")}
          subtitle={t("pdf.spike.subtitle")}
          className="mb-4 shrink-0"
        />
        {on === false ? (
          <EmptyState
            icon={FlaskConical}
            title={t("pdf.spike.off")}
            description={t("pdf.spike.offDesc")}
          />
        ) : src ? (
          <div className="min-h-0 flex-1 pb-2">
            <EmbedPdfSpike src={src} />
          </div>
        ) : (
          <EmptyState
            icon={FileSearch}
            title={t("pdf.spike.pick")}
            description={t("pdf.spike.pickDesc")}
            actions={
              <>
                <input
                  ref={fileRef}
                  type="file"
                  accept="application/pdf"
                  className="hidden"
                  aria-label={t("pdf.spike.pick")}
                  onChange={(event) => pick(event.target.files?.[0])}
                />
                <Button onClick={() => fileRef.current?.click()}>
                  {t("pdf.spike.pick")}
                </Button>
              </>
            }
          />
        )}
      </div>
    </div>
  );
}
