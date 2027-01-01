"use client";

import * as React from "react";
import { m as Motion, AnimatePresence } from "framer-motion";
import { Check, X, ListChecks, Loader2, Sparkles, CheckCircle2, Circle, Camera, RefreshCw, Expand } from "lucide-react";
import { toast } from "@/hooks/use-toast";
import { MilkdownEditor } from "@/components/osler/lazy-tools";
import { DictationButton } from "@plugins/_host/lazy-surfaces";
import { usePluginSurfaces } from "@plugins/_host/surfaces";
import { MarkdownPreview } from "@/components/osler/lazy-tools";
import { ThinkingOrb } from "thinking-orbs";
import { ThinkingStatus } from "@/components/osler/thinking-status";
import { MetricBar } from "@/components/osler/ui-primitives";
import { FadeIn, Stagger, StaggerItem } from "@/components/osler/motion-primitives";
import { haptic } from "@/lib/osler/native";
import { useModalFocus } from "@/lib/osler/use-modal-focus";
import { MOTION_TRANSITION, modalMaterialise, settleMaterialise } from "@/lib/osler/motion";
import { useCountUp } from "@/hooks/use-count-up";
import { type WrittenDraft, type WrittenEvaluation, type HighlightItem } from "@/lib/osler/storage";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { transcribePhoto, rubricVerdict } from "@/lib/osler/grading";
import type { ContentTreeNode } from "@/lib/osler/types";
import { rubricEarnedPoints, rubricTotalPoints } from "@/lib/osler/types";
import { useI18n } from "@/components/osler/i18n-provider";
import { questionAssetBase, SessionQuestion } from "./shared";
import { MarkdownContent } from "./markdown-content";
import { dirForContent } from "@/lib/osler/i18n";
import { rubricLabel } from "@/lib/osler/qbank-pool";




































































/* ── Written evaluation display ──────────────────────────────────────── */
export function WrittenEvaluationCard({
  evaluation,
  verdict,
  onPassFail,
}: {
  evaluation: WrittenEvaluation;
  verdict: "pass" | "fail" | null;
  onPassFail?: (v: "pass" | "fail") => void;
}) {
  const { t } = useI18n();
  const isManual = evaluation.source === "Manual grade";
  const passed = isManual && verdict ? verdict === "pass" : evaluation.passed;
  return (
    <FadeIn y={4} className="space-y-4">
      {/* Score + verdict */}
      <div className="flex items-center gap-4">
        <div
          className={cn(
            "size-14 rounded-full flex items-center justify-center text-lg font-bold border-[3px] shrink-0",
            passed
              ? "border-success bg-success/10 text-success"
              : "border-destructive bg-destructive/10 text-destructive",
          )}
        >
          {evaluation.score !== null ? evaluation.score : "—"}
        </div>
        <div>
          <div className="text-base font-bold">{passed ? t("qbank.written.passed") : t("qbank.written.needsRevision")}</div>
          <div className="text-xs text-muted-foreground">{evaluation.source}</div>
        </div>
      </div>

      {/* Strengths */}
      {(evaluation.strengths?.length ?? 0) > 0 && (
        <div className="space-y-1.5">
          {(evaluation.strengths ?? []).map((s, i) => (
            <div key={i} className="flex items-start gap-2 text-sm">
              <Check className="size-4 text-success shrink-0 mt-0.5" />
              <span>{s}</span>
            </div>
          ))}
        </div>
      )}

      {/* Gaps */}
      {(evaluation.gaps?.length ?? 0) > 0 && (
        <div className="space-y-1.5">
          {(evaluation.gaps ?? []).map((g, i) => (
            <div key={i} className="flex items-start gap-2 text-sm">
              <span className="size-1.5 rounded-full bg-destructive shrink-0 mt-2" />
              <span className="text-muted-foreground">{g}</span>
            </div>
          ))}
        </div>
      )}

      {/* Feedback */}
      {evaluation.feedback && (
        <div className="text-sm text-foreground bg-muted/30 rounded-lg px-3 py-2.5 leading-relaxed">
          {evaluation.feedback}
        </div>
      )}

      {/* Manual override */}
      {isManual && onPassFail && (
        <div className="flex gap-3 pt-3 border-t border-border">
          <button
            type="button"
            onClick={() => {
              haptic("success");
              onPassFail("pass");
            }}
            className={cn(
              "flex-1 flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg text-sm font-semibold border-2 active:scale-[0.98] transition-[color,background-color,border-color,box-shadow,transform]",
              passed
                ? "border-success bg-success/10 text-success"
                : "border-border hover:border-success/40 hover:bg-success/5",
            )}
          >
            <Check className="size-4" />
            {t("qbank.written.pass")}
          </button>
          <button
            type="button"
            onClick={() => {
              haptic("error");
              onPassFail("fail");
            }}
            className={cn(
              "flex-1 flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg text-sm font-semibold border-2 active:scale-[0.98] transition-[color,background-color,border-color,box-shadow,transform]",
              !passed
                ? "border-destructive bg-destructive/10 text-destructive"
                : "border-border hover:border-destructive/40 hover:bg-destructive/5",
            )}
          >
            <X className="size-4" />
            {t("qbank.written.fail")}
          </button>
        </div>
      )}

      {/* Manual grading guidance */}
      {isManual && (
        <div className="pt-3 border-t border-border">
          <p className="text-xs text-muted-foreground mb-2">
            {t("qbank.written.aiUnavailable")}
          </p>
        </div>
      )}
    </FadeIn>
  );
}

/* ── Answer photo thumbnails (kept for image-based self-grading) ─────── */
export function PhotoThumbnails({
  photos,
  onRemove,
}: {
  photos: string[];
  onRemove?: (idx: number) => void;
}) {
  const { t } = useI18n();
  const [viewer, setViewer] = React.useState<string | null>(null);
  // The photo viewer is a modal overlay: trap the keyboard inside it, move
  // focus in on open, hand it back on close.
  const viewerRef = useModalFocus<HTMLDivElement>(!!viewer);
  // The animated surface inside the overlay, not the overlay itself: the
  // materialise blur lands on this element and is cleared from it on settle.
  const surfaceRef = React.useRef<HTMLDivElement | null>(null);
  if (!photos || photos.length === 0) return null;
  return (
    <div>
      <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">
        {t("qbank.written.yourPhotos")}
      </div>
      <Stagger className="flex gap-2 flex-wrap">
        {photos.map((src, i) => (
          <StaggerItem key={i} className="relative group">
            <Motion.button
              type="button"
              onClick={() => {
                haptic("selection");
                setViewer(src);
              }}
              whileTap={{ scale: 0.96 }}
              transition={MOTION_TRANSITION.fast}
              className="block size-20 rounded-lg overflow-hidden border border-border bg-muted/30 focus-visible:ring-2 focus-visible:ring-primary/40"
              aria-label={t("qbank.written.viewPhoto")}
            >
              <img src={src} alt="" className="size-full object-cover" decoding="async" loading="lazy" />
              {/* hover-reveal-ok: decorative overlay on an always-visible control, not an action */}
              <span className="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 bg-foreground/20 transition-opacity">
                <Expand className="size-4 text-background" />
              </span>
            </Motion.button>
            {onRemove && (
              <button
                type="button"
                onClick={() => {
                  haptic("light");
                  onRemove(i);
                }}
                className="absolute -top-2 -end-2 size-6 rounded-full bg-card border border-border flex items-center justify-center shadow-e1 active:scale-95 transition-transform focus-visible:ring-2 focus-visible:ring-primary/40 before:absolute before:-inset-2 before:content-['']"
                aria-label={t("qbank.written.removePhoto")}
              >
                <X className="size-3.5" />
              </button>
            )}
          </StaggerItem>
        ))}
      </Stagger>
      <AnimatePresence>
        {viewer && (
          <Motion.div
            ref={viewerRef}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={MOTION_TRANSITION.fast}
            className="fixed inset-0 z-[100] bg-foreground/80 flex items-center justify-center p-4 safe-screen"
            onClick={() => setViewer(null)}
            onKeyDown={(e) => {
              // Escape dismisses the photo and stops there: the quiz session
              // behind it must not also react to the same key.
              if (e.key !== "Escape") return;
              e.preventDefault();
              e.stopPropagation();
              setViewer(null);
            }}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label={t("qbank.written.viewPhoto")}
          >
            <Motion.div
              ref={surfaceRef}
              initial={modalMaterialise().enter}
              animate={modalMaterialise().rest}
              exit={{ ...modalMaterialise().enter, scale: 0.98 }}
              transition={MOTION_TRANSITION.base}
              onAnimationComplete={() => settleMaterialise(surfaceRef.current)}
              className="relative max-w-3xl w-full"
              onClick={(e) => e.stopPropagation()}
            >
              {/* img-eager-ok: paints with the first frame, so it cannot wait for a scroll */}
              <img src={viewer} alt="" className="w-full max-h-[80vh] object-contain rounded-xl bg-card" decoding="async" />
              <Button variant="ghost" size="icon" onClick={() => setViewer(null)} className="absolute top-2 end-2 bg-card/80 backdrop-blur-md" aria-label={t("qbank.written.cameraClose")}>
                <X className="size-4" />
              </Button>
            </Motion.div>
          </Motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/* ─────────────────────────────────────────────────────────────────────────
 * CAMERA MODAL — capture/upload/crop/compress/transcribe for written answers
 * ───────────────────────────────────────────────────────────────────────── */
export function CameraModal({
  open,
  onClose,
  onTranscribed,
}: {
  open: boolean;
  onClose: () => void;
  onTranscribed: (text: string, imageDataUrl: string | null) => void;
}) {
  const { t } = useI18n();
  const videoRef = React.useRef<HTMLVideoElement>(null);
  const canvasRef = React.useRef<HTMLCanvasElement>(null);
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const cropContainerRef = React.useRef<HTMLDivElement>(null);
  const cropImgRef = React.useRef<HTMLImageElement>(null);

  const [stream, setStream] = React.useState<MediaStream | null>(null);
  const [useFront, setUseFront] = React.useState(false);
  const [phase, setPhase] = React.useState<"viewfinder" | "crop" | "transcribing">("viewfinder");
  const [cropImgSrc, setCropImgSrc] = React.useState<string | null>(null);

  const cropBoxRef = React.useRef<{ left: number; top: number; width: number; height: number } | null>(null);
  const cropDragRef = React.useRef<{ type: string; startX: number; startY: number; startBox: typeof cropBoxRef.current }>({ type: "", startX: 0, startY: 0, startBox: null });
  const cropBoxElRef = React.useRef<HTMLDivElement>(null);
  const transcribeAbortRef = React.useRef<AbortController | null>(null);

  const stopStream = React.useCallback(() => {
    stream?.getTracks().forEach((t) => t.stop());
    setStream(null);
  }, [stream]);

  const openCamera = React.useCallback(async (front: boolean) => {
    if (typeof window === "undefined") return;
    // Detect if running as an installed PWA — standalone PWAs may have
    // camera access even on HTTP origins (Chrome grants them secure-context
    // privileges). Only block on insecure HTTP *non-PWA* contexts.
    const isPwa = window.matchMedia("(display-mode: standalone)").matches
      || (navigator as any).standalone === true
      || document.referrer.includes("android-app://");
    if (!window.isSecureContext && !isPwa && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
      toast({ title: t("qbank.written.cameraSecureContext"), variant: "destructive" });
      fileInputRef.current?.click();
      return;
    }
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: front ? "user" : "environment" },
      });
      setStream(s);
      if (videoRef.current) {
        videoRef.current.srcObject = s;
      }
    } catch (err: unknown) {
      const name = err instanceof DOMException ? err.name : "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        toast({ title: t("qbank.written.cameraPermissionDenied"), variant: "destructive" });
      } else if (name === "NotFoundError") {
        toast({ title: t("qbank.written.noCamera"), variant: "destructive" });
      } else if (!window.isSecureContext && !isPwa) {
        // Generic error on insecure non-PWA context — likely a
        // getUserMedia availability issue.
        toast({ title: t("qbank.written.cameraSecureContext"), variant: "destructive" });
      }
      fileInputRef.current?.click();
    }
  }, [t]);

  React.useEffect(() => {
    if (open) {
      setPhase("viewfinder");
      setCropImgSrc(null);
      cropBoxRef.current = null;
      openCamera(useFront);
      document.body.style.overflow = "hidden";
    } else {
      stopStream();
      document.body.style.overflow = "";
    }
    return () => {
      stream?.getTracks().forEach((t) => t.stop());
      document.body.style.overflow = "";
    };
  }, [open]);

  const capturePhoto = React.useCallback(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;
    canvas.width = video.videoWidth || 640;
    canvas.height = video.videoHeight || 480;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(video, 0, 0);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
    stopStream();
    setCropImgSrc(dataUrl);
    setPhase("crop");
  }, [stopStream]);

  const switchCamera = React.useCallback(() => {
    const next = !useFront;
    setUseFront(next);
    stream?.getTracks().forEach((t) => t.stop());
    openCamera(next);
  }, [useFront, stream, openCamera]);

  const handleFileUpload = React.useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      toast({ title: t("qbank.written.imageFileOnly"), variant: "destructive" });
      return;
    }
    const reader = new FileReader();
    reader.onload = (ev) => {
      const result = ev.target?.result;
      if (typeof result === "string") {
        stopStream();
        setCropImgSrc(result);
        setPhase("crop");
      }
    };
    reader.readAsDataURL(file);
    e.target.value = "";
  }, [stopStream]);

  const renderCropBox = React.useCallback(() => {
    const box = cropBoxRef.current;
    const el = cropBoxElRef.current;
    if (!box || !el) return;
    el.style.left = box.left + "px";
    el.style.top = box.top + "px";
    el.style.width = box.width + "px";
    el.style.height = box.height + "px";
  }, []);

  const initCrop = React.useCallback(() => {
    const img = cropImgRef.current;
    const container = cropContainerRef.current;
    if (!img || !container) return;
    const displayW = img.clientWidth || img.naturalWidth;
    const displayH = img.clientHeight || img.naturalHeight;
    if (!displayW || !displayH) return;
    const pad = 0.05;
    const w = Math.round(displayW * (1 - pad * 2));
    const h = Math.round(displayH * (1 - pad * 2));
    cropBoxRef.current = {
      left: Math.round((displayW - w) / 2),
      top: Math.round((displayH - h) / 2),
      width: w,
      height: h,
    };
    renderCropBox();
  }, [renderCropBox]);

  React.useEffect(() => {
    if (phase === "crop" && cropImgRef.current) {
      const img = cropImgRef.current;
      if (img.complete && img.naturalWidth) {
        initCrop();
      } else {
        img.addEventListener("load", initCrop, { once: true });
      }
    }
  }, [phase, cropImgSrc, initCrop]);

  const getPointerPos = React.useCallback((e: React.MouseEvent | React.TouchEvent) => {
    const container = cropContainerRef.current;
    if (!container) return { x: 0, y: 0 };
    const rect = container.getBoundingClientRect();
    const clientX = "touches" in e ? e.touches[0].clientX : e.clientX;
    const clientY = "touches" in e ? e.touches[0].clientY : e.clientY;
    return { x: clientX - rect.left, y: clientY - rect.top };
  }, []);

  const startCropDrag = React.useCallback((e: React.MouseEvent | React.TouchEvent, type: string) => {
    if ("button" in e && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const pos = getPointerPos(e);
    cropDragRef.current = {
      type,
      startX: pos.x,
      startY: pos.y,
      startBox: cropBoxRef.current ? { ...cropBoxRef.current } : null,
    };

    const onMove = (ev: MouseEvent | TouchEvent) => {
      ev.preventDefault();
      const container = cropContainerRef.current;
      if (!container || !cropDragRef.current.startBox) return;
      const maxW = container.clientWidth;
      const maxH = container.clientHeight;
      const cx = "touches" in ev ? ev.touches[0].clientX : ev.clientX;
      const cy = "touches" in ev ? ev.touches[0].clientY : ev.clientY;
      const rect = container.getBoundingClientRect();
      const px = cx - rect.left;
      const py = cy - rect.top;
      const dx = px - cropDragRef.current.startX;
      const dy = py - cropDragRef.current.startY;
      const b = cropDragRef.current.startBox;
      const min = 40;
      let l = b.left, t = b.top, r = b.left + b.width, bm = b.top + b.height;

      switch (cropDragRef.current.type) {
        case "move": l = b.left + dx; t = b.top + dy; r = l + b.width; bm = t + b.height; break;
        case "se": r = b.left + b.width + dx; bm = b.top + b.height + dy; break;
        case "sw": l = b.left + dx; r = b.left + b.width; bm = b.top + b.height + dy; break;
        case "ne": t = b.top + dy; r = b.left + b.width + dx; bm = b.top + b.height; break;
        case "nw": l = b.left + dx; t = b.top + dy; r = b.left + b.width; bm = b.top + b.height; break;
      }

      l = Math.max(0, Math.min(l, maxW - min));
      t = Math.max(0, Math.min(t, maxH - min));
      r = Math.max(l + min, Math.min(r, maxW));
      bm = Math.max(t + min, Math.min(bm, maxH));

      cropBoxRef.current = { left: l, top: t, width: r - l, height: bm - t };
      renderCropBox();
    };

    const onEnd = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onEnd);
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("touchend", onEnd);
    };

    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onEnd);
    document.addEventListener("touchmove", onMove, { passive: false });
    document.addEventListener("touchend", onEnd);
  }, [getPointerPos, renderCropBox]);

  const compressAndTranscribe = React.useCallback(async (rawDataUrl: string) => {
    const loadImg = (src: string) =>
      new Promise<HTMLImageElement>((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = reject;
        im.src = src;
      });

    const raw = await loadImg(rawDataUrl);
    const MAX = 1600;
    let w = raw.naturalWidth;
    let h = raw.naturalHeight;
    if (w > MAX || h > MAX) {
      const scale = MAX / Math.max(w, h);
      w = Math.round(w * scale);
      h = Math.round(h * scale);
    }
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(raw, 0, 0, w, h);
    const compressed = c.toDataURL("image/jpeg", 0.7);
    const base64 = compressed.replace(/^data:image\/\w+;base64,/, "");

    setPhase("transcribing");

    const abort = new AbortController();
    transcribeAbortRef.current = abort;
    try {
      const text = await transcribePhoto({ photoBase64: base64, mimeType: "image/jpeg", signal: abort.signal });
      haptic("success");
      onTranscribed(text, compressed);
      onClose();
    } catch (err: unknown) {
      if ((err as Error)?.name === "AbortError") return;
      // Keep the photo so image-only answers can still be self-graded
      // from the handwriting even when transcription fails.
      haptic("warning");
      onTranscribed("", compressed);
      onClose();
      toast({ title: t("qbank.written.photoKept"), variant: "destructive" });
    } finally {
      transcribeAbortRef.current = null;
    }
  }, [onTranscribed, onClose, t, openCamera, useFront]);

  const applyCrop = React.useCallback(() => {
    if (!cropImgSrc || !cropBoxRef.current) return;
    const img = new Image();
    img.onload = () => {
      const displayEl = cropImgRef.current;
      const displayW = displayEl?.clientWidth || img.naturalWidth;
      const displayH = displayEl?.clientHeight || img.naturalHeight;
      const b = cropBoxRef.current;
      if (!b) return; // crop modal closed while the image was decoding
      const sx = (b.left / displayW) * img.naturalWidth;
      const sy = (b.top / displayH) * img.naturalHeight;
      const sw = (b.width / displayW) * img.naturalWidth;
      const sh = (b.height / displayH) * img.naturalHeight;
      const c = document.createElement("canvas");
      c.width = sw;
      c.height = sh;
      const ctx = c.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
      compressAndTranscribe(c.toDataURL("image/jpeg", 0.85));
    };
    img.src = cropImgSrc;
  }, [cropImgSrc, compressAndTranscribe]);

  // Dialog contract for the capture overlay: focus moves in, Tab stays
  // inside, Escape closes, and focus returns to whatever opened it. The
  // overlay is not a Radix Dialog because the crop phase needs raw pointer
  // events on the surface.
  const overlayRef = React.useRef<HTMLDivElement | null>(null);
  const titleId = React.useId();
  React.useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const focusables = () =>
      Array.from(
        overlayRef.current?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])',
        ) ?? [],
      );
    focusables()[0]?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const list = focusables();
      if (!list.length) return;
      const first = list[0];
      const last = list[list.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      previous?.focus();
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <>
      <input aria-label={t("qbank.written.cameraUpload")}
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        // A hidden file input is the one control a browser test cannot find by
        // name: it has no accessible label, it is display:none, and it only
        // exists while the camera overlay is open. The hook names it so the
        // e2e flow can attach a photo the way the Upload button does, instead
        // of guessing at a selector and reporting "no file input" for a screen
        // that has one.
        data-testid="written-photo-input"
        onChange={handleFileUpload}
      />
      <div
        ref={overlayRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="osler-camera-overlay"
        onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      >
        <div className="osler-camera-modal">
          <div className="flex items-center justify-between mb-4">
            <h3 id={titleId} className="text-base font-semibold">{t("qbank.written.cameraTitle")}</h3>
            <Button variant="ghost" size="iconSm" onClick={onClose} aria-label={t("common.close")}>
              <X className="size-4" />
            </Button>
          </div>

          {phase === "viewfinder" && (
            <>
              <video ref={videoRef} autoPlay playsInline className="osler-camera-video" />
              <canvas ref={canvasRef} className="hidden" />
              <div className="flex justify-center gap-4 mt-4 items-center">
                <Button variant="outline" onClick={() => fileInputRef.current?.click()}>
                  {t("qbank.written.cameraUpload")}
                </Button>
                <Button
                  size="iconLg"
                  onClick={capturePhoto}
                  aria-label={t("camera.capture")}
                  className="rounded-full bg-primary text-primary-foreground hover:opacity-90"
                >
                  <div className="size-3 rounded-full bg-current" />
                </Button>
                <Button variant="ghost" size="icon" onClick={switchCamera} aria-label={t("camera.switch")}>
                  <RefreshCw className="size-4" />
                </Button>
              </div>
            </>
          )}

          {phase === "crop" && cropImgSrc && (
            <>
              <div className="osler-crop-container" ref={cropContainerRef}>
                {/* img-eager-ok: paints with the first frame, so it cannot wait for a scroll */}
                <img ref={cropImgRef} src={cropImgSrc} alt={t("qbank.written.cropPreview")} draggable={false} decoding="async" />
                <div className="osler-crop-overlay">
                  <div
                    ref={cropBoxElRef}
                    className="osler-crop-box"
                    onMouseDown={(e) => startCropDrag(e, "move")}
                    onTouchStart={(e) => startCropDrag(e, "move")}
                  >
                    <div className="osler-crop-handle osler-crop-handle--nw" onMouseDown={(e) => startCropDrag(e, "nw")} onTouchStart={(e) => startCropDrag(e, "nw")} />
                    <div className="osler-crop-handle osler-crop-handle--ne" onMouseDown={(e) => startCropDrag(e, "ne")} onTouchStart={(e) => startCropDrag(e, "ne")} />
                    <div className="osler-crop-handle osler-crop-handle--sw" onMouseDown={(e) => startCropDrag(e, "sw")} onTouchStart={(e) => startCropDrag(e, "sw")} />
                    <div className="osler-crop-handle osler-crop-handle--se" onMouseDown={(e) => startCropDrag(e, "se")} onTouchStart={(e) => startCropDrag(e, "se")} />
                  </div>
                </div>
              </div>
              <p className="text-xs text-muted-foreground text-center mt-2">{t("qbank.written.cropInfo")}</p>
              <div className="flex justify-center gap-3 mt-3">
                <Button variant="outline" onClick={() => { setPhase("viewfinder"); openCamera(useFront); }}>
                  {t("qbank.written.cropRetake")}
                </Button>
                <Button onClick={applyCrop}>
                  {t("qbank.written.cropUse")}
                </Button>
              </div>
            </>
          )}

          {phase === "transcribing" && (
            <div className="flex flex-col items-center gap-4 py-10">
              <Loader2 className="size-8 animate-spin text-primary" />
              <p className="text-sm text-muted-foreground">{t("qbank.written.transcribingPhoto")}</p>
            </div>
          )}
        </div>
      </div>
    </>
  );
}

/* ─────────────────────────────────────────────────────────────────────────
 * WRITTEN ENGINE VIEW
 * ───────────────────────────────────────────────────────────────────────── */
export function WrittenEngineView({
  contentDir = "auto",
  question,
  draft,
  submitted,
  examMode,
  onTextChange,
  onRubricToggle,
  onGradeAI,
  onGradeManual,
  onPassFail,
  grading,
  onChildTextChange,
  onChildGradeAI,
  onChildGradeManual,
  onChildPassFail,
  childGrading,
  onPhotoAdd,
  onPhotoRemove,
  photos: photosProp,
  hideAIGrading = false,
}: {
  /** Direction of the CONTENT (from the pack's lang), not the UI. */
  contentDir?: "rtl" | "ltr" | "auto";
  question: SessionQuestion;
  draft: WrittenDraft;
  submitted: boolean;
  /** Timed exams allow answer entry but defer all grading and answer reveals. */
  examMode?: boolean;
  onTextChange: (text: string) => void;
  onRubricToggle: (idx: number) => void;
  onGradeAI?: () => void;
  onGradeManual?: () => void;
  onPassFail?: (v: "pass" | "fail") => void;
  grading?: boolean;
  onChildTextChange?: (childIdx: number, text: string) => void;
  onChildGradeAI?: (childIdx: number) => void;
  onChildGradeManual?: (childIdx: number) => void;
  onChildPassFail?: (childIdx: number, v: "pass" | "fail") => void;
  childGrading?: number | null;
  onPhotoAdd?: (dataUrl: string) => void;
  onPhotoRemove?: (idx: number) => void;
  /** Ephemeral answer photos (memory-only, never persisted/synced). */
  photos?: string[];
  /** Admin student-preview: hide AI grading so a preview cannot send draft
   *  answers to an external model or read the admin's stored API key. */
  hideAIGrading?: boolean;
}) {
  const photos = photosProp ?? [];
  const hasText = !!draft.text.trim();
  const hasContent = hasText || photos.length > 0;
  const wordCount = draft.text.trim().split(/\s+/).filter(Boolean).length;
  const hasEvaluation = !!draft.evaluation;
  const verdict: "pass" | "fail" | null =
    draft.evaluation?.manualVerdict === "pass"
      ? "pass"
      : draft.evaluation?.manualVerdict === "fail"
        ? "fail"
        : null;
  const children = question.children ?? [];

  // Voice dictation (official plugin, off by default): the button chunk
  // loads only for students who installed + enabled it, and never in
  // timed exams or admin preview (same gate as the photo helper).
  const pluginSurfaces = usePluginSurfaces();
  const dictationOn = !examMode && !hideAIGrading
    && pluginSurfaces.enabledPluginIds?.includes("osler.voice-dictation") === true;
  const [cameraOpen, setCameraOpen] = React.useState(false);
  const [transcribing, setTranscribing] = React.useState(false);

  // ── Input mode (before submit) ───────────────────────────────────────
  const { t } = useI18n();

  if (!submitted && !hasEvaluation) {
    return (
      <div className="mt-6 space-y-4">
        {!examMode && !hideAIGrading && (
          <CameraModal
            open={cameraOpen}
            onClose={() => setCameraOpen(false)}
            onTranscribed={(text, imageDataUrl) => {
              setTranscribing(false);
              if (imageDataUrl) onPhotoAdd?.(imageDataUrl);
              if (text.trim()) {
                const merged = draft.text.trim()
                  ? draft.text.trim() + "\n\n" + text
                  : text;
                onTextChange(merged);
              }
            }}
          />
        )}

        <div>
          <div className="flex items-center justify-between mb-2">
            <label className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t("qbank.written.yourResponse")}
            </label>
            <span className="text-xs text-muted-foreground tabular-nums">
              {transcribing
                ? t("qbank.written.transcribing")
                : t("qbank.written.words", { n: wordCount })}
            </span>
          </div>

          <div dir={contentDir}>
            <MilkdownEditor
              value={draft.text}
              onChange={onTextChange}
              placeholder={t("qbank.written.placeholder")}
              className="osler-written-area"
              // Written answers use a separate "Photo" camera capture mode
              // for handwritten answers — disable image upload in the
              // editor itself to avoid confusion.
              enableImageUpload={false}
              // No word-count footer under the answer box. The "N words"
              // counter above the editor already says it, and the footer drew
              // the same number a second time behind a full-width rule that
              // reads as a stray bar at the bottom of the box (his words: the
              // line and the number under it, remove them). Notes and the
              // article editor keep theirs.
              showCounters={false}
            />
          </div>
          {transcribing && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground bg-muted/30 rounded-lg px-3 py-2 mt-2">
              <Loader2 className="size-3.5 animate-spin" />
              {t("qbank.written.transcribingPhoto")}
            </div>
          )}
          {dictationOn && (
            <div className="mt-2">
              <DictationButton value={draft.text} onChange={onTextChange} />
            </div>
          )}
          {photos.length > 0 && (
            <div className="mt-3">
              <PhotoThumbnails photos={photos} onRemove={onPhotoRemove} />
            </div>
          )}
        </div>

        {!examMode && (
          <div className="flex gap-2 flex-wrap">
            <button
              type="button"
              onClick={() => {
                haptic("light");
                onGradeManual?.();
              }}
              disabled={!hasContent}
              className="px-4 py-2.5 rounded-lg text-sm font-medium border border-border hover:border-primary/40 active:scale-[0.97] transition-[transform,background-color,border-color,opacity] disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              {t("qbank.written.manualGrade")}
            </button>
            {!hideAIGrading && <button
              type="button"
              onClick={() => {
                haptic("selection");
                setCameraOpen(true);
              }}
              className="px-4 py-2.5 rounded-lg text-sm font-medium border border-border hover:border-primary/40 active:scale-[0.97] transition-[transform,background-color,border-color,opacity] focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              <span className="flex items-center gap-1.5">
                <Camera className="size-3.5" />
                {t("qbank.written.photo")}
              </span>
            </button>}
            {!hideAIGrading && <button
              type="button"
              onClick={() => {
                haptic("light");
                onGradeAI?.();
              }}
              disabled={grading || !hasText}
              className="px-4 py-2.5 rounded-lg text-sm font-medium bg-primary text-primary-foreground hover:opacity-90 active:scale-[0.97] transition-[transform,background-color,border-color,opacity] disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              {grading ? (
                <span className="flex items-center gap-2">
                  <ThinkingOrb state="solving" size={20} aria-hidden="true" />
                  {t("qbank.written.grading")}
                </span>
              ) : (
                t("qbank.written.gradeWithAI")
              )}
            </button>}
          </div>
        )}

        {grading && (
          <div className="flex items-center gap-2 text-xs text-muted-foreground bg-muted/30 rounded-lg px-3 py-2">
            <ThinkingStatus
              phases={[
                { label: t("qbank.written.orb.reading"), state: "listening" },
                { label: t("qbank.written.orb.checking"), state: "searching" },
                { label: t("qbank.written.orb.scoring"), state: "solving" },
                { label: t("qbank.written.orb.composing"), state: "composing" },
              ]}
            />
          </div>
        )}

        {/* Children questions — per-part textareas */}
        {children.length > 0 && (
          <div className="space-y-5 pt-4 border-t border-border">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t("qbank.written.partQuestions")}
            </h4>
            {children.map((child, ci) => {
              const childAns = draft.childAnswers?.[ci] ?? "";
              return (
                <div key={child.id} className="space-y-2 ps-4 border-s-2 border-muted">
                  <div className="text-xs font-semibold text-muted-foreground">
                    {child.label || t("qbank.written.partLabel", { n: ci + 1 })}
                  </div>
                  {child.question && (
                    <div className="text-sm text-foreground mb-1.5" dir={contentDir}>{child.question}</div>
                  )}
                  <MilkdownEditor
                    value={childAns}
                    onChange={(v) => onChildTextChange?.(ci, v)}
                    placeholder={t("qbank.written.answerFor", { label: child.label || `part ${ci + 1}` })}
                    className="osler-written-area"
                    enableImageUpload={false}
                    showCounters={false}
                  />
                  {dictationOn && (
                    <DictationButton
                      value={childAns}
                      onChange={(v) => onChildTextChange?.(ci, v)}
                    />
                  )}
                  {!examMode && (
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          haptic("light");
                          onChildGradeManual?.(ci);
                        }}
                        disabled={!childAns.trim()}
                        className="px-3 py-2.5 min-h-[44px] inline-flex items-center rounded-md text-xs font-medium border border-border hover:border-primary/40 active:scale-[0.97] transition-[transform,background-color,border-color,opacity] disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-primary/40"
                      >
                        {t("qbank.written.manualGrade")}
                      </button>
                      {!hideAIGrading && <button
                        type="button"
                        onClick={() => {
                          haptic("light");
                          onChildGradeAI?.(ci);
                        }}
                        disabled={childGrading === ci || !childAns.trim()}
                        className="px-3 py-2.5 min-h-[44px] inline-flex items-center rounded-md text-xs font-medium bg-primary text-primary-foreground hover:opacity-90 active:scale-[0.97] transition-[transform,background-color,border-color,opacity] disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-primary/40"
                      >
                        {childGrading === ci ? (
                          <span className="flex items-center gap-1.5">
                            <ThinkingOrb state="solving" size={20} aria-hidden="true" />
                            {t("qbank.written.grading")}
                          </span>
                        ) : (
                          t("qbank.written.gradeWithAI")
                        )}
                      </button>}
                    </div>
                  )}
                  {draft.childEvaluations?.[ci] && (
                    <div className="mt-2">
                      <WrittenEvaluationCard
                        evaluation={draft.childEvaluations[ci]!}
                        verdict={null}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // ── Evaluation mode — only comparison content; evaluation card is in parent's right column ──
  return (
    <div className="space-y-5">
      {/* Compare grid */}
      <div className="space-y-4">
        <div>
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2 flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-warning" />
            {t("qbank.written.yourResponse")}
          </h4>
          <div className="text-sm leading-relaxed text-foreground bg-muted/30 rounded-lg p-4 min-h-[80px] max-h-[400px] overflow-y-auto">
            {draft.text.trim() ? (
              <MarkdownPreview body={draft.text} />
            ) : (
              <span className="text-muted-foreground italic">{t("qbank.written.noAnswer")}</span>
            )}
          </div>
        </div>
        {photos.length > 0 && (
          <PhotoThumbnails photos={photos} />
        )}
        <div>
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2 flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-primary" />
            {t("qbank.written.modelAnswer")}
          </h4>
          <div className="text-sm leading-relaxed text-foreground bg-primary/5 rounded-lg p-4 min-h-[80px] max-h-[400px] overflow-y-auto">
            {question.modelAnswer ? (
              <MarkdownPreview body={question.modelAnswer} />
            ) : (
              <span className="text-muted-foreground italic">{t("qbank.written.noModelAnswer")}</span>
            )}
          </div>
        </div>
      </div>

      {/* "No evaluation yet" prompt (only shown when no draft evaluation exists) */}
      {!draft.evaluation && (
        <div className="rounded-xl border-2 border-border overflow-hidden">
          <div className="bg-card px-5 py-4">
            <div className="flex items-center gap-2 mb-3">
              <Sparkles className="size-4 text-primary" />
              <h3 className="text-sm font-semibold text-foreground">{t("qbank.written.evaluation")}</h3>
            </div>
            <p className="text-sm text-muted-foreground mb-4">
              {t("qbank.written.comparePrompt")}
            </p>
            <div className="flex justify-center gap-3">
              <button
                type="button"
                onClick={() => {
                  haptic("light");
                  onGradeManual?.();
                }}
                className="px-5 py-2.5 rounded-lg text-sm font-medium border border-border hover:border-primary/40 active:scale-[0.97] transition-[transform,background-color,border-color,opacity] focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                {t("qbank.written.manualGrade")}
              </button>
              {!hideAIGrading && <button
                type="button"
                onClick={() => {
                  haptic("light");
                  onGradeAI?.();
                }}
                disabled={grading || !hasText}
                className="px-5 py-2.5 rounded-lg text-sm font-medium bg-primary text-primary-foreground hover:opacity-90 active:scale-[0.97] transition-[transform,background-color,border-color,opacity] disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                {grading ? (
                  <span className="flex items-center gap-2">
                    <ThinkingOrb state="solving" size={20} aria-hidden="true" />
                    {t("qbank.written.grading")}
                  </span>
                ) : (
                  t("qbank.written.gradeWithAI")
                )}
              </button>}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ── Written evaluation panel (renders in parent's 45% right column) ─── */
export function WrittenEvaluationPanel({
  draft,
  question,
  rubricState,
  onRubricToggle,
  onPassFail,
  onChildPassFail,
  item,
  lang,
  highlights: questionHighlights,
}: {
  draft: WrittenDraft;
  question: SessionQuestion;
  rubricState: boolean[];
  onRubricToggle: (idx: number) => void;
  onPassFail?: (v: "pass" | "fail") => void;
  onChildPassFail?: (childIdx: number, v: "pass" | "fail") => void;
  item?: ContentTreeNode;
  lang?: string;
  highlights?: HighlightItem[];
}) {
  const { t } = useI18n();
  const children = question.children ?? [];
  const rubricTotal = question.maxScore ?? rubricTotalPoints(question.rubric);
  const isManualGrade = draft.evaluation?.source === "Manual grade";
  const explanation = question.explanation ?? "";
  const explanationBase = questionAssetBase(question, item);
  const normalizedExplanation = explanation.toLocaleLowerCase().replace(/\s+/g, " ");
  const repeatsRubric = /self[\s-]*grading rubric/i.test(explanation)
    || !!question.rubric?.length && question.rubric.every((item) =>
      typeof item === "string"
      && normalizedExplanation.includes(item.toLocaleLowerCase().replace(/\s+/g, " ")),
    );
  // The mark a rubric-marked answer already has, from its own ticks and by the
  // rail's rule (rubricVerdict -> WRITTEN_PASSING_PERCENT). While a rubric can
  // mark the answer, the Pass/Fail buttons have nothing to decide: the ticks
  // are the input, and the card, the stored evaluation and the rail cell all
  // read the same number. Null when there is no rubric, or a rubric worth no
  // points - then the buttons stay, because nothing else can set the mark.
  // Only a MANUAL mark is derived from the ticks. An AI verdict carries its own
  // score and its own per-criterion decisions, and letting the rubric recompute
  // it from the student's unticked boxes overrode the model's mark with 0% -
  // which the fast-card flow caught: a card showing the model's two decisions
  // under a score of 0.
  const rubricV = isManualGrade ? rubricVerdict(question.rubric, rubricState, question.maxScore) : null;
  const shownScore = rubricV ? rubricV.score : draft.evaluation?.score ?? null;
  const scoreCount = useCountUp(shownScore ?? 0, { duration: 500 });
  if (!draft.evaluation) return null;
  const passed = rubricV
    ? rubricV.passed
    : isManualGrade && draft.evaluation.manualVerdict
      ? draft.evaluation.manualVerdict === "pass"
      : draft.evaluation.passed;
  return (
    <FadeIn
      y={8}
      className={`rounded-xl border-2 overflow-hidden ${passed ? "border-success" : "border-destructive"}`}
    >
      {/* ── Header bar (like MCQ correct/incorrect header) ────────── */}
      <div className={`px-4 py-3 flex items-center gap-3 ${passed ? "bg-success/10 text-success" : "bg-destructive/10 text-destructive"}`}>
        <div className={`size-9 rounded-full flex items-center justify-center shrink-0 border-[3px] font-bold text-sm tabular-nums ${passed ? "border-success bg-success/10 text-success" : "border-destructive bg-destructive/10 text-destructive"}`}>
          {shownScore !== null ? <span ref={scoreCount.ref as React.RefObject<HTMLSpanElement>}>{scoreCount.display}</span> : "—"}
        </div>
        <div className="flex-1 min-w-0">
          <div className="text-base font-bold">{passed ? t("qbank.written.passed") : t("qbank.written.needsRevision")}</div>
          <div className="text-xs mt-0.5 opacity-80">{draft.evaluation.source}</div>
        </div>
      </div>

      {/* ── Per-criterion decisions (fast grading) ──────────────────
          Fast mode returns no prose, so this list IS the feedback: one row per
          rubric line, in the question's own order, ticked or not. It is drawn
          from the same `rubric` field the score came from, so it cannot say
          something the mark does not. */}
      {draft.evaluation.rubric && draft.evaluation.rubric.length > 0 && question.rubric && (
        <div data-slot="written-verdict-rubric" className="bg-card px-5 py-3 space-y-1.5 border-b border-border">
          {question.rubric.map((item, i) => {
            const row = draft.evaluation?.rubric?.find((r) => r.index === i);
            if (!row) return null;
            return (
              <div key={i} className="flex items-start gap-2 text-sm">
                {row.met ? (
                  <CheckCircle2 className="size-4 text-success shrink-0 mt-0.5" />
                ) : (
                  <Circle className="size-4 text-muted-foreground shrink-0 mt-0.5" />
                )}
                <span className={row.met ? "" : "text-muted-foreground"}>{rubricLabel(item)}</span>
              </div>
            );
          })}
        </div>
      )}

      {/* ── Strengths, gaps, feedback ──────────────────────────────
          Only when there is prose. Fast grading has none, and an empty bordered
          block under a verdict reads as a section that failed to load - the
          flow caught exactly that. */}
      {((draft.evaluation.strengths?.length ?? 0) > 0 ||
        (draft.evaluation.gaps?.length ?? 0) > 0 ||
        !!draft.evaluation.feedback) && (
      <div data-slot="written-prose" className="bg-card px-5 py-3 space-y-3 border-b border-border">
        {(draft.evaluation.strengths?.length ?? 0) > 0 && (
          <div className="space-y-1">
            {(draft.evaluation.strengths ?? []).map((s, i) => (
              <div key={i} className="flex items-start gap-2 text-sm">
                <Check className="size-4 text-success shrink-0 mt-0.5" />
                <span>{s}</span>
              </div>
            ))}
          </div>
        )}
        {(draft.evaluation.gaps?.length ?? 0) > 0 && (
          <div className="space-y-1">
            {(draft.evaluation.gaps ?? []).map((g, i) => (
              <div key={i} className="flex items-start gap-2 text-sm">
                <span className="size-1.5 rounded-full bg-destructive shrink-0 mt-2" />
                <span className="text-muted-foreground">{g}</span>
              </div>
            ))}
          </div>
        )}
        {draft.evaluation.feedback && (
          <div className="text-sm text-foreground bg-muted/30 rounded-lg px-3 py-2 leading-relaxed">
            {draft.evaluation.feedback}
          </div>
        )}
      </div>
      )}

      {/* ── Rubric (manual grading only) ─────────────────────────── */}
      {isManualGrade && question.rubric && question.rubric.length > 0 && (
        <div data-slot="written-rubric" className="bg-card px-5 py-3 space-y-2 border-b border-border">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold flex items-center gap-2">
              <ListChecks className="size-3.5 text-primary" />
              {t("qbank.written.selfGradingRubric")}
            </h4>
            <span className="text-xs text-muted-foreground tabular-nums">
              {t("qbank.written.selfProgress", {
                done: rubricEarnedPoints(question.rubric, rubricState),
                total: rubricTotal,
              })}
            </span>
          </div>
          <MetricBar
            value={rubricEarnedPoints(question.rubric, rubricState)}
            max={rubricTotal}
            color="success"
            label={t("qbank.written.selfGradingRubric")}
          />
          {question.rubric.map((item, i) => {
            const checked = rubricState[i] ?? false;
            return (
              <Motion.button
                key={i}
                type="button"
                onClick={() => {
                  haptic("selection");
                  onRubricToggle(i);
                }}
                whileTap={{ scale: 0.97 }}
                transition={MOTION_TRANSITION.fast}
                aria-pressed={checked}
                className={cn(
                  "w-full flex items-start gap-2.5 px-3 py-2.5 min-h-[44px] rounded-md text-start text-sm active:scale-[0.99] focus-visible:ring-2 focus-visible:ring-primary/40",
                  checked
                    ? "bg-success/10 text-success"
                    : "hover:bg-muted",
                )}
              >
                <Motion.span
                  key={checked ? "on" : "off"}
                  initial={{ opacity: 0, scale: 0.8 }}
                  animate={{ opacity: 1, scale: 1 }}
                  transition={MOTION_TRANSITION.fast}
                  className="shrink-0 mt-0.5 flex"
                >
                  {checked ? (
                    <CheckCircle2 className="size-4 text-success" />
                  ) : (
                    <Circle className="size-4 text-muted-foreground" />
                  )}
                </Motion.span>
                <span>
                  {rubricLabel(item)}
                  {typeof item === "object" && item.points > 0 && (
                    <span className="ms-1 text-xs text-muted-foreground">
                      ({t("qbank.written.points", { n: item.points })})
                    </span>
                  )}
                </span>
              </Motion.button>
            );
          })}
          <div className="pt-2 border-t border-border text-xs text-muted-foreground">
            {t("qbank.written.selfScore")}:{" "}
            <span className="font-semibold text-foreground tabular-nums">
              {rubricEarnedPoints(question.rubric, rubricState)}
            </span>{" "}
            / {rubricTotal}
            {rubricV && (
              <span className="ms-2 tabular-nums">
                {rubricV.score}% · {rubricV.passed ? t("qbank.written.passed") : t("qbank.written.needsRevision")}
              </span>
            )}
          </div>
        </div>
      )}

      {/* ── Explanation — main body (like MCQ explanation section) ── */}
      {question.explanation && (isManualGrade || !repeatsRubric) && (
        <div className="bg-card px-5 py-4" data-explanation>
          <div className="flex items-center gap-2 mb-3">
            <Sparkles className="size-4 text-primary" />
            <h3 className="text-sm font-semibold text-foreground">{t("qbank.explanation.title")}</h3>
          </div>
          <div className="osler-prose text-[14px]" dir={dirForContent(lang)} lang={lang ?? undefined}>
            <MarkdownContent
              markdown={question.explanation}
              category={explanationBase.category}
              packPath={explanationBase.path}
              highlights={questionHighlights ?? []}
              target="explanation"
            />
          </div>
        </div>
      )}

      {/* ── Pass/Fail override ─────────────────────────────────────
          Not rendered while a rubric marks the answer: the rubric ticks above
          are the input, and a button that overwrote their verdict would be a
          second rule for the same mark. With no rubric (or one worth no
          points) there is nothing else to set it, so the buttons stay. */}
      {isManualGrade && onPassFail && !rubricV && (
        <div className="bg-card px-5 py-3 border-t border-border flex gap-3">
          <button
            type="button"
            onClick={() => {
              haptic("success");
              onPassFail("pass");
            }}
            className={cn(
              "flex-1 flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg text-sm font-semibold border-2 active:scale-[0.98] transition-[color,background-color,border-color,box-shadow,transform]",
              passed
                ? "border-success bg-success/10 text-success"
                : "border-border hover:border-success/40 hover:bg-success/5",
            )}
          >
            <Check className="size-4" />
            {t("qbank.written.pass")}
          </button>
          <button
            type="button"
            onClick={() => {
              haptic("error");
              onPassFail("fail");
            }}
            className={cn(
              "flex-1 flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg text-sm font-semibold border-2 active:scale-[0.98] transition-[color,background-color,border-color,box-shadow,transform]",
              !passed
                ? "border-destructive bg-destructive/10 text-destructive"
                : "border-border hover:border-destructive/40 hover:bg-destructive/5",
            )}
          >
            <X className="size-4" />
            {t("qbank.written.fail")}
          </button>
        </div>
      )}

      {/* ── Children evaluations ─────────────────────────────────── */}
      {children.length > 0 && (
        <div className="bg-card px-5 py-3 border-t border-border space-y-4">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("qbank.written.partEvaluations")}
          </h4>
          {children.map((child, ci) => {
            const childEval = draft.childEvaluations?.[ci];
            if (!childEval) return null;
            return (
              <div key={child.id} className="space-y-1.5">
                <div className="text-xs font-medium text-muted-foreground">
                  {child.label || t("qbank.written.partLabel", { n: ci + 1 })}
                </div>
                <WrittenEvaluationCard
                  evaluation={childEval}
                  verdict={null}
                  onPassFail={
                    childEval.source === "Manual grade" && onChildPassFail
                      ? (v) => onChildPassFail(ci, v)
                      : undefined
                  }
                />
              </div>
            );
          })}
        </div>
      )}
    </FadeIn>
  );
}
