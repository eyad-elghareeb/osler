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
import { AlertCircle, Eye, Loader2 } from "lucide-react";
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
import { inferContentType } from "@/components/osler/admin/content-studio/content-preview";
import { contentToQuestions, type SessionData } from "@/components/osler/qbank/shared";
import type { WrittenDraft } from "@/lib/osler/storage";
import { QuizView } from "@/components/osler/qbank/quiz-view";
import type { EngineType, AnyContent } from "@/lib/osler/types";

const MAX_PREVIEW_CHARS = 500_000;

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
}

export function StudentPreviewDialog({
  open,
  onOpenChange,
  body,
  itemId,
  title,
  engine,
  lang,
}: StudentPreviewDialogProps) {
  const { t } = useI18n();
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
      let raw = body;
      if (raw == null && itemId) {
        setLoading(true);
        try {
          const obj = await adminApi.getContent(itemId);
          raw = obj.body ?? null;
        } catch (err) {
          if (!cancelled) setError(err instanceof Error ? err.message : String(err));
          return;
        } finally {
          if (!cancelled) setLoading(false);
        }
      }
      if (cancelled) return;
      if (!raw) {
        setError(t("admin.preview.empty"));
        return;
      }
      if (raw.length > MAX_PREVIEW_CHARS) {
        setError(t("admin.preview.tooLarge"));
        return;
      }
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        // Draft skeletons have no `type`; the object's declared content type
        // is authoritative, inferContentType is only the raw-mode fallback.
        const resolved = (parsed.type as string) || engine || inferContentType(parsed) || "quiz";
        const content = { ...parsed, type: resolved } as AnyContent;
        const questions = contentToQuestions(content, itemId ?? "admin-preview", title ?? undefined);
        if (questions.length === 0) {
          setError(t("admin.preview.noQuestions"));
          return;
        }
        setSession({
          itemId: itemId ?? "admin-preview",
          itemTitle: title || t("admin.preview.title"),
          packLang: lang ?? undefined,
          engine: resolved as EngineType,
          mode: "tutor",
          questions,
          answers: {},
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
        setError(t("admin.preview.parseFailed"));
      }
    };
    void load();
    return () => { cancelled = true; };
  }, [open, body, itemId, title, engine, lang, t]);

  const updateSession = React.useCallback((patch: (s: SessionData) => SessionData) => {
    setSession((prev) => (prev ? patch(prev) : prev));
  }, []);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[88dvh] max-w-6xl flex-col gap-0 overflow-hidden p-0 safe-screen">
        <DialogHeader className="shrink-0 border-b border-border px-4 py-3 safe-pt">
          <DialogTitle className="flex items-center gap-2 text-sm font-semibold">
            <Eye className="size-4 text-primary" />
            <span className="min-w-0 truncate">{title || t("admin.preview.title")}</span>
          </DialogTitle>
          <p className="text-xs text-muted-foreground">{t("admin.preview.hint")}</p>
        </DialogHeader>

        <div className="min-h-0 flex-1">
          {loading ? (
            <div className="flex h-full items-center justify-center">
              <Loader2 className="size-6 animate-spin text-muted-foreground" />
            </div>
          ) : error ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
              <AlertCircle className="size-8 text-warning" />
              <p className="text-sm font-medium">{t("admin.preview.unavailable")}</p>
              <p className="max-w-sm text-xs text-muted-foreground">{error}</p>
              <Button variant="outline" size="sm" onClick={() => onOpenChange(false)} className="mt-2">
                {t("common.close")}
              </Button>
            </div>
          ) : session ? (
            <QuizView
              session={session}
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
              onToggleNotes={() => setNotesOpen((v) => !v)}
              onNewNote={() => {}}
              onNavMobileChange={setNavOpenMobile}
              onOpenArticle={() => {}}
              onSelect={(idx) => updateSession((s) => ({ ...s, answers: { ...s.answers, [s.current]: idx } }))}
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
              onNext={() => updateSession((s) => ({ ...s, current: Math.min(s.questions.length - 1, s.current + 1) }))}
              onJumpTo={(i) => updateSession((s) => ({ ...s, current: i }))}
              onRetry={() => updateSession((s) => ({
                ...s, answers: {}, revealed: {}, flagged: {}, current: 0,
              }))}
              onGoHome={() => {}}
              onSaveAndExit={() => onOpenChange(false)}
              onFinish={() => {}}
              onExitRequest={() => onOpenChange(false)}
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
