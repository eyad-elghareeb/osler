"use client";

import * as React from "react";
import { ArrowRight, CheckCheck, FilePenLine } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { useOslerRouter } from "@/lib/osler/navigation";
import { haptic } from "@/lib/osler/native";
import { FadeIn } from "@/components/osler/motion-primitives";
import type { StringKey } from "@/lib/osler/i18n";
import type { ContentEditAlert } from "@/lib/osler/notifications";
import { markContentEditNotificationsRead } from "@/lib/osler/notifications";
import { OPEN_CONTENT_CHANGES_EVENT, type ContentEditField } from "@/lib/osler/content-edits";

/** Partial on purpose: the server's field set can grow, and an unknown field
 *  must render a generic label rather than a missing-translation key. */
const FIELD_KEY: Partial<Record<string, StringKey>> = {
  stem: "contentChange.field.stem",
  context: "contentChange.field.context",
  choices: "contentChange.field.choices",
  correct: "contentChange.field.correct",
  explanation: "contentChange.field.explanation",
  modelAnswer: "contentChange.field.modelAnswer",
  rubric: "contentChange.field.rubric",
};

const FALLBACK_FIELD_KEY: StringKey = "contentChange.field.other";

/** Render cap, matching the stored payload cap (MAX_STORED_ALERT_QUESTIONS).
 *  The slice is a safety net for an alert written by an older build. */
const MAX_RENDERED_QUESTIONS = 12;

/** Questions this popup will actually show, and how many the student's alert
 *  covers beyond them. Derived together so the "+N more" line can never
 *  miscount against the render cap — `questions` is the stored (already
 *  capped) slice, `matchTotal` is the true number of their affected answers. */
function visibleQuestions(alert: ContentEditAlert | null): {
  shown: ContentEditAlert["questions"];
  hidden: number;
} {
  const stored = alert?.questions ?? [];
  const shown = stored.slice(0, MAX_RENDERED_QUESTIONS);
  return { shown, hidden: Math.max(0, (alert?.matchTotal ?? 0) - shown.length) };
}

/**
 * Global "what changed" popup for a publish-time content edit. Mounted once
 * in the app shell and driven by a window event, so both the toast action and
 * the notification row can open it without sharing state. The before → after
 * payload is self-contained, so it renders with no further network calls.
 */
export function ContentChangeDialog() {
  const { t } = useI18n();
  const { navigate } = useOslerRouter();
  const [alert, setAlert] = React.useState<ContentEditAlert | null>(null);
  const [open, setOpen] = React.useState(false);
  const { shown, hidden } = visibleQuestions(alert);

  React.useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<ContentEditAlert>).detail;
      if (!detail) return;
      setAlert(detail);
      setOpen(true);
    };
    window.addEventListener(OPEN_CONTENT_CHANGES_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_CONTENT_CHANGES_EVENT, onOpen);
  }, []);

  const openPack = () => {
    if (!alert) return;
    haptic("selection");
    setOpen(false);
    switch (alert.category) {
      case "library":
        navigate("library", { uid: alert.packUid });
        break;
      case "flashcard":
        navigate("flashcards", { uid: alert.packUid });
        break;
      case "osce":
        navigate("osce", { uid: alert.packUid });
        break;
      case "videos":
      case "video":
        navigate("videos");
        break;
      default:
        navigate("qbank", { uid: alert.packUid });
    }
  };

  const reviewed = () => {
    haptic("success");
    setOpen(false);
    // Reading the diffs IS the acknowledgement: the alert is done, so a later
    // visit to the notification centre should not still flag it unread.
    if (alert) void markContentEditNotificationsRead(alert.packUid).catch(() => {});
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="flex max-h-[85dvh] max-w-2xl flex-col overflow-hidden p-0">
        <DialogHeader className="border-b border-border bg-card/60 px-4 pb-3.5 pt-[calc(1.5rem+var(--osler-top-inset,0px))] pe-12 text-start backdrop-blur-md sm:px-5">
          <div className="flex items-center gap-3">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-primary/20 bg-primary-soft">
              <FilePenLine className="size-4 text-primary" />
            </span>
            <div className="min-w-0 flex-1">
              <DialogTitle className="text-base font-semibold tracking-tight">
                {t("contentChange.title")}
              </DialogTitle>
              <DialogDescription className="mt-0.5 truncate text-xs text-muted-foreground">
                {t("contentChange.subtitle", {
                  pack: alert?.packTitle ?? "",
                  // The student's own answers, not the pack's total edits: this
                  // popup is about what changed in answers *they* gave.
                  count: alert?.matchTotal ?? shown.length,
                })}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="osler-scroll-y min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-5 sm:px-5">
          {shown.map((question, index) => (
            <FadeIn key={question.qid} y={4} delay={Math.min(index, 6) * 0.03}>
              <section className="rounded-xl border border-border bg-card p-4 sm:p-5">
                <div className="mb-2.5 flex items-start gap-2.5">
                  <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md bg-muted text-[11px] font-semibold tabular-nums text-muted-foreground">
                    {index + 1}
                  </span>
                  <p className="min-w-0 flex-1 text-sm font-medium leading-snug text-foreground" dir="auto">
                    {question.stem || t("contentChange.unknownQuestion")}
                  </p>
                </div>
                {question.changes.length === 0 ? (
                  // Marker entry: the server listed the id but not the diff
                  // (a very large edit), so hedge rather than claim a change
                  // we cannot show.
                  <p className="text-xs text-muted-foreground">{t("contentChange.noDetail")}</p>
                ) : (
                  <div className="space-y-2.5">
                    {question.changes.map((change, changeIndex) => (
                      <div key={`${change.field}-${changeIndex}`}>
                        <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                          {t(FIELD_KEY[change.field] ?? FALLBACK_FIELD_KEY)}
                        </div>
                        <div className="grid gap-2.5 sm:grid-cols-2">
                          <div className="rounded-lg border border-destructive/20 bg-destructive-soft px-3 py-2.5">
                            <div className="mb-1 text-[11px] font-semibold text-destructive">
                              <span aria-hidden className="me-1">−</span>
                              {t("contentChange.before")}
                            </div>
                            <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground" dir="auto">
                              {change.before || "—"}
                            </p>
                          </div>
                          <div className="rounded-lg border border-success/20 bg-success-soft px-3 py-2.5">
                            <div className="mb-1 text-[11px] font-semibold text-success">
                              <span aria-hidden className="me-1">+</span>
                              {t("contentChange.after")}
                            </div>
                            <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground" dir="auto">
                              {change.after || "—"}
                            </p>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </FadeIn>
          ))}
          {hidden > 0 && (
            <p className="px-1 text-xs text-muted-foreground">
              {t("contentChange.moreQuestions", { count: hidden })}
            </p>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border bg-card/60 px-4 pb-[calc(1.5rem+env(safe-area-inset-bottom,0px))] pt-3.5 backdrop-blur-md sm:px-5">
          <Button variant="outline" size="sm" onClick={openPack} className="shrink-0">
            <span>{t("contentChange.openPack")}</span>
            <ArrowRight className="ms-1.5 size-3.5 rtl-flip-x" />
          </Button>
          <Button size="sm" onClick={reviewed} className="shrink-0">
            <CheckCheck className="me-1.5 size-3.5" />
            <span>{t("contentChange.markReviewed")}</span>
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
