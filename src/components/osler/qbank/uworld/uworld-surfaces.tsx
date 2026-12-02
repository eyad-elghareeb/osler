"use client";

/**
 * UWorld-style exhibit surfaces. The heavy Osler panels are loaded on first
 * open (never in the runner's first-load set) and rendered inside the same
 * UWorld modal shell, so a session feels like a real exam while keeping all
 * of Osler's notes, AI and image behaviour.
 */

import * as React from "react";
import { ZoomIn, ZoomOut } from "lucide-react";
import { UwModal } from "./uworld-ui";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";

const NotesPanel = React.lazy(() =>
  import("@/components/osler/notes-panel").then((m) => ({ default: m.NotesPanel })),
);
const AiAssistant = React.lazy(() =>
  import("@/components/osler/ai-assistant").then((m) => ({ default: m.AiAssistant })),
);

function Pending() {
  const { t } = useI18n();
  return <p className="p-4 text-sm text-muted-foreground">{t("common.loading")}</p>;
}

export function UwNotesSurface({
  open,
  onClose,
  packUid,
  packTitle,
  currentQuestionIdx,
}: {
  open: boolean;
  onClose: () => void;
  packUid?: string;
  packTitle?: string;
  currentQuestionIdx: number;
}) {
  const { t } = useI18n();
  if (!open) return null;
  return (
    <UwModal title={t("uworld.notes")} color="#3a50a4" wide dark actions={<button className="yes" onClick={onClose}>{t("uworld.close")}</button>}>
      <React.Suspense fallback={<Pending />}>
        <NotesPanel
          variant="embedded"
          open
          onClose={onClose}
          packUid={packUid}
          packTitle={packTitle}
          currentQuestionIdx={currentQuestionIdx}
        />
      </React.Suspense>
    </UwModal>
  );
}

export function UwAssistantSurface({
  open,
  onClose,
  questionContext,
}: {
  open: boolean;
  onClose: () => void;
  questionContext?: unknown;
}) {
  const { t } = useI18n();
  if (!open) return null;
  return (
    <UwModal title={t("uworld.assistant")} color="#3a50a4" wide dark actions={<button className="yes" onClick={onClose}>{t("uworld.close")}</button>}>
      <React.Suspense fallback={<Pending />}>
        <AiAssistant questionContext={questionContext as never} />
      </React.Suspense>
    </UwModal>
  );
}

export function UwExhibitSurface({
  src,
  alt,
  onClose,
}: {
  src: string | null;
  alt: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [zoom, setZoom] = React.useState(1);
  React.useEffect(() => setZoom(1), [src]);
  if (!src) return null;
  return (
    <UwModal title={alt || t("uworld.exhibit")} color="#3a50a4" wide dark actions={<button className="yes" onClick={onClose}>{t("uworld.close")}</button>}>
      <div className="uw-exhibit">
        <div className="uw-exhibit-tools">
          <button type="button" onClick={() => { haptic("light"); setZoom((z) => Math.max(1, z - 0.25)); }} aria-label={t("uworld.zoomOut")}>
            <ZoomOut className="size-4" />
          </button>
          <span>{Math.round(zoom * 100)}%</span>
          <button type="button" onClick={() => { haptic("light"); setZoom((z) => Math.min(4, z + 0.25)); }} aria-label={t("uworld.zoomIn")}>
            <ZoomIn className="size-4" />
          </button>
        </div>
        <img src={src} alt={alt} style={{ transform: `scale(${zoom})` }} />
      </div>
    </UwModal>
  );
}
