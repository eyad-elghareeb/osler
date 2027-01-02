"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { AnimatePresence, m as Motion } from "framer-motion";
import { disclosureVariants } from "@/lib/osler/motion";
import {
  BookOpen,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  ClipboardList,
  Layers,
  LifeBuoy,
  Loader2,
  Pencil,
  Save,
  Settings2,
  Ticket,
  Trash2,
} from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useI18n } from "@/components/osler/i18n-provider";
import { EmptyState, LoadingState } from "@/components/osler/ui-primitives";
import { FlashcardCardPreview } from "@/components/osler/flashcard-card-preview";
import { resolveImageForPreview } from "@/components/osler/admin/editors/image-upload";
import type { CardAssetBase } from "@/lib/osler/flashcard-render";
import { renderRichText } from "@/lib/osler/richtext";
import type { Flashcard } from "@/lib/osler/types";
import { choiceLetter, dateLocale, type StringKey, type UiLang } from "@/lib/osler/i18n";
import { cn } from "@/lib/utils";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import {
  adminApi,
  errText,
  type AdminSupportTicket,
  type TicketStatusFilter,
  type TicketSort,
} from "@/components/osler/admin/admin-api";
import { AdminApiError } from "@/components/osler/admin/admin-api/transport";
import { useAdminSettings } from "@/components/osler/admin/admin-settings-context";
import { OptInBlock, useAutoPrime } from "@/components/osler/admin/opt-in-data";
import { TICKET_CATEGORY_I18N, TICKET_STATUS_I18N } from "@/lib/osler/support";
import { loadNodeByUid } from "@/lib/osler/content";
import { sourceCardId } from "@/lib/osler/flashcard-card";

const SOURCE_ICON = {
  qbank: ClipboardList,
  library: BookOpen,
  settings: Settings2,
  flashcard: Layers,
};
const STATUS_BADGE_CLASS: Record<AdminSupportTicket["status"], string> = {
  open: "bg-warning-soft text-warning border-warning/30",
  in_progress: "bg-info-soft text-info border-info/30",
  resolved: "bg-success-soft text-success border-success/30",
};
const ROLE_I18N: Record<string, StringKey> = {
  student: "admin.users.roles.student",
  content_admin: "admin.users.roles.content_admin",
  admin: "admin.users.roles.admin",
};

function formatDate(ts: number, lang: UiLang): string {
  return new Date(ts).toLocaleString(dateLocale(lang), { dateStyle: "medium", timeStyle: "short" });
}

/** Scroll container with a bottom fade hint while content overflows it — so
 *  a long stem or card reads as scrollable on touch (where there is no
 *  scrollbar) instead of truncated. The fade cross-fades (opacity only,
 *  150ms) and never intercepts pointer input; the global thin-scrollbar
 *  recipe in `globals.css` already styles the bar itself. A `ResizeObserver`
 *  re-checks when late content (images) changes the overflow. */
function FadeScroll({ children }: { children: ReactNode }) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [showFade, setShowFade] = useState(false);
  const updateFade = useCallback(() => {
    const el = scrollRef.current;
    setShowFade(!!el && el.scrollHeight - el.scrollTop - el.clientHeight > 8);
  }, []);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    updateFade();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updateFade) : null;
    ro?.observe(el);
    window.addEventListener("resize", updateFade);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", updateFade);
    };
  }, [updateFade]);
  return (
    <div className="relative">
      <div ref={scrollRef} onScroll={updateFade} className="grid gap-2 max-h-64 overflow-y-auto rounded-md pe-1">
        {children}
      </div>
      <div
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-x-0 bottom-0 h-6 rounded-b-md bg-gradient-to-t from-muted/70 to-transparent transition-opacity duration-150",
          showFade ? "opacity-100" : "opacity-0",
        )}
      />
    </div>
  );
}

/** The full card a flashcard report attached, rendered exactly as the reporter
 *  saw it — including the deletion they were answering and the images they were
 *  looking at. The flashcard counterpart of `ReportedQuestion`: without it a card
 *  report is the one ticket an admin can only act on by opening the pack.
 *
 *  Images resolve against the reported pack's real R2 base (a managed object's
 *  draft assets, or the raw pack key), resolved once by `resolveReportedTarget`.
 *  Before that lands — and if it never does — the images are dropped rather than
 *  rendered against a URL that does not exist. */
function ReportedCard({
  card,
  assetBase,
}: {
  card: NonNullable<AdminSupportTicket["context"]>["card"];
  assetBase?: CardAssetBase;
}) {
  const { t } = useI18n();
  if (!card || !(card.front || card.back || card.text || card.extra)) return null;
  const base: CardAssetBase = assetBase ?? { resolveAsset: () => null };
  return (
    <div className="rounded-lg border border-border bg-muted/40 p-3 grid gap-2">
      <div className="text-xs font-semibold text-muted-foreground">{t("admin.tickets.card")}</div>
      <FadeScroll>
        <FlashcardCardPreview
          card={{
            id: card.id ?? "",
            type: card.type as Flashcard["type"],
            front: card.front,
            back: card.back,
            text: card.text,
            extra: card.extra,
          }}
          base={base}
          clozeIdx={card.clozeIdx ?? null}
          reveal={false}
        />
      </FadeScroll>
    </div>
  );
}

/** The full question a QBank report attached (same payload the AI assistant
 *  sees): stem, choices with correct/user marks, and the explanation.
 *
 *  Stem, choices and explanation render through `renderRichText` — the same
 *  safe markdown subset the student session paints — inside `osler-prose`
 *  (AGENTS: the one rich-text system, never a fourth). Images resolve
 *  against the reported pack's real base via `assetBase`; without one they
 *  are dropped rather than pointed at a URL that does not exist. */
function ReportedQuestion({ question, assetBase }: {
  question: NonNullable<AdminSupportTicket["context"]>["question"];
  assetBase?: CardAssetBase;
}) {
  const { t } = useI18n();
  // Explanations stay collapsed until the admin asks for them — they are
  // reference text, and an open one doubles the modal's height.
  const [showExplanation, setShowExplanation] = useState(false);
  const explanationId = `ticket-explanation-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const rich = useCallback(
    (text: string) =>
      renderRichText(text ?? "", "qbank", "", {
        resolveAsset: assetBase?.resolveAsset ?? (() => null),
      }),
    [assetBase],
  );
  if (!question?.stem) return null;
  return (
    <div className="rounded-lg border border-border bg-muted/40 p-3 grid gap-2">
      <div className="text-xs font-semibold text-muted-foreground">{t("admin.tickets.question")}</div>
      {/* Stem + choices scroll inside their own container so one long
          question cannot stretch the whole triage modal. */}
      <FadeScroll>
        {/* HTML comes from `renderRichText`, which escapes authored text first
            and scheme-checks every image src. */}
        <div
          className="osler-prose text-sm break-words"
          dangerouslySetInnerHTML={{ __html: rich(question.stem) }}
        />
        {!!question.choices?.length && (
          <ul className="grid gap-1">
            {question.choices.map((choice, i) => {
              const isCorrect = question.correct === i;
              const isSelected = question.selected === i;
              return (
                <li
                  key={i}
                  className={cn(
                    "flex items-start gap-1.5 rounded-md px-2 py-1 text-sm",
                    isCorrect && "bg-success-soft text-success",
                    isSelected && !isCorrect && "bg-warning-soft text-warning",
                    !isCorrect && !isSelected && "text-muted-foreground",
                  )}
                >
                  <span className="font-mono text-xs mt-0.5 shrink-0">{choiceLetter(i, question.lang)}.</span>
                  <span
                    className="osler-prose min-w-0 flex-1 break-words"
                    dangerouslySetInnerHTML={{ __html: rich(choice) }}
                  />
                  {isCorrect && <span className="ms-auto shrink-0 text-2xs font-medium">{t("admin.tickets.correct")}</span>}
                  {isSelected && <span className="ms-auto shrink-0 text-2xs font-medium">{t("support.contextAnswer")}</span>}
                </li>
              );
            })}
          </ul>
        )}
      </FadeScroll>
      {question.explanation && (
        <div className="border-t border-border pt-2">
          <button
            type="button"
            onClick={() => { haptic("selection"); setShowExplanation((v) => !v); }}
            aria-expanded={showExplanation}
            aria-controls={showExplanation ? explanationId : undefined}
            className="flex w-full items-center gap-1.5 text-xs font-semibold text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded-md"
          >
            <span>{t("admin.tickets.explanation")}</span>
            <ChevronDown className={cn("size-3.5 transition-transform", showExplanation && "rotate-180")} />
          </button>
          <AnimatePresence initial={false}>
            {showExplanation && (
              <Motion.div
                key="explanation"
                id={explanationId}
                variants={disclosureVariants}
                initial="hidden"
                animate="visible"
                exit="exit"
                className="overflow-hidden"
              >
                <div
                  className="osler-prose text-xs text-muted-foreground break-words pt-1"
                  dangerouslySetInnerHTML={{ __html: rich(question.explanation) }}
                />
              </Motion.div>
            )}
          </AnimatePresence>
        </div>
      )}
    </div>
  );
}

/** Compact list row — opens the triage modal on click. */
function TicketRow({ ticket, threadCount, onOpen }: {
  ticket: AdminSupportTicket;
  /** Same-page messages sharing this ticket's thread (root + follow-ups). */
  threadCount: number;
  onOpen: (ticket: AdminSupportTicket) => void;
}) {
  const { t, lang } = useI18n();
  const SourceIcon = SOURCE_ICON[ticket.source] ?? Settings2;
  return (
    <button
      onClick={() => { haptic("light"); onOpen(ticket); }}
      aria-label={`${t("admin.tickets.open")}: ${ticket.subject}`}
      title={ticket.subject}
      className="group w-full flex items-center gap-3 rounded-lg border border-border bg-card px-3 py-2 text-start transition-colors hover:border-primary/40 hover:bg-primary/[0.02] active:bg-primary/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
    >
      <span className="size-7 rounded-md bg-muted flex items-center justify-center shrink-0 group-hover:bg-primary-soft group-active:bg-primary-soft/80 transition-colors">
        <SourceIcon className="size-3.5 text-muted-foreground" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          {typeof ticket.ticketNo === "number" ? (
            <span className="shrink-0 rounded-xs bg-muted px-1.5 py-0 font-mono text-2xs tabular-nums text-muted-foreground">
              {t("qid.ticket", { n: ticket.ticketNo })}
            </span>
          ) : null}
          <span className="text-sm font-medium truncate">{ticket.subject}</span>
          {threadCount > 1 && (
            <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-2xs font-medium tabular-nums text-muted-foreground">
              {t("support.chat.threadCount", { n: String(threadCount) })}
            </span>
          )}
        </span>
        <span className="block text-xs text-muted-foreground truncate">
          {ticket.username || t("support.contextGuest")} · {formatDate(ticket.createdAt, lang)} · {ticket.source} · {t(TICKET_CATEGORY_I18N[ticket.category])}
        </span>
      </span>
      <span className={cn("shrink-0 rounded-full border px-2 py-0.5 text-2xs font-medium", STATUS_BADGE_CLASS[ticket.status])}>
        {t(TICKET_STATUS_I18N[ticket.status])}
      </span>
      {ticket.reply ? <CircleCheck className="size-3.5 shrink-0 text-success" /> : null}
      <ChevronRight className="size-4 shrink-0 text-muted-foreground rtl-flip-x" />
    </button>
  );
}

/** Where the reported item lives, resolved from the ticket's own context:
 *  a raw `content-files/…` key, or the managed object that key belongs to. */
type ReportedTarget =
  | { kind: "raw"; key: string }
  | { kind: "managed"; id: string; r2KeyBase: string; publishedR2Key: string | null };

/** Resolve the file a report is about.
 *
 *  packUid → manifest node → the pack folder + data filenames. The content
 *  category comes from the ticket's own source, not a hardcoded "qbank" — a
 *  flashcard report's pack lives under content-files/flashcard/, and looking
 *  under qbank/ would find nothing. When a leaf holds several data files, the
 *  one containing the reported id wins (a flashcard qid is the card's review
 *  id, whose cloze form `<cardId>::c<n>` never appears in the file, so match
 *  the card-id half). A key that belongs to a managed object resolves to that
 *  object instead, since that is the editor the admin should land in.
 *
 *  Returns null when the pack cannot be located — the caller then reports the
 *  failure rather than opening a file that may not contain the item at all. */
async function resolveReportedTarget(
  ctx: NonNullable<AdminSupportTicket["context"]>,
  source: AdminSupportTicket["source"],
): Promise<ReportedTarget | null> {
  // Library tickets carry the article file directly — no manifest lookup.
  if (ctx.articleFile && !ctx.packUid) {
    const key = ctx.articleFile.startsWith("content-files/")
      ? ctx.articleFile
      : `content-files/library/${ctx.articleFile.replace(/^\/+/, "")}`;
    return asTarget(key);
  }
  if (!ctx.packUid) return null;
  const category = source === "flashcard" ? "flashcard" : "qbank";
  const node = await loadNodeByUid(ctx.packUid).catch(() => null);
  if (!node) return null;
  let candidates = (node.files ?? []).map((f) => `content-files/${category}/${node.path}${f}`);
  if (candidates.length === 0) {
    // No filenames on the node — discover files under the pack prefix.
    try {
      const listing = await adminApi.listR2Keys(`${category}/${node.path}`);
      candidates = (listing.items ?? []).map((it) => it.key).filter((k) => k.endsWith(".json"));
    } catch {
      candidates = [];
    }
  }
  if (candidates.length > 1 && ctx.qid) {
    const needle = source === "flashcard" ? sourceCardId(ctx.qid) : ctx.qid;
    for (const key of candidates) {
      try {
        const r = await adminApi.getR2Content(key);
        if (r.body.includes(`"${needle}"`)) {
          candidates = [key];
          break;
        }
      } catch {
        continue;
      }
    }
  }
  const key = candidates[0];
  if (!key) return null;
  return asTarget(key);
}

/** A raw key becomes a MANAGED target when the key belongs to a managed object:
 *  that object is the editor an admin should land in, and its draft assets live
 *  under its own R2 base — which is also what a card preview must resolve
 *  against, or the images 404 for a draft that was never published. */
async function asTarget(key: string): Promise<ReportedTarget> {
  try {
    const lookup = await adminApi.lookupByR2Key(key);
    if (lookup.found && lookup.object) {
      return {
        kind: "managed",
        id: lookup.object.id,
        r2KeyBase: lookup.object.r2_key_base,
        publishedR2Key: lookup.object.published_r2_key ?? null,
      };
    }
  } catch {
    // No managed object — the raw editor is the right destination.
  }
  return { kind: "raw", key };
}

/** Asset base for previewing a reported card's images, from its resolved file.
 *
 *  A PUBLISHED object previews from its published location, not its draft base.
 *  That is not a preference — this preview renders an HTML string into
 *  `dangerouslySetInnerHTML`, so its `<img>`s cannot carry the admin Bearer token
 *  the way `AdminAssetImage` does, and the draft base would 403 on every image.
 *  The published copy is public (a student is downloading the identical bytes
 *  from `/v1/content/` right now), so it needs no token at all.
 *
 *  Only a DRAFT object has to fall back to the draft base, and there the images
 *  stay missing: that is the one case an HTML-string preview cannot serve, and
 *  it is the same reason markdown-preview is left alone. The card's text still
 *  renders, which is what triage mostly needs. */
function reportedAssetBase(target: ReportedTarget | null): CardAssetBase | undefined {
  if (!target) return undefined;
  if (target.kind === "managed") {
    const opts = target.publishedR2Key
      ? { rawR2Key: target.publishedR2Key }
      : { r2KeyBase: target.r2KeyBase };
    return { resolveAsset: (src) => resolveImageForPreview(src, opts) };
  }
  return { resolveAsset: (src) => resolveImageForPreview(src, { rawR2Key: target.key }) };
}

/** Full triage surface: message + thread conversation + context + attached
 *  question or card, with status, reply and delete controls. */
function TicketDetailDialog({ ticket, thread, onClose, onUpdated, onDeleted }: {
  ticket: AdminSupportTicket;
  /** Same-page tickets sharing this ticket's thread (root + follow-ups). */
  thread: AdminSupportTicket[];
  onClose: () => void;
  onUpdated: (t: AdminSupportTicket) => void;
  onDeleted: (id: string) => void;
}) {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const router = useRouter();
  const [status, setStatus] = useState(ticket.status);
  const [reply, setReply] = useState(ticket.reply ?? "");
  const [saving, setSaving] = useState(false);
  const [fullThread, setFullThread] = useState<AdminSupportTicket[]>(thread);
  useEffect(() => {
    setFullThread(thread);
    const threadId = ticket.threadId ?? ticket.context?.threadId ?? ticket.id;
    void adminApi.getTicketThread(threadId).then((r) => {
      if (r.tickets?.length) setFullThread(r.tickets);
    }).catch(() => {});
  }, [ticket.id, ticket.threadId, ticket.context?.threadId, thread]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [resolving, setResolving] = useState(false);
  const SourceIcon = SOURCE_ICON[ticket.source] ?? Settings2;

  // Re-sync local fields whenever another ticket is opened or the list refreshes.
  useEffect(() => {
    setStatus(ticket.status);
    setReply(ticket.reply ?? "");
  }, [ticket]);

  const dirty = status !== ticket.status || reply !== (ticket.reply ?? "");

  const save = async () => {
    setSaving(true);
    try {
      const r = await adminApi.updateTicket(ticket.id, { status, reply: reply.trim() || null, expectedVersion: ticket.version ?? 1 });
      haptic("success");
      toast({ title: t("admin.tickets.updatedToast") });
      if (r.ticket) onUpdated(r.ticket);
    } catch (error) {
      haptic("error");
      const conflict = error instanceof AdminApiError && error.status === 409;
      toast({ title: t(conflict ? "admin.tickets.updateConflict" : "admin.tickets.updateFailed"), variant: "destructive" });
      if (conflict) window.location.reload();
    } finally {
      setSaving(false);
    }
  };

  const deleteTicket = async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      await adminApi.deleteTicket(ticket.id);
      haptic("success");
      toast({ title: t("admin.tickets.deletedToast") });
      onDeleted(ticket.id);
    } catch (err) {
      haptic("error");
      toast({ title: t("admin.tickets.deleteFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setDeleting(false);
      setConfirmDelete(false);
    }
  };

  const ctx = ticket.context;
  // Full question (stem/choices/explanation) renders below via
  // ReportedQuestion, a reported card via ReportedCard — only pack/article
  // pointers remain as summary lines.
  const ctxEntries: Array<[string, string | undefined]> = ctx
    ? [
        [t("support.contextPack"), ctx.packTitle],
        [ticket.source === "flashcard" ? t("support.contextCardId") : t("support.contextQuestionId"), ctx.qid],
        [t("support.contextArticle"), ctx.articleTitle],
      ]
    : [];

  // A reported item's images need the pack's real R2 base, which only the
  // resolver knows. Resolved once on open so the preview can render the same
  // images the reporter saw; until it lands (and if it never does) the
  // preview renders its text with the images dropped rather than pointing
  // them at a URL that does not exist. Shared by the card and question
  // previews — a ticket carries at most one of the two.
  const [cardAssetBase, setCardAssetBase] = useState<CardAssetBase | undefined>(undefined);
  useEffect(() => {
    if (!(ctx?.card || ctx?.question) || !ctx.packUid) return;
    let live = true;
    void resolveReportedTarget(ctx, ticket.source)
      .then((target) => { if (live) setCardAssetBase(reportedAssetBase(target)); })
      .catch(() => {});
    return () => { live = false; };
  }, [ctx?.card, ctx?.question, ctx?.packUid, ticket.source]);

  // Shortcut: jump straight into the editor for the reported file, focused
  // on the reported item. Resolves packUid → manifest path → R2 key → managed
  // object (or raw file), then deep-links with `?focus=<qid>` — the card's
  // REVIEW id for a flashcard, which the editor splits back into card + cloze.
  // `from=tickets&ticketId=` tells the editor's back button where this jump
  // came from, so fixing the item returns to this ticket's dialog instead of
  // the studio hub.
  const openInEditor = async () => {
    if (!ctx || resolving) return;
    haptic("selection");
    setResolving(true);
    try {
      const focusSuffix = ctx.qid ? `&focus=${encodeURIComponent(ctx.qid)}` : "";
      const ticketSuffix = `&from=tickets&ticketId=${encodeURIComponent(ticket.id)}`;
      const target = await resolveReportedTarget(ctx, ticket.source);
      if (target) {
        router.push(
          target.kind === "managed"
            ? `/admin/content?id=${encodeURIComponent(target.id)}${focusSuffix}${ticketSuffix}`
            : `/admin/content/raw?key=${encodeURIComponent(target.key)}${focusSuffix}${ticketSuffix}`,
        );
        return;
      }
      // Fallback: the pack's files could not be located, so search managed
      // objects by pack title — all that is left to go on.
      if (ctx.packTitle) {
        try {
          const r = await adminApi.listContent("all", ctx.packTitle, 1, 5);
          const match = (r.items ?? [])[0];
          if (match) {
            router.push(`/admin/content?id=${encodeURIComponent(match.id)}${focusSuffix}${ticketSuffix}`);
            return;
          }
        } catch {
          // Fall through to the failure toast.
        }
      }
      haptic("error");
      toast({ title: t("admin.tickets.editResolveFailed"), variant: "destructive" });
    } finally {
      setResolving(false);
    }
  };

  const canEdit = !!ctx?.packUid || !!ctx?.articleFile;

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="sm:max-w-xl max-h-[85dvh] overflow-y-auto p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 pe-6">
            <span className="size-7 rounded-md bg-primary-soft border border-primary/20 flex items-center justify-center shrink-0">
              <SourceIcon className="size-3.5 text-primary" />
            </span>
            <span className="min-w-0 break-words">{ticket.subject}</span>
          </DialogTitle>
          <DialogDescription className="flex flex-wrap items-center gap-x-2 gap-y-1">
            {typeof ticket.ticketNo === "number" ? (
              <>
                <span className="font-mono tabular-nums">{t("qid.ticket", { n: ticket.ticketNo })}</span>
                <span>·</span>
              </>
            ) : null}
            <span>{ticket.username || t("support.contextGuest")}</span>
            <span>·</span>
            <span>{formatDate(ticket.createdAt, lang)}</span>
            <span>·</span>
            <Badge variant="outline" className="px-1.5 py-0 text-2xs">{ticket.source}</Badge>
            <Badge variant="outline" className="px-1.5 py-0 text-2xs">{t(TICKET_CATEGORY_I18N[ticket.category])}</Badge>
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-3">
          {ticket.userInfo ? (
            <div className="flex items-center gap-3 rounded-lg border border-border bg-muted/40 p-3">
              <span className="size-9 rounded-full bg-primary-soft border border-primary/20 flex items-center justify-center shrink-0 text-sm font-semibold text-primary">
                {(ticket.userInfo.displayName || ticket.userInfo.username || "?").charAt(0).toUpperCase()}
              </span>
              <div className="min-w-0 flex-1 grid gap-0.5">
                <span className="text-sm font-medium truncate">
                  {ticket.userInfo.displayName || ticket.userInfo.username || t("support.contextGuest")}
                  {ticket.userInfo.username && ticket.userInfo.displayName ? (
                    <span className="text-xs text-muted-foreground font-normal"> <bdi>@{ticket.userInfo.username}</bdi></span>
                  ) : null}
                </span>
                <span className="text-xs text-muted-foreground truncate">
                  {[
                    ticket.userInfo.email,
                    ticket.userInfo.role ? t(ROLE_I18N[ticket.userInfo.role] ?? "admin.users.roles.student") : null,
                    ticket.userInfo.createdAt ? `${t("admin.users.col.joined")} ${new Date(ticket.userInfo.createdAt).toLocaleDateString(dateLocale(lang), { dateStyle: "medium" })}` : null,
                  ].filter(Boolean).join(" · ")}
                </span>
              </div>
            </div>
          ) : null}

          <p className="text-sm whitespace-pre-wrap break-words">{ticket.message}</p>

          {/* Back-and-forth: other messages in this thread (follow-ups file
              as linked tickets, so the whole conversation reads here). */}
          {fullThread.filter((m) => m.id !== ticket.id).length > 0 && (
            <div className="grid gap-2 rounded-lg border border-border bg-muted/40 p-3">
              <div className="text-xs font-semibold text-muted-foreground">{t("support.chat.conversation")}</div>
              {fullThread
                .filter((m) => m.id !== ticket.id)
                .sort((a, b) => a.createdAt - b.createdAt)
                .map((m) => (
                  <div key={m.id} className="grid gap-1 border-t border-border pt-2 first:border-t-0 first:pt-0">
                    <div className="text-xs text-muted-foreground tabular-nums">
                      {m.username || t("support.contextGuest")} · {formatDate(m.createdAt, lang)}
                    </div>
                    <p className="text-sm whitespace-pre-wrap break-words">{m.message}</p>
                    {m.reply && (
                      <div className="rounded-md border border-primary/20 bg-primary-soft p-2">
                        <div className="text-2xs font-semibold text-primary mb-0.5">{t("support.replyLabel")}</div>
                        <p className="text-sm whitespace-pre-wrap break-words">{m.reply}</p>
                      </div>
                    )}
                  </div>
                ))}
            </div>
          )}

          {ctxEntries.some(([, v]) => v) && (
            <div className="rounded-lg border border-border bg-muted/40 p-3 grid gap-1">
              {ctxEntries.filter(([, v]) => v).map(([label, v]) => (
                <div key={label} className="text-xs text-muted-foreground truncate">
                  <span className="font-medium text-foreground">{label}:</span> {v}
                </div>
              ))}
            </div>
          )}

          <ReportedCard card={ctx?.card} assetBase={cardAssetBase} />
          <ReportedQuestion question={ctx?.question} assetBase={cardAssetBase} />

          {canEdit && (
            <Button
              size="sm"
              variant="outline"
              onClick={openInEditor}
              disabled={resolving}
              loading={resolving}
              className="w-full"
            >
              {!resolving && <Pencil className="size-3.5" />}
              {!ctx?.packUid
                ? t("admin.tickets.openArticle")
                : ticket.source === "flashcard"
                  ? t("admin.tickets.editCard")
                  : t("admin.tickets.editQuestion")}
            </Button>
          )}

          <Textarea aria-label={t("admin.tickets.replyPlaceholder")}
            value={reply}
            onChange={(e) => setReply(e.target.value)}
            placeholder={t("admin.tickets.replyPlaceholder")}
            rows={3}
            maxLength={2000}
          />
        </div>

        <DialogFooter className="items-center gap-2 sm:justify-between">
          <div className="flex items-center gap-2">
            <Select aria-label={t("admin.tickets.statusLabel")} value={status} onValueChange={(v) => { haptic("selection"); setStatus(v as AdminSupportTicket["status"]); }}>
              <SelectTrigger size="sm" className={cn("h-11 w-full min-w-0 flex-1 sm:h-8 sm:w-36 sm:flex-none", STATUS_BADGE_CLASS[status])}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(TICKET_STATUS_I18N) as AdminSupportTicket["status"][]).map((s) => (
                  <SelectItem key={s} value={s}>{t(TICKET_STATUS_I18N[s])}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            {ticket.status === "resolved" && (
              <Button
                variant="ghost" size="iconSm"
                onClick={() => { haptic("light"); setConfirmDelete(true); }}
                className="text-muted-foreground hover:text-destructive"
                title={t("admin.tickets.delete")}
                aria-label={t("admin.tickets.delete")}
              >
                <Trash2 className="size-4" />
              </Button>
            )}
          </div>
          <Button size="sm" className="h-11 w-full sm:h-8 sm:w-auto" onClick={save} disabled={!dirty || saving} loading={saving}>
            {!saving && <Save className="size-3.5" />}
            {t("admin.tickets.save")}
          </Button>
        </DialogFooter>

        <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
          <AlertDialogContent className="p-4 sm:p-6">
            <AlertDialogHeader>
              <AlertDialogTitle>{t("admin.tickets.deleteTitle")}</AlertDialogTitle>
              <AlertDialogDescription>{t("admin.tickets.deleteDesc")}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
              <AlertDialogAction
                onClick={(e) => { e.preventDefault(); deleteTicket(); }}
                disabled={deleting}
                className={buttonVariants({ variant: "destructive" })}
              >
                {deleting ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
                {t("admin.tickets.delete")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>
  );
}

/** `?ticket=<id>` deep link (see the table effect below). Read straight off
 *  `window.location` rather than `useSearchParams` so this component needs no
 *  `<Suspense>` boundary. */
function readTicketParam(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return new URLSearchParams(window.location.search).get("ticket");
  } catch {
    return null;
  }
}

/** Keep the deep link in sync with the open dialog (replace, never push —
 *  opening a ticket is not a navigation). A failure leaves the URL stale but
 *  the dialog state correct. */
function writeTicketParam(id: string | null) {
  if (typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("ticket", id);
    else url.searchParams.delete("ticket");
    window.history.replaceState(null, "", url.toString());
  } catch {
    // URL stays as-is — the dialog state is still correct.
  }
}

export function SupportTicketsTable() {
  const { t } = useI18n();
  const { toast } = useToast();
  const { settings } = useAdminSettings();
  const [tickets, setTickets] = useState<AdminSupportTicket[]>([]);
  const [total, setTotal] = useState(0);
  const [openCount, setOpenCount] = useState(0);
  const [page, setPage] = useState(1);
  const [filter, setFilter] = useState<TicketStatusFilter>("active");
  // Server-side: the list is paginated, so oldest-first must reorder
  // the whole queue, not just the loaded page.
  const [sort, setSort] = useState<TicketSort>("newest");
  const [loading, setLoading] = useState(false);
  // Deferred like every admin list: the queue waits for OptInBlock. A
  // deep-linked `?ticket=` still resolves on its own (a targeted fetch the
  // admin explicitly asked for via URL) before the list is ever loaded.
  const [primed, setPrimed] = useState(false);
  const [failed, setFailed] = useState(false);
  const [activeTicketId, setActiveTicketId] = useState<string | null>(null);
  /** Ticket opened via `?ticket=<id>` that is not on the current list page
   *  (another filter/page) — fetched directly so the editor's back button
   *  always lands back on its dialog. */
  const [deepTicket, setDeepTicket] = useState<AdminSupportTicket | null>(null);
  const deepFetchedRef = useRef<string | null>(null);
  // Page size is an admin preference; the Worker clamps it server-side too.
  // Changing it on a later page would strand the view, so jump back to 1.
  // Guard a hand-edited localStorage value (0/negative/NaN) like users-table.
  const rawPageSize = settings.pageSize;
  const pageSize = Number.isFinite(rawPageSize) && rawPageSize > 0 ? Math.min(100, Math.floor(rawPageSize)) : 25;
  useEffect(() => { setPage(1); }, [pageSize]);

  const load = useCallback(() => {
    setLoading(true);
    adminApi.tickets(page, filter, pageSize, sort)
      .then((r) => {
        setTickets(r.items ?? []);
        setTotal(r.total ?? 0);
        setOpenCount(r.openCount ?? 0);
        setFailed(false);
      })
      .catch((err) => {
        toast({ title: t("admin.tickets.loadFailed"), description: errText(err), variant: "destructive" });
        setFailed(true);
      })
      .finally(() => setLoading(false));
  }, [page, filter, pageSize, sort]);

  useEffect(() => {
    if (!primed) return;
    load();
  }, [load, primed]);

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const activeTicket =
    (activeTicketId ? tickets.find((tk) => tk.id === activeTicketId) : null) ?? deepTicket;
  // Same-page thread grouping (follow-ups carry context.threadId; roots are
  // their own thread). Cross-page mates aren't visible here by design — the
  // dialog labels what it shows as the loaded conversation.
  const threadKeyOf = (tk: AdminSupportTicket) => tk.context?.threadId ?? tk.id;
  const threadCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const tk of tickets) m.set(threadKeyOf(tk), (m.get(threadKeyOf(tk)) ?? 0) + 1);
    return m;
  }, [tickets]);
  const activeThread = useMemo(
    () => {
      if (!activeTicket) return [];
      const mates = tickets.filter((tk) => threadKeyOf(tk) === threadKeyOf(activeTicket));
      // A deep-linked ticket has no same-page mates — the dialog fetches its
      // full thread itself, so seed it with the ticket alone.
      return mates.length > 0 ? mates : [activeTicket];
    },
    [tickets, activeTicket],
  );

  // Deep link `?ticket=<id>` — set by the content editor's back button after
  // a ticket-originated "Edit this question" jump, and by opening a row (so
  // a refresh keeps the dialog). Opens that ticket's dialog on landing even
  // when it sits on another filter/page, via a direct thread fetch.
  useEffect(() => {
    if (loading) return;
    const param = readTicketParam();
    if (!param || activeTicketId) return;
    if (tickets.some((tk) => tk.id === param)) {
      setActiveTicketId(param);
      return;
    }
    if (deepFetchedRef.current === param) return;
    deepFetchedRef.current = param;
    adminApi.getTicketThread(param)
      .then((r) => {
        const match = (r.tickets ?? []).find((tk) => tk.id === param) ?? (r.tickets ?? [])[0] ?? null;
        if (match) {
          setDeepTicket(match);
          setActiveTicketId(match.id);
        } else {
          writeTicketParam(null);
        }
      })
      .catch(() => writeTicketParam(null));
  }, [loading, tickets, activeTicketId]);

  const openTicket = (tk: AdminSupportTicket) => {
    setDeepTicket(null);
    setActiveTicketId(tk.id);
    writeTicketParam(tk.id);
  };
  const closeTicket = () => {
    setActiveTicketId(null);
    setDeepTicket(null);
    writeTicketParam(null);
  };

  // Deferred gate — after every hook, so a later load keeps hook order.
  // An open deep-linked ticket bypasses the prompt: the dialog owns its
  // data and the admin explicitly navigated to it.
  useAutoPrime(() => setPrimed(true));
  if ((!primed || failed) && !activeTicket) {
    return (
      <OptInBlock
        icon={Ticket}
        title={t("admin.nav.tickets")}
        busy={loading}
        failed={primed}
        onAction={() => (primed ? load() : setPrimed(true))}
      />
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Select aria-label={t("admin.tickets.statusLabel")} value={filter} onValueChange={(v) => { setFilter(v as TicketStatusFilter); setPage(1); }}>
          <SelectTrigger className="min-h-11 w-full sm:min-h-9 sm:w-56">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="active">{t("admin.tickets.filterActive")}</SelectItem>
            <SelectItem value="all">{t("common.all")}</SelectItem>
            {(Object.keys(TICKET_STATUS_I18N) as AdminSupportTicket["status"][]).map((s) => (
              <SelectItem key={s} value={s}>{t(TICKET_STATUS_I18N[s])}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select aria-label={t("admin.tickets.sortLabel")} value={sort} onValueChange={(v) => { haptic("selection"); setSort(v as TicketSort); setPage(1); }}>
          <SelectTrigger className="min-h-11 w-full sm:min-h-9 sm:w-48">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="newest">{t("admin.tickets.sortNewest")}</SelectItem>
            <SelectItem value="oldest">{t("admin.tickets.sortOldest")}</SelectItem>
            <SelectItem value="updated">{t("admin.tickets.sortUpdated")}</SelectItem>
          </SelectContent>
        </Select>
        <span className="ms-auto inline-flex items-center gap-1.5 whitespace-nowrap text-sm tabular-nums text-muted-foreground">
          <CircleCheck className="size-3.5" />
          {t("admin.tickets.total", { n: String(total), open: String(openCount) })}
        </span>
      </div>

      {loading ? (
        <LoadingState />
      ) : tickets.length === 0 ? (
        <EmptyState icon={LifeBuoy} title={t("admin.tickets.empty")} />
      ) : (
        <div className="space-y-2">
          {tickets.map((tk) => (
            <TicketRow key={tk.id} ticket={tk} threadCount={threadCounts.get(threadKeyOf(tk)) ?? 1} onOpen={openTicket} />
          ))}
        </div>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-end gap-2">
          <Button variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={page <= 1 || loading} onClick={() => setPage((p) => Math.max(1, p - 1))}>
            <ChevronLeft className="size-4 rtl-flip-x" />
            {t("common.previous")}
          </Button>
          <span className="text-sm tabular-nums text-muted-foreground px-1">{page} / {totalPages}</span>
          <Button variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={page >= totalPages || loading} onClick={() => setPage((p) => p + 1)}>
            {t("common.next")}
            <ChevronRight className="size-4 rtl-flip-x" />
          </Button>
        </div>
      )}

      {activeTicket && (
        <TicketDetailDialog
          key={activeTicket.id}
          ticket={activeTicket}
          thread={activeThread}
          onClose={closeTicket}
          onUpdated={(u) => {
            setTickets((prev) => prev.map((x) => (x.id === u.id ? u : x)));
            setDeepTicket((prev) => (prev && prev.id === u.id ? u : prev));
          }}
          onDeleted={(id) => {
            if (tickets.some((x) => x.id === id)) {
              setTickets((prev) => prev.filter((x) => x.id !== id));
              setTotal((n) => Math.max(0, n - 1));
            }
            closeTicket();
          }}
        />
      )}
    </div>
  );
}
