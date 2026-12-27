"use client";

import * as React from "react";
import {
  ArrowRight,
  Bell,
  BellOff,
  BookOpenText,
  CheckCheck,
  CheckCircle2,
  ClipboardList,
  Clock,
  FileBadge,
  FilePenLine,
  Layers,
  LifeBuoy,
  Megaphone,
  PlayCircle,
  RefreshCw,
  Sparkles,
  Stethoscope,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { useI18n } from "@/components/osler/i18n-provider";
import { useOslerRouter, type OslerRouteParams } from "@/lib/osler/navigation";
import type { OslerView } from "@/components/osler/app-shell";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import { EmptyState } from "@/components/osler/ui-primitives";
import { useNotifications } from "@/hooks/use-notifications";
import { OPEN_SUPPORT_THREAD_EVENT, TICKET_STATUS_I18N } from "@/lib/osler/support";
import { getEngineMeta } from "@/lib/osler/content";
import type { EngineType } from "@/lib/osler/types";
import type { StringKey } from "@/lib/osler/i18n";
import { isContentMuted, setContentMuted } from "@/lib/osler/notifications";
import { OPEN_CONTENT_CHANGES_EVENT } from "@/lib/osler/content-edits";
import type { ContentPackRef, OslerNotification } from "@/lib/osler/notifications";
import { dateLocale, type UiLang } from "@/lib/osler/i18n";
import { formatPercent } from "@/lib/number-format";

const STATUS_BADGE_CLASS: Record<string, string> = {
  open: "bg-warning-soft text-warning border-warning/30",
  in_progress: "bg-info-soft text-info border-info/30",
  resolved: "bg-success-soft text-success border-success/30",
};

function formatDate(ts: number, lang: UiLang): string {
  return new Date(ts).toLocaleString(dateLocale(lang), { dateStyle: "medium", timeStyle: "short" });
}

const KIND_ICON = {
  content: Sparkles,
  ticket: LifeBuoy,
  announcement: Megaphone,
  exam: FileBadge,
  "content-edit": FilePenLine,
} as const;

/* ── Studio (hub) labels for "where does this live" ─────────────────────
 * quiz/bank/written/mixed all study in QBank (one shared manifest folder),
 * so alert wording speaks per studio, not per engine. Colors come from
 * getEngineMeta via the live engine ids — mirrors how tour-step.tsx pairs
 * engines with icons. */

const STUDIO_OF_ENGINE: Record<string, string> = {
  quiz: "qbank",
  bank: "qbank",
  written: "qbank",
  mixed: "qbank",
  video: "videos",
};

const STUDIO_META_TYPE: Record<string, EngineType> = {
  qbank: "quiz",
  videos: "video",
};

const STUDIO_ICONS: Record<string, LucideIcon> = {
  qbank: ClipboardList,
  flashcard: Layers,
  library: BookOpenText,
  osce: Stethoscope,
  videos: PlayCircle,
};

const STUDIO_LABEL_KEY: Record<string, StringKey> = {
  qbank: "nav.qbank",
  flashcard: "nav.flashcards",
  library: "nav.library",
  osce: "nav.osce",
  videos: "nav.videos",
};

const STUDIO_ORDER = ["qbank", "flashcard", "library", "osce", "videos"];

/** Where a new pack landed: quiz/bank/written/mixed packs open in QBank
 *  with the pack uid, everything else in its own hub. Videos have no
 *  per-pack route (the route matches the video resource id), so they
 *  land on the hub. */
function packTarget(pack: ContentPackRef): { view: OslerView; params?: OslerRouteParams } {
  switch (pack.engine) {
    case "library":
      // A roster ref's uid is a manifest leaf uid, not an article file path.
      // Let the hub resolve the pack to its first article via ?uid=.
      return { view: "library", params: { uid: pack.uid } };
    case "flashcard":
      return { view: "flashcards", params: { uid: pack.uid } };
    case "osce":
      return { view: "osce", params: { uid: pack.uid } };
    // Roster refs carry the category folder ("videos"); legacy alerts
    // carry the engine id ("video"). Both land on the hub.
    case "videos":
    case "video":
      return { view: "videos" };
    default:
      return { view: "qbank", params: { uid: pack.uid } };
  }
}

/**
 * Notification center dialog — opened from the profile-photo menu. Ticket
 * rows deep-link into Settings → Support and ask it to open the thread
 * (support-section listens for `osler-open-support-thread`).
 */
export function NotificationsPanel({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t, lang } = useI18n();
  const { navigate } = useOslerRouter();
  const { items, readFailed, markRead, markAllRead, markThreadRead, dismiss, reload } = useNotifications();
  const [muted, setMuted] = React.useState(false);

  // The badge and the panel hold separate hook state — re-read the store on
  // every open so the panel never shows a stale list.
  React.useEffect(() => {
    if (open) {
      reload();
      isContentMuted().then(setMuted);
    }
  }, [open, reload]);

  const unread = items.filter((n) => !n.readAt).length;

  const openTicket = (n: OslerNotification) => {
    haptic("light");
    markRead(n.id);
    const threadId = n.link?.threadId ?? n.ticketId;
    if (threadId) {
      markThreadRead(threadId);
      window.dispatchEvent(new CustomEvent(OPEN_SUPPORT_THREAD_EVENT, { detail: { threadId } }));
    }
    onOpenChange(false);
    navigate("settings", { section: "support", thread: threadId });
    if (threadId) {
      // The support section mounts async (code-split chunk) — retry a few
      // times so the deep-link lands even on a cold chunk load.
      let attempts = 0;
      const timer = window.setInterval(() => {
        attempts += 1;
        window.dispatchEvent(new CustomEvent(OPEN_SUPPORT_THREAD_EVENT, { detail: { threadId } }));
        if (attempts >= 10) window.clearInterval(timer);
      }, 300);
    }
  };

  const openPack = (n: OslerNotification, pack: ContentPackRef) => {
    markRead(n.id);
    onOpenChange(false);
    const { view, params } = packTarget(pack);
    navigate(view, params);
  };

  const openExam = (n: OslerNotification) => {
    haptic("light");
    markRead(n.id);
    onOpenChange(false);
    const exam = n.link?.exam;
    if (exam) {
      navigate("qbank", { tab: "exams", exam: exam.examId, attempt: exam.attemptId });
    } else {
      navigate("qbank", { tab: "exams" });
    }
  };

  const openContentEdit = (n: OslerNotification) => {
    haptic("light");
    markRead(n.id);
    onOpenChange(false);
    if (n.contentEdit) {
      const detail = n.contentEdit;
      // Let this dialog finish closing before the next one mounts: two Radix
      // FocusScopes flipping in the same commit can make the closing panel
      // restore focus onto its trigger and steal it from the popup.
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent(OPEN_CONTENT_CHANGES_EVENT, { detail }));
      }, 0);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md max-h-[85dvh] flex flex-col p-0 overflow-hidden">
        {/* pe-12 clears the DialogContent close button (absolute top-4 end-4)
            so "Mark all read" never slides underneath it. */}
        <DialogHeader className="px-4 pt-4 pb-2 pe-12 text-start">
          <div className="flex items-center gap-2">
            <span className="size-8 rounded-lg bg-primary-soft border border-primary/20 flex items-center justify-center shrink-0">
              <Bell className="size-4 text-primary" />
            </span>
            <div className="min-w-0 flex-1">
              <DialogTitle>{t("notif.title")}</DialogTitle>
              <DialogDescription className="sr-only">{t("notif.desc")}</DialogDescription>
            </div>
            {unread > 0 && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  haptic("success");
                  markAllRead();
                }}
                className="shrink-0"
              >
                <CheckCheck className="size-4" />
                {t("notif.markAllRead")}
              </Button>
            )}
          </div>
        </DialogHeader>

        {/* Per-device mute for new-content alerts. Independent of the
            instance-wide admin gate: the admin decides what broadcasts,
            this decides what THIS device surfaces. The roster keeps
            indexing while muted, so unmuting never floods a backlog. */}
        <div className="mx-4 mb-1 flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2">
          <BellOff className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 text-xs text-muted-foreground">{t("notif.contentMute")}</span>
          <Switch
            checked={muted}
            onCheckedChange={(v) => {
              haptic("selection");
              setMuted(v);
              setContentMuted(v);
            }}
            aria-label={t("notif.contentMute")}
          />
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-3 pb-4">
          {readFailed ? (
            <div role="alert" className="px-3 py-8 text-center">
              <p className="text-sm font-medium text-destructive">{t("notif.readFailed")}</p>
              <p className="mt-1 text-xs text-muted-foreground">{t("notif.readFailedDesc")}</p>
              <Button size="sm" variant="outline" className="mt-3 h-7 gap-1.5 text-xs" onClick={() => reload()}>
                <RefreshCw className="size-3" /> {t("notif.retry")}
              </Button>
            </div>
          ) : items.length === 0 ? (
            <EmptyState
              icon={Bell}
              title={t("notif.empty")}
              description={t("notif.emptyDesc")}
            />
          ) : (
            <ul className="space-y-2">
              {items.map((n) => (
                <NotificationRow
                  key={n.id}
                  item={n}
                  lang={lang}
                  onOpen={() => {
                    if (n.kind === "ticket") openTicket(n);
                    else if (n.kind === "exam") openExam(n);
                    else if (n.kind === "content-edit") openContentEdit(n);
                    else {
                      haptic("light");
                      markRead(n.id);
                    }
                  }}
                  onOpenPack={(pack) => openPack(n, pack)}
                  onDismiss={() => {
                    haptic("light");
                    dismiss(n.id);
                  }}
                />
              ))}
            </ul>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function NotificationRow({
  item,
  lang,
  onOpen,
  onOpenPack,
  onDismiss,
}: {
  item: OslerNotification;
  lang: UiLang;
  onOpen: () => void;
  onOpenPack: (pack: ContentPackRef) => void;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  const isTicket = item.kind === "ticket";
  const isContentEdit = item.kind === "content-edit";
  const isResolved = isTicket && item.ticketStatus === "resolved";
  const isInProgress = isTicket && item.ticketStatus === "in_progress";
  // New-content alerts name the packs that landed (older alerts predate
  // the refs and fall back to the generic body).
  const contentPacks = item.kind === "content" ? (item.contentPacks ?? []) : [];
  const contentExtra = Math.max(0, (item.contentTotal ?? contentPacks.length) - contentPacks.length);
  const hubChips = item.contentEngines
    ? [...new Set(item.contentEngines)]
        .map((e) => STUDIO_OF_ENGINE[e] ?? e)
        .filter((s) => s in STUDIO_LABEL_KEY)
        .sort((a, b) => STUDIO_ORDER.indexOf(a) - STUDIO_ORDER.indexOf(b))
    : [];
  const multiHub = hubChips.length > 1;

  const Icon = isResolved
    ? CheckCircle2
    : isInProgress
      ? Clock
      : KIND_ICON[item.kind];

  const iconClass = isResolved
    ? "bg-success-soft text-success border border-success/20"
    : isInProgress
      ? "bg-info-soft text-info border border-info/20"
      : "bg-muted text-muted-foreground";

  const title =
    item.kind === "content-edit"
      ? t("notif.contentEditTitle")
      : item.kind === "content"
      ? t("notif.contentTitle")
      : item.kind === "exam"
        ? t("notif.examTitle")
        : lang === "ar" && item.titleAr
          ? item.titleAr
          : item.title
            ? item.title
            : isTicket
              ? isResolved
                ? item.ticketSubject
                  ? t("notif.ticketResolvedTitleWithSubject", { subject: item.ticketSubject })
                  : t("notif.ticketResolvedTitle")
                : isInProgress
                  ? item.ticketSubject
                    ? t("notif.ticketInProgressTitleWithSubject", { subject: item.ticketSubject })
                    : t("notif.ticketInProgressTitle")
                  : item.ticketSubject
                    ? t("notif.ticketUpdatedTitleWithSubject", { subject: item.ticketSubject })
                    : t("notif.ticketUpdatedTitle")
              : "";

  const body =
    item.kind === "content-edit"
      ? t("notif.contentEditBody", {
          // Their own affected answers — matches the popup's count.
          count: item.contentEdit?.matchTotal ?? item.contentEdit?.questions.length ?? 0,
          pack: item.contentEdit?.packTitle ?? "",
        })
      : item.kind === "content"
      ? // The pack rows below carry the payload; a sentence would only
        // repeat the title ("New content available") back to the reader.
        // The generic one-liner just covers legacy alerts without refs.
        contentPacks.length > 0
        ? ""
        : t("notif.contentBody")
      : item.kind === "exam"
        ? t("notif.examBody", {
            exam: item.examTitle ?? item.title ?? "",
            score: item.examScorePercent != null ? formatPercent(lang, Math.round(item.examScorePercent * 10) / 10) : "—",
          })
        : lang === "ar" && item.bodyAr
          ? item.bodyAr
          : item.body
            ? item.body
            : isTicket
              ? isResolved
                ? t("notif.ticketResolvedBody")
                : isInProgress
                  ? t("notif.ticketInProgressBody")
                  : t("notif.ticketUpdatedBody")
              : "";

  return (
    <li
      className={cn(
        "group relative flex rounded-xl border p-3 text-start transition-colors",
        contentPacks.length > 0 ? "flex-col gap-1" : "items-start gap-3",
        !item.readAt
          ? "border-primary/30 bg-primary/[0.04] hover:bg-primary/[0.07]"
          : "border-border bg-card hover:border-primary/40",
      )}
    >
      <div className="flex items-start gap-3">
        <button
          onClick={onOpen}
          className="flex min-w-0 flex-1 items-start gap-3 text-start rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          aria-label={title}
        >
          <span className={cn("size-8 rounded-lg flex items-center justify-center shrink-0", iconClass)}>
            <Icon className="size-4" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-semibold truncate">{title}</span>
              {item.ticketStatus && (
                <Badge variant="outline" className={cn("text-2xs px-1.5 py-0 h-4 font-normal", STATUS_BADGE_CLASS[item.ticketStatus])}>
                  {t(TICKET_STATUS_I18N[item.ticketStatus])}
                </Badge>
              )}
              {item.targetUsername && (
                <Badge variant="outline" className="text-2xs px-1.5 py-0 h-4 font-normal bg-info-soft text-info border-info/30">
                  {t("notif.justForYou")}
                </Badge>
              )}
              {!item.readAt && <span className="size-2 rounded-full bg-primary shrink-0" aria-hidden />}
            </span>
            {hubChips.length > 0 && (
              <span className="mt-1 flex flex-wrap items-center gap-1.5">
                {hubChips.map((studio) => {
                  const meta = getEngineMeta((STUDIO_META_TYPE[studio] ?? studio) as EngineType);
                  const StudioIcon = STUDIO_ICONS[studio];
                  return (
                    <span
                      key={studio}
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs font-medium text-foreground"
                      style={{
                        background: `color-mix(in oklch, ${meta.color} 15%, transparent)`,
                      }}
                    >
                      <StudioIcon className="size-3" style={{ color: meta.color }} />
                      {t(STUDIO_LABEL_KEY[studio])}
                    </span>
                  );
                })}
              </span>
            )}
            {body ? (
              <span className="mt-0.5 block text-sm text-muted-foreground whitespace-pre-wrap break-words">
                {body}
              </span>
            ) : null}
            <span className="mt-1 flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
              <span>{formatDate(item.createdAt, lang)}</span>
              {isTicket && (
                <span className="inline-flex items-center gap-0.5 font-medium text-primary">
                  <span>{t("notif.viewInSettings")}</span>
                  <ArrowRight className="size-3 rtl-flip-x" />
                </span>
              )}
              {isContentEdit && (
                <span className="inline-flex items-center gap-0.5 font-medium text-primary">
                  <span>{t("contentChange.viewChanges")}</span>
                  <ArrowRight className="size-3 rtl-flip-x" />
                </span>
              )}
            </span>
          </span>
        </button>
        <Button
          variant="ghost"
          size="iconSm"
          onClick={onDismiss}
          aria-label={t("notif.dismiss")}
          title={t("notif.dismiss")}
          className="shrink-0 text-muted-foreground hover:text-destructive"
        >
          <X className="size-3.5" />
        </Button>
      </div>
      {/* Where the new packs landed — each entry deep-links into its hub
          and, when it has one, names the folder it sits in. */}
      {contentPacks.length > 0 && (
        <ul className="ms-11 flex flex-col gap-0.5">
          {contentPacks.map((pack) => {
            const studio = STUDIO_OF_ENGINE[pack.engine] ?? pack.engine;
            const meta = getEngineMeta((STUDIO_META_TYPE[studio] ?? studio) as EngineType);
            const PackIcon = STUDIO_ICONS[studio] ?? ArrowRight;
            return (
              <li key={`${pack.engine}:${pack.uid}`}>
                <button
                  onClick={() => onOpenPack(pack)}
                  title={t("notif.openPack")}
                  aria-label={`${t("notif.openPack")}: ${pack.title}`}
                  className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-start text-[13px] font-medium text-foreground hover:bg-muted transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                >
                  <span
                    className="size-5 rounded-md flex items-center justify-center shrink-0"
                    style={{
                      background: `color-mix(in oklch, ${meta.color} 15%, transparent)`,
                      color: meta.color,
                    }}
                  >
                    <PackIcon className="size-3" />
                  </span>
                  <span className="min-w-0 flex-1 truncate">{pack.title}</span>
                  {pack.folder ? (
                    <span className="shrink-0 text-xs font-normal text-muted-foreground" dir="auto">
                      {pack.folder}
                    </span>
                  ) : multiHub ? (
                    <span className="shrink-0 text-xs font-normal text-muted-foreground">
                      {t(STUDIO_LABEL_KEY[studio])}
                    </span>
                  ) : null}
                </button>
              </li>
            );
          })}
          {contentExtra > 0 && (
            <li className="px-2 py-0.5 text-xs text-muted-foreground tabular-nums">
              {t("notif.contentMore", { n: contentExtra })}
            </li>
          )}
        </ul>
      )}
    </li>
  );
}
