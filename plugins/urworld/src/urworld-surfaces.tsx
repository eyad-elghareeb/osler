"use client";

/**
 * UrWorld floating tool windows. The heavy Osler panels stay lazy so
 * the runner's first-load set is unchanged, but notes, AI and exhibits now
 * live in draggable/resizable/focusable windows like the real exam client.
 */

import * as React from "react";
import { RotateCcw, User, BookOpen, Zap } from "lucide-react";
import { UrwWindow, type UrwWindowState } from "./urworld-window";
import { useI18n } from "@/components/osler/i18n-provider";
import type { ExhibitType } from "@/lib/osler/types";
import { resolveContentAsset } from "@/lib/osler/richtext";
import { MarkdownContent } from "@/components/osler/qbank/markdown-content";
import { haptic } from "@/lib/osler/native";
import { AUTHORED_FRAME_SANDBOX } from "@/lib/osler/frame-sandbox";
import { safeAuthoredUrl } from "@/lib/osler/safe-url";

const NotesPanel = React.lazy(() =>
  import("@/components/osler/notes-panel").then((m) => ({ default: m.NotesPanel })),
);
const AiAssistant = React.lazy(() =>
  import("@/components/osler/ai-assistant").then((m) => ({ default: m.AiAssistant })),
);

function Pending() {
  const { t } = useI18n();
  return <p className="urw-world-window-body p-4 text-sm text-muted-foreground">{t("common.loading")}</p>;
}

export function UrwNotesSurface({
  open,
  onClose,
  win,
  packUid,
  packTitle,
  currentQuestionIdx,
}: {
  open: boolean;
  onClose: () => void;
  win: UrwWindowState;
  packUid?: string;
  packTitle?: string;
  currentQuestionIdx: number;
}) {
  const { t } = useI18n();
  if (!open) return null;
  return (
    <UrwWindow
      win={win}
      title={t("urworld.notes")}
      onClose={onClose}
      footer={<button type="button" onClick={onClose}>{t("urworld.close")}</button>}
    >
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
    </UrwWindow>
  );
}

export function UrwAssistantSurface({
  open,
  onClose,
  win,
  questionContext,
}: {
  open: boolean;
  onClose: () => void;
  win: UrwWindowState;
  questionContext?: unknown;
}) {
  const { t } = useI18n();
  if (!open) return null;
  return (
    /* The window header is the one title and the one close control; no
       footer Close link under the composer duplicating it. */
    <UrwWindow win={win} title={t("urworld.assistant")} onClose={onClose}>
      <React.Suspense fallback={<Pending />}>
        <AiAssistant chrome="window" questionContext={questionContext as never} />
      </React.Suspense>
    </UrwWindow>
  );
}

export interface UrwExhibitItem {
  id: string | number;
  title: string;
  type: ExhibitType;
  src?: string;
  content?: string;
  images?: unknown;
  mime?: string;
  category?: string;
  path?: string;
}

type ImageView = { scale: number; x: number; y: number };

function UrwImageViewer({
  src,
  alt,
  view,
  setView,
}: {
  src: string;
  alt: string;
  view: ImageView;
  setView: React.Dispatch<React.SetStateAction<ImageView>>;
}) {
  const drag = React.useRef<{ id: number; x: number; y: number; ox: number; oy: number } | null>(null);
  const holderRef = React.useRef<HTMLDivElement>(null);

  const zoomAt = React.useCallback((factor: number, cx: number, cy: number) =>
    setView((v) => {
      const scale = Math.min(8, Math.max(1, v.scale * factor));
      const ratio = scale / v.scale;
      return { scale, x: cx - (cx - v.x) * ratio, y: cy - (cy - v.y) * ratio };
    }), [setView]);

  // React's onWheel is passive in modern versions, so preventDefault there
  // would be ignored and the page behind the window would scroll. Bind a
  // non-passive native listener instead.
  React.useEffect(() => {
    const el = holderRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const box = el.getBoundingClientRect();
      zoomAt(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX - box.left, e.clientY - box.top);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  return (
    <div
      ref={holderRef}
      className="urw-img-holder"
      onDoubleClick={(e) => {
        const box = e.currentTarget.getBoundingClientRect();
        haptic("light");
        zoomAt(2, e.clientX - box.left, e.clientY - box.top);
      }}
      onPointerDown={(e) => {
        drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, ox: view.x, oy: view.y };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d || d.id !== e.pointerId) return;
        setView((v) => ({ ...v, x: d.ox + e.clientX - d.x, y: d.oy + e.clientY - d.y }));
      }}
      onPointerUp={() => { drag.current = null; }}
      onPointerCancel={() => { drag.current = null; }}
    >
      {/* img-eager-ok: paints with the first frame, so it cannot wait for a scroll */}
      <img
        src={src}
        alt={alt}
        draggable={false}
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`, transformOrigin: "0 0" }}
        decoding="async"
      />
    </div>
  );
}

export function UrwExhibitSurface({
  open,
  win,
  items,
  currentId,
  onSelect,
  onClose,
  onAddToFlashcard,
  onNotebook,
}: {
  open: boolean;
  win: UrwWindowState;
  items: UrwExhibitItem[];
  currentId: string | number | null;
  onSelect: (id: string | number) => void;
  onClose: () => void;
  onAddToFlashcard?: () => void;
  onNotebook?: () => void;
}) {
  const { t } = useI18n();
  const found = items.find((item) => item.id === currentId) ?? items[0];
  // Authored data, navigable sink: a stored javascript:/data:text/html
  // src (written before the validator's rule) renders as nothing here.
  const current = found ? { ...found, src: safeAuthoredUrl(found.src) ?? undefined } : found;
  const [view, setView] = React.useState<ImageView>({ scale: 1, x: 0, y: 0 });
  React.useEffect(() => setView({ scale: 1, x: 0, y: 0 }), [current?.id, open]);
  // Closing clears the current id; without this guard the component falls
  // back to items[0] and the window reappears on the next render.
  if (!open || !current) return null;
  const zoomAt = (factor: number, cx: number, cy: number) =>
    setView((v) => {
      const scale = Math.min(8, Math.max(1, v.scale * factor));
      const ratio = scale / v.scale;
      return { scale, x: cx - (cx - v.x) * ratio, y: cy - (cy - v.y) * ratio };
    });

  return (
    <UrwWindow
      win={win}
      title={t("urworld.exhibitDisplay")}
      onClose={onClose}
      footer={
        <>
          <button type="button" onClick={() => { haptic("light"); zoomAt(1 / 1.25, 200, 150); }} aria-label={t("urworld.zoomOut")}>
            {t("urworld.zoomOut")}
          </button>
          <button type="button" onClick={() => { haptic("light"); zoomAt(1.25, 200, 150); }} aria-label={t("urworld.zoomIn")}>
            {t("urworld.zoomIn")}
          </button>
          <button type="button" onClick={() => { haptic("light"); setView({ scale: 1, x: 0, y: 0 }); }} aria-label={t("urworld.reset")}>
            <RotateCcw className="size-4" /> {t("urworld.reset")}
          </button>
          {onAddToFlashcard && <button type="button" onClick={onAddToFlashcard}><Zap className="size-4" /> {t("urworld.addToFlashcard")}</button>}
          {onNotebook && <button type="button" onClick={onNotebook}><BookOpen className="size-4" /> {t("urworld.myNotebook")}</button>}
        </>
      }
    >
      {items.length > 1 && (
        <div className="urw-win__tabs">
          {items.map((item, i) => (
            <button
              key={item.id}
              type="button"
              className={`urw-win__tab ${item.id === current.id ? "is-active" : ""}`}
              onClick={() => { haptic("selection"); onSelect(item.id); }}
            >
              {item.title || t("urworld.exhibitTab", { n: i + 1 })}
            </button>
          ))}
        </div>
      )}
      <div className="urw-world-window-body urw-exhibit">
        {current.type === "iframe" && current.src ? (
          <iframe
            src={current.src}
            title={current.title}
            sandbox={AUTHORED_FRAME_SANDBOX}
            referrerPolicy="no-referrer"
            style={{ border: 0, width: "100%", height: "100%" }}
          />
        ) : current.type === "audio" && current.src ? (
          <audio controls src={current.src} />
        ) : current.type === "video" && current.src ? (
          <video controls src={current.src} />
        ) : current.type === "image" && current.src ? (
          <UrwImageViewer src={current.src} alt={current.title} view={view} setView={setView} />
        ) : current.type === "document" && current.src ? (
          <a href={current.src} target="_blank" rel="noreferrer" className="urw-doc-link">
            {t("qbank.exhibit.openDocument")}
          </a>
        ) : (
          <>
          <MarkdownContent
            markdown={current.content ?? ""}
            category={current.category ?? "qbank"}
            packPath={current.path ?? ""}
            highlights={[]}
            target="exhibit"
          />
          {(Array.isArray(current.images) ? current.images : current.images != null ? [current.images] : []).map(
            (img: any, i: number) => (
              <img
                key={`${current.id}-${i}`}
                src={typeof img === "string" ? resolveContentAsset(img, current.category ?? "qbank", current.path ?? "") : resolveContentAsset(img.src, current.category ?? "qbank", current.path ?? "")}
                alt={typeof img === "string" ? "" : img.alt ?? ""}
                className="mx-auto max-h-[420px] w-auto rounded border border-border"
                decoding="async" loading="lazy"
              />
            ),
          )}
          </>
        )}
      </div>
    </UrwWindow>
  );
}
