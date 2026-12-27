"use client";

/**
 * StudentPreviewDialog — the admin's "how will this look to a student?" view.
 *
 * One dialog, two entry points: the content editor hands it the CURRENT
 * (possibly unsaved) draft body, while the review queue hands it the id of a
 * pending submission and it fetches that body. Both drive the real QuizView
 * with a synthetic SessionData, so the rendering is the student player's —
 * not a separate answer-revealing admin preview.
 *
 * Every mutation is local to this component: the callbacks QuizView needs are
 * wired to component state and nothing writes to the student progress store.
 * Closing the dialog discards the attempt.
 */

import * as React from "react";
import { AlertCircle, Loader2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { adminApi } from "@/components/osler/admin/admin-api";
import { fileToDataUri } from "@/components/osler/admin/editors/image-upload";
import { inferContentType } from "@/components/osler/admin/content-studio/content-preview";
import { contentToQuestions, type SessionData } from "@/components/osler/qbank/shared";
import type { WrittenDraft } from "@/lib/osler/storage";
import { QuizView } from "@/components/osler/qbank/quiz-view";
import type { EngineType, AnyContent, ContentTreeNode } from "@/lib/osler/types";
import { ENGINE_META } from "@/lib/osler/content";

const MAX_PREVIEW_CHARS = 500_000;
/** Bound the asset fan-out so a malformed draft cannot hammer the worker. */
const MAX_ADAPT_IMAGES = 40;
/** One base64 string larger than this would bloat the render cache badly. */
const MAX_ASSET_BYTES = 5 * 1024 * 1024;
/** Total inline budget across all images in one preview. */
const MAX_TOTAL_ADAPT_BYTES = 20 * 1024 * 1024;

const IMAGE_FIELDS = new Set(["src", "image", "explanationImage"]);
const IMAGE_ARRAY_FIELDS = new Set(["images", "explanationImages", "choiceImages"]);
/** Markdown image destination with an optional title or angle-bracket URL. */
const MARKDOWN_IMAGE = /!\[([^\]]*)\]\(\s*(<[^>]+>|[^\s)]+)((?:\s+["'][^"']*["'])?\s*)\)/g;
/** HTML img src, quoted (single/double) or bare. */
const HTML_IMAGE_SRC = /(<img\b[^>]*\bsrc=)(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi;

const isRelativeAssetRef = (ref: string): boolean =>
  !!ref && !/^(https?:)?\/\//i.test(ref) && !ref.startsWith("data:") && !ref.startsWith("blob:") &&
  !ref.startsWith("/") && !/^[a-z][a-z0-9+.-]*:/i.test(ref);
const normalizeAssetRef = (ref: string): string => {
  const clean = ref.split(/[?#]/)[0].trim();
  return clean.includes("/") ? clean : `images/${clean}`;
};

/**
 * Draft-image shim.
 *
 * The student player resolves bare image filenames against the PUBLISHED pack
 * path, but a draft's assets live under the managed object's private R2 base
 * and are only reachable through the authenticated admin asset route — an
 * `<img src>` cannot carry that token. So before handing the body to the real
 * QuizView we fetch each referenced draft asset and inline it as a `data:`
 * URI. The player, the sanitizer (one widened protocol) and the content itself
 * stay untouched; a missing asset simply keeps its original ref and renders
 * the player's normal broken-image fallback.
 */
async function adaptDraftImages(content: any, itemId: string | null, isCancelled: () => boolean): Promise<any> {
  if (!itemId) return content; // raw mode resolves published paths as-is
  const refs = new Map<string, string | null>();

  const add = (raw: string) => {
    if (!isRelativeAssetRef(raw)) return;
    const key = normalizeAssetRef(raw);
    if (!refs.has(key) && refs.size < MAX_ADAPT_IMAGES) refs.set(key, null);
  };
  const imageValue = (value: any): void => {
    if (typeof value === "string") add(value);
    else collect(value);
  };
  const collect = (node: any): void => {
    if (typeof node === "string") {
      for (const m of node.matchAll(MARKDOWN_IMAGE)) add(m[2].startsWith("<") ? m[2].slice(1, -1) : m[2]);
      for (const m of node.matchAll(HTML_IMAGE_SRC)) add(m[2] ?? m[3] ?? m[4]);
    } else if (Array.isArray(node)) {
      node.forEach(collect);
    } else if (node && typeof node === "object") {
      for (const [key, value] of Object.entries(node)) {
        if (IMAGE_FIELDS.has(key) || IMAGE_ARRAY_FIELDS.has(key)) {
          if (typeof value === "string") add(value);
          else if (Array.isArray(value)) value.forEach(imageValue);
          else collect(value);
        } else {
          collect(value);
        }
      }
    }
  };
  collect(content);
  if (isCancelled()) return content;

  let inlinedBytes = 0;
  await Promise.all([...refs.keys()].map(async (key) => {
    if (isCancelled()) return;
    try {
      const blob = await adminApi.getAssetBlob(itemId, key);
      // Synchronous reservation before the expensive base64 conversion keeps
      // the whole preview under a fixed memory budget.
      if (isCancelled() || blob.size > MAX_ASSET_BYTES || inlinedBytes + blob.size > MAX_TOTAL_ADAPT_BYTES) return;
      inlinedBytes += blob.size;
      try {
        const uri = await fileToDataUri(blob);
        if (!isCancelled() && /^data:image\//i.test(uri)) refs.set(key, uri);
        else inlinedBytes -= blob.size;
      } catch {
        // A rejected FileReader must not permanently consume the budget.
        inlinedBytes -= blob.size;
      }
    } catch {
      // Keep the original reference; the player shows its fallback.
    }
  }));
  if (isCancelled()) return content;

  const mapped = (src: string): string | null =>
    isRelativeAssetRef(src) ? (refs.get(normalizeAssetRef(src)) ?? null) : null;

  const rewriteString = (text: string): string =>
    text
      .replace(MARKDOWN_IMAGE, (whole, alt: string, dest: string, tail: string) => {
        const src = dest.startsWith("<") ? dest.slice(1, -1) : dest;
        const uri = mapped(src);
        if (!uri) return whole;
        const newDest = dest.startsWith("<") ? `<${uri}>` : uri;
        return `![${alt}](${newDest}${tail})`;
      })
      .replace(HTML_IMAGE_SRC, (whole, before: string, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
        const src = dq ?? sq ?? bare ?? "";
        const uri = mapped(src);
        if (!uri) return whole;
        const quoted = dq !== undefined ? `"${uri}"` : sq !== undefined ? `'${uri}'` : uri;
        return `${before}${quoted}`;
      });

  const rewrite = (node: any): any => {
    if (typeof node === "string") return rewriteString(node);
    if (Array.isArray(node)) return node.map(rewrite);
    if (node && typeof node === "object") {
      const out: Record<string, any> = {};
      for (const [key, value] of Object.entries(node)) {
        if (IMAGE_FIELDS.has(key) || IMAGE_ARRAY_FIELDS.has(key)) {
          if (typeof value === "string") out[key] = mapped(value) ?? value;
          else if (Array.isArray(value)) out[key] = value.map((v) => (typeof v === "string" ? (mapped(v) ?? v) : rewrite(v)));
          else out[key] = rewrite(value);
        } else {
          out[key] = rewrite(value);
        }
      }
      return out;
    }
    return node;
  };
  return rewrite(content);
}

export interface StudentPreviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Inline body, used by the content editor so unsaved edits can be previewed.
   * Pass `undefined` (not an empty string) when the body should be fetched.
   */
  body?: string | null;
  /** Managed object id — the body is fetched from its pending/draft slot. */
  itemId?: string | null;
  title?: string | null;
  engine?: string | null;
  lang?: string | null;
  /** Category-relative pack folder, used to resolve bare image filenames that
   *  are NOT draft assets (e.g. raw-mode preview of published content). */
  packPath?: string | null;
}

export function StudentPreviewDialog({
  open,
  onOpenChange,
  body,
  itemId,
  title,
  engine,
  lang,
  packPath,
}: StudentPreviewDialogProps) {
  const { t } = useI18n();
  // Same trap as the editor's load effect: `t` changes identity when a lazy
  // dictionary lands, and this effect resets the session - a dictionary
  // arriving mid-preview would restart the student's attempt. Read t
  // through a ref inside the effect; the JSX below still re-renders with
  // the new strings.
  const tRef = React.useRef(t);
  tRef.current = t;
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [session, setSession] = React.useState<SessionData | null>(null);

  // Overlay chrome owned by this dialog — QuizView receives all of its state
  // through props, so these are the only toggles that need local state.
  const [calculatorOpen, setCalculatorOpen] = React.useState(false);
  const [labValuesOpen, setLabValuesOpen] = React.useState(false);
  const [aiAssistantOpen, setAiAssistantOpen] = React.useState(false);
  const [quizSettingsOpen, setQuizSettingsOpen] = React.useState(false);
  const [notesOpen, setNotesOpen] = React.useState(false);
  const [navOpenMobile, setNavOpenMobile] = React.useState(false);

  React.useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setSession(null);
    setError(null);

    const load = async () => {
      setLoading(true);
      // One outer finally: every early return below (fetch failure, empty or
      // oversized body, parse failure) must clear the spinner or the error
      // message stays hidden behind it forever.
      try {
        let raw = body;
        if (raw == null && itemId) {
          try {
            const obj = await adminApi.getContent(itemId);
            raw = obj.body ?? null;
          } catch (err) {
            if (!cancelled) setError(err instanceof Error ? err.message : String(err));
            return;
          }
        }
        if (cancelled) return;
        if (!raw) {
          setError(tRef.current("admin.preview.empty"));
          return;
        }
        if (raw.length > MAX_PREVIEW_CHARS) {
          setError(tRef.current("admin.preview.tooLarge"));
          return;
        }
        try {
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          // Draft skeletons have no `type`; the object's declared content type
          // is authoritative, inferContentType is only the raw-mode fallback.
          const candidate = (parsed.type as string) || engine || inferContentType(parsed) || "quiz";
          const resolved: EngineType = candidate in ENGINE_META ? (candidate as EngineType) : "quiz";
          // Draft assets are private; inline them so the UNMODIFIED student
          // player can render exactly what the admin will publish.
          const adapted = await adaptDraftImages(parsed, itemId ?? null, () => cancelled);
          if (cancelled) return;
          const content = { ...adapted, type: resolved } as AnyContent;
          const sourceNode: ContentTreeNode | undefined = packPath ? {
            uid: itemId ?? "admin-preview",
            title: title ?? tRef.current("admin.preview.title"),
            type: resolved,
            // packPath is a FOLDER. An older caller passed a data-file path,
            // which used to become ".../questions.json/" and 404 every image.
            path: packPath.replace(/\/+$/, "").replace(/\/[^/]+\.(json|md|html|pdf|epub)$/i, "") + "/",
            files: [],
            items: [],
          } : undefined;
          const questions = contentToQuestions(content, itemId ?? "admin-preview", title ?? undefined, sourceNode);
          if (questions.length === 0) {
            setError(tRef.current("admin.preview.noQuestions"));
            return;
          }
          setSession({
            itemId: itemId ?? "admin-preview",
            itemTitle: title || tRef.current("admin.preview.title"),
            packLang: lang ?? undefined,
            engine: resolved as EngineType,
            mode: "tutor",
            questions,
            answers: {},
            multiAnswers: {},
            revealed: {},
            flagged: {},
            current: 0,
            startedAt: Date.now(),
            examTimeRemaining: 0,
            examPaused: false,
            sessionId: `admin-preview-${itemId ?? "draft"}-${Date.now()}`,
            writtenDrafts: {},
            rubricState: {},
            ratings: {},
            strikethroughs: {},
            questionTimes: {},
            highlights: {},
          });
        } catch {
          setError(tRef.current("admin.preview.parseFailed"));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => { cancelled = true; };
  }, [open, body, itemId, title, engine, lang, packPath]);

  const updateSession = React.useCallback((patch: (s: SessionData) => SessionData) => {
    setSession((prev) => (prev ? patch(prev) : prev));
  }, []);

  // The mobile navigator is a portalled sheet — closing the dialog without
  // resetting it leaves the sheet floating over the admin page.
  const closePreview = React.useCallback(() => {
    setNavOpenMobile(false);
    onOpenChange(false);
  }, [onOpenChange]);

  // Pass an explicit activeItem so QuizView keeps the pack's language: dir,
  // choice letters (Latin vs Abjad) and Arabic-specific styling all read it.
  const previewItem = session ? {
    uid: session.itemId,
    title: session.itemTitle,
    type: session.engine,
    path: "",
    files: [],
    items: [],
    lang: session.packLang as ContentTreeNode["lang"],
  } satisfies ContentTreeNode : undefined;

  return (
    <Dialog open={open} onOpenChange={(next) => { if (next) onOpenChange(true); else closePreview(); }}>
      {/* Full-screen like a real student session: QuizView brings its own
          top bar (with the exit control wired to closePreview below), so
          the dialog chrome — header, close X, centred window — is removed
          entirely. Exit paths: the quiz top bar, or Escape (Radix). */}
      <DialogContent
        aria-describedby={undefined}
        showCloseButton={false}
        className="fixed inset-0 top-0 left-0 flex h-[var(--vv-height,100dvh)] max-h-none w-screen max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none border-0 p-0 shadow-none sm:max-w-none"
      >
        <DialogHeader className="sr-only">
          <DialogTitle>{title || t("admin.preview.title")}</DialogTitle>
        </DialogHeader>

        {/* Positioned container: QuizView's root is absolute in preview mode,
            so it fills this area and never paints over the dialog header. */}
        <div className="relative min-h-0 flex-1 overflow-hidden">
          {loading ? (
            <div className="flex h-full items-center justify-center">
              <Loader2 className="size-6 animate-spin text-muted-foreground" />
            </div>
          ) : error ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
              <AlertCircle className="size-8 text-warning" />
              <p className="text-sm font-medium">{t("admin.preview.unavailable")}</p>
              <p className="max-w-sm text-xs text-muted-foreground">{error}</p>
              <Button variant="outline" size="sm" onClick={() => { haptic("selection"); closePreview(); }} className="mt-2">
                {t("common.close")}
              </Button>
            </div>
          ) : session ? (
            <QuizView
              session={session}
              activeItem={previewItem}
              preview
              articleTree={[]}
              calculatorOpen={calculatorOpen}
              labValuesOpen={labValuesOpen}
              aiAssistantOpen={aiAssistantOpen}
              quizSettingsOpen={quizSettingsOpen}
              notesOpen={notesOpen}
              navOpenMobile={navOpenMobile}
              onToggleCalculator={() => setCalculatorOpen((v) => !v)}
              onToggleLabValues={() => setLabValuesOpen((v) => !v)}
              onToggleAiAssistant={() => setAiAssistantOpen((v) => !v)}
              onToggleQuizSettings={() => setQuizSettingsOpen((v) => !v)}
              onCloseQuizSettings={() => setQuizSettingsOpen(false)}
              onToggleNotes={() => setNotesOpen((v) => !v)}
              onNewNote={() => {}}
              onNavMobileChange={setNavOpenMobile}
              onOpenArticle={() => {}}
              onSelect={(idx) => updateSession((s) => {
                const q = s.questions[s.current];
                if (q?.multiple) {
                  const picked = s.multiAnswers?.[s.current] ?? [];
                  const next = picked.includes(idx)
                    ? picked.filter((i) => i !== idx)
                    : picked.length >= (q.maxSelect ?? q.choices.length)
                      ? picked
                      : [...picked, idx].sort((a, b) => a - b);
                  return { ...s, multiAnswers: { ...s.multiAnswers, [s.current]: next } };
                }
                return { ...s, answers: { ...s.answers, [s.current]: idx } };
              })}
              onToggleStrikethrough={(idx) => updateSession((s) => {
                const current = s.strikethroughs[s.current] ?? [];
                return {
                  ...s,
                  strikethroughs: {
                    ...s.strikethroughs,
                    [s.current]: current.includes(idx) ? current.filter((i) => i !== idx) : [...current, idx],
                  },
                };
              })}
              onSubmit={() => updateSession((s) => ({ ...s, revealed: { ...s.revealed, [s.current]: true } }))}
              onWrittenDraftChange={(qid, draft: WrittenDraft) => updateSession((s) => ({
                ...s, writtenDrafts: { ...s.writtenDrafts, [qid]: draft },
              }))}
              onRubricToggle={(qid, idx) => updateSession((s) => {
                const row = s.rubricState[qid] ?? [];
                return { ...s, rubricState: { ...s.rubricState, [qid]: row.map((v, i) => (i === idx ? !v : v)) } };
              })}
              onRate={(qid, rating) => updateSession((s) => ({ ...s, ratings: { ...s.ratings, [qid]: rating } }))}
              onToggleFlag={() => updateSession((s) => ({ ...s, flagged: { ...s.flagged, [s.current]: !s.flagged[s.current] } }))}
              onTogglePause={() => {}}
              onTimeUp={() => {}}
              onPrev={() => updateSession((s) => ({ ...s, current: Math.max(0, s.current - 1) }))}
              onNext={() => {
                // The last item's primary CTA is labelled "End test" — in a
                // preview that means closing the dialog, not clamping.
                if (session && session.current >= session.questions.length - 1) {
                  closePreview();
                  return;
                }
                updateSession((s) => ({ ...s, current: Math.min(s.questions.length - 1, s.current + 1) }));
              }}
              onJumpTo={(i) => updateSession((s) => ({ ...s, current: i }))}
              onRetry={() => updateSession((s) => ({
                ...s, answers: {}, revealed: {}, flagged: {}, current: 0,
              }))}
              onGoHome={() => {}}
              onSaveAndExit={() => closePreview()}
              onFinish={() => closePreview()}
              onExitRequest={() => closePreview()}
              onHighlightAdd={() => {}}
              onHighlightRemove={() => {}}
              onHighlightClearAll={() => {}}
            />
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
