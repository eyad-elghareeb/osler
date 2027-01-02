"use client";

/**
 * The assistant's window: floating over the panel, never a page.
 *
 * Collapsed it is one button in the corner; open it is a panel at desktop
 * widths and a full-width sheet at phone widths, so it never sits on top of the
 * panel's own controls on a small screen. The conversation and both of those
 * flags live in the provider above the routes, so navigating between admin
 * pages neither closes it nor clears it.
 */

import { isAdminRole } from "@/lib/osler/roles";
import * as React from "react";
import { usePathname } from "next/navigation";
import { AnimatePresence, m as Motion } from "framer-motion";
import { AlertTriangle, ArrowRight, Bot, Bug, Check, ChevronDown, ChevronUp, Download, Loader2, Search, Send, Ticket, Trash2, Undo2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { useEscapeLayer } from "@/lib/osler/escape-stack";
import { useModalFocus } from "@/lib/osler/use-modal-focus";
import { readSession, writeSession } from "@/lib/osler/local";
import { adminApi, analyticsApi } from "@/components/osler/admin/admin-api";
import { useAdminIdentity } from "@/components/osler/admin/admin-context";
import { useAdminAssistant } from "@/components/osler/admin/admin-assistant-provider";
import { assistantChipsForPathname } from "@/components/osler/admin/admin-assistant-chips";
import {
  assistantAlertDismissKey,
  deriveAssistantAlerts,
  type AssistantAlert,
} from "@/components/osler/admin/admin-assistant-alerts";
import {
  assistantToolLabelKey,
  humanizeToolName,
  redactProposalArgsForDisplay,
  type AssistantActivity,
  type AssistantPreviewChange,
} from "@/components/osler/admin/admin-assistant-protocol";
import type { StringKey } from "@/lib/osler/i18n";
import { MOTION_DURATION, MOTION_EASE, MOTION_SPRING } from "@/lib/osler/motion";
import {
  buildTranscriptExport,
  findTranscriptMatches,
  highlightSegments,
  stepMatchIndex,
  transcriptExportFilename,
  type TranscriptExportFormat,
  type TranscriptMatch,
} from "@/components/osler/admin/admin-assistant-transcript";
import { dateLocale } from "@/lib/osler/i18n";
import { downloadBlob } from "@/lib/osler/download";
import { cn } from "@/lib/utils";

/** The waiting line's words: thinking, or the tool that is running by its
 *  readable label - never its arguments, which the status stream does not
 *  carry in the first place. */
function activityLabel(
  t: (key: StringKey, params?: Record<string, string | number>) => string,
  activity: AssistantActivity | null,
): string {
  if (!activity) return t("admin.assistant.working");
  if (activity.phase === "thinking") return t("admin.assistant.thinking");
  const labelKey = assistantToolLabelKey(activity.tool);
  if (labelKey) return t(labelKey as StringKey);
  return t("admin.assistant.runningTool", { tool: humanizeToolName(activity.tool) });
}

/** A card's words: counts and ages only, by construction of the alert. */
function alertText(
  t: (key: StringKey, params?: Record<string, string | number>) => string,
  alert: AssistantAlert,
): string {
  return alert.kind === "stale-tickets"
    ? t("admin.assistant.alert.staleTickets", { count: alert.activeCount, days: alert.ageDays })
    : t("admin.assistant.alert.repeatedError", {
        count: alert.count,
        sessions: alert.affectedSessions,
      });
}

/** The ready-made turn "Ask the assistant" sends. It names the aggregate
 *  the card showed and lets the assistant's own read tools fetch the
 *  detail, under the same confirmation rules as any other turn. */
function alertPrompt(
  t: (key: StringKey, params?: Record<string, string | number>) => string,
  alert: AssistantAlert,
): string {
  return alert.kind === "stale-tickets"
    ? t("admin.assistant.alert.staleTicketsPrompt", {
        count: alert.activeCount,
        days: alert.ageDays,
      })
    : t("admin.assistant.alert.repeatedErrorPrompt", { count: alert.count });
}

/** One side of a preview row: the value, "hidden" for a credential-shaped
 *  field, or the none mark for a field that is not set on that side. */
function PreviewValue({
  t,
  value,
  hidden,
}: {
  t: (key: StringKey, params?: Record<string, string | number>) => string;
  value: string | null;
  hidden?: true;
}) {
  if (hidden) return <span className="italic text-muted-foreground">{t("admin.assistant.preview.hidden")}</span>;
  if (value === null) return <span className="text-muted-foreground">{t("admin.assistant.preview.none")}</span>;
  return <span style={{ unicodeBidi: "isolate", overflowWrap: "anywhere" }}>{value}</span>;
}

/** A before/after row. A context row - the same on both sides, naming the
 *  pack or folder the change acts on - renders as one value instead of a
 *  change that changes nothing. */
function PreviewChangeRow({
  t,
  change,
}: {
  t: (key: StringKey, params?: Record<string, string | number>) => string;
  change: AssistantPreviewChange;
}) {
  const isContext =
    change.before === change.after && !change.beforeHidden && !change.afterHidden && !change.changed;
  return (
    <li className="rounded-lg bg-background/60 px-2 py-1.5">
      <p
        dir="auto"
        style={{ unicodeBidi: "isolate", overflowWrap: "anywhere" }}
        className="text-start font-[var(--font-code)] text-[11px] text-muted-foreground"
      >
        {change.label}
      </p>
      {change.changed ? (
        <p className="mt-0.5 text-[11px] font-medium text-muted-foreground">
          {t("admin.assistant.preview.changed")}
        </p>
      ) : null}
      {isContext ? (
        <p className="mt-0.5 whitespace-pre-wrap break-words text-xs">
          <PreviewValue t={t} value={change.after} />
        </p>
      ) : (
        <div className="mt-1 grid grid-cols-[1fr_auto_1fr] items-start gap-1.5">
          <div className="min-w-0 rounded-xs border-s-2 border-destructive/50 bg-destructive-soft px-1.5 py-1">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              {t("admin.assistant.preview.before")}
            </p>
            <p className="whitespace-pre-wrap break-words text-xs">
              <PreviewValue t={t} value={change.before} hidden={change.beforeHidden} />
            </p>
          </div>
          <ArrowRight className="rtl-flip-x mt-3 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <div className="min-w-0 rounded-xs border-s-2 border-success/60 bg-success-soft px-1.5 py-1">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              {t("admin.assistant.preview.after")}
            </p>
            <p className="whitespace-pre-wrap break-words text-xs">
              <PreviewValue t={t} value={change.after} hidden={change.afterHidden} />
            </p>
          </div>
        </div>
      )}
    </li>
  );
}

/** Who may see the assistant at all. General AI is System, outside the
 *  batch workspace, super only — the launcher and the window must agree,
 *  so the gate lives in one place. */
function useAssistantAdmin(): boolean {
  const identity = useAdminIdentity();
  return identity.scope?.global
    ?? identity.capabilities.manageInstance
    ?? isAdminRole(identity.user.role);
}

/**
 * The assistant's one closed-state control, in the shell's top bar.
 *
 * Same recipe as the bar's other tools (search, home, theme): a 36px ghost
 * button that tints while its panel is open, so the bar itself says where
 * the panel came from and pressing it again closes it. A dot marks a turn
 * still running behind the closed panel. The id is how the window hands
 * focus back here on close — the two are siblings in the shell, not
 * parent and child.
 */
export function AdminAssistantLauncher() {
  const { t } = useI18n();
  const assistant = useAdminAssistant();
  const isAdmin = useAssistantAdmin();
  if (!isAdmin) return null;
  return (
    <button
      id="admin-assistant-launcher"
      type="button"
      aria-haspopup="dialog"
      aria-expanded={assistant.open}
      aria-controls={assistant.open ? "admin-assistant-window" : undefined}
      aria-label={t("admin.assistant.open")}
      title={t("admin.assistant.open")}
      onClick={() => {
        haptic("selection");
        assistant.setOpen(!assistant.open);
      }}
      className={cn(
        "relative flex size-9 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground active:bg-muted focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
        assistant.open && "bg-muted text-foreground",
      )}
    >
      <Bot className="size-[1.125rem]" aria-hidden="true" />
      {assistant.busy && !assistant.open ? (
        <span className="absolute end-1.5 top-1.5 size-1.5 rounded-full bg-primary" aria-hidden="true" />
      ) : null}
    </button>
  );
}

export function AdminAssistantWindow() {
  const { t, lang } = useI18n();
  const identity = useAdminIdentity();
  const assistant = useAdminAssistant();
  // The quick actions follow the page under the window. The provider above
  // the routes keeps the conversation alive across navigation; the pathname
  // is what tells the chips which page that navigation landed on.
  const pathname = usePathname();
  const chipSet = assistantChipsForPathname(pathname);
  const [draft, setDraft] = React.useState("");
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  // Find-in-conversation: this transcript only, never platform content (the
  // global search bar owns that). Export is the same shape - the file is
  // built from the messages already in this window and downloaded locally,
  // so tool output in the conversation never leaves the admin's session.
  const [searchOpen, setSearchOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [activeMatch, setActiveMatch] = React.useState(-1);
  const searchInputRef = React.useRef<HTMLInputElement | null>(null);
  const searchButtonRef = React.useRef<HTMLButtonElement | null>(null);
  const matchRefs = React.useRef(new Map<number, HTMLElement>());
  const searchOpenRef = React.useRef(false);
  searchOpenRef.current = searchOpen;
  const isAdmin = useAssistantAdmin();

  // Proactive alerts: fetched once, the first time the window opens in
  // this browser session - never polled, never pushed outside the window.
  // Both sources are existing admin-only reads, and only their aggregates
  // are kept: the stats counters and the grouped error rows reduced to
  // numbers (the message text is dropped here, before it can be stored
  // or rendered). A failed source means no card for it, silently.
  const [alerts, setAlerts] = React.useState<AssistantAlert[]>([]);
  const [dismissed, setDismissed] = React.useState<ReadonlySet<AssistantAlert["kind"]>>(
    () =>
      new Set(
        (["stale-tickets", "repeated-js-error"] as const).filter(
          (kind) => readSession(assistantAlertDismissKey(kind)) === "1",
        ),
      ),
  );
  const alertsFetched = React.useRef(false);
  React.useEffect(() => {
    if (!assistant.open || !isAdmin || alertsFetched.current) return;
    alertsFetched.current = true;
    // No cancellation on close: the window stays mounted across open and
    // close, and an admin who opens, closes, and reopens quickly should
    // still get the cards the first open asked for.
    // Error rows arrive by recency, not count: fetch 20 so the most
    // repeated error is not crowded out of the newest five.
    void Promise.allSettled([adminApi.stats(), analyticsApi.errors("24h", 20)]).then(
      ([stats, errors]) => {
        setAlerts(
          deriveAssistantAlerts(
            {
              ticketCount: stats.status === "fulfilled" ? stats.value.ticketCount : null,
              stalestActiveTicketAt:
                stats.status === "fulfilled" ? stats.value.stalestActiveTicketAt : null,
              jsErrors:
                errors.status === "fulfilled"
                  ? errors.value.items.map(({ count, affectedSessions, lastSeen }) => ({
                      count,
                      affectedSessions,
                      lastSeen,
                    }))
                  : null,
            },
            Date.now(),
          ),
        );
      },
    );
  }, [assistant.open, isAdmin]);

  const dismissAlert = React.useCallback((kind: AssistantAlert["kind"]) => {
    // Respected for the rest of the browser session, across closing and
    // reopening the window and navigating the panel.
    writeSession(assistantAlertDismissKey(kind), "1");
    setDismissed((prev) => new Set(prev).add(kind));
  }, []);

  const visibleAlerts = alerts.filter((alert) => !dismissed.has(alert.kind));

  const matches = React.useMemo(
    () => (searchOpen ? findTranscriptMatches(assistant.messages, query) : []),
    [searchOpen, assistant.messages, query],
  );
  const matchesByMessage = React.useMemo(() => {
    const grouped = new Map<string, TranscriptMatch[]>();
    for (const match of matches) {
      const list = grouped.get(match.messageId);
      if (list) list.push(match);
      else grouped.set(match.messageId, [match]);
    }
    return grouped;
  }, [matches]);
  // Clamped, not stored back: a reply landing mid-search can shrink or grow
  // the match list under the admin, and the count must stay honest either way.
  const currentMatch = matches.length ? Math.min(Math.max(activeMatch, 0), matches.length - 1) : -1;

  // A new message scrolls the transcript, never the page behind it. While
  // searching it does not: the admin is reading a match, and a reply landing
  // must not yank the transcript to the bottom.
  React.useEffect(() => {
    if (searchOpenRef.current) return;
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
    // Opening the window scrolls to the newest turn: a restored conversation
    // would otherwise open at the oldest message with the latest one cut off.
  }, [assistant.messages.length, assistant.proposal, assistant.undo, assistant.busy, assistant.open]);

  React.useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  // Jump to the active match. Keyed on the query too, so typing lands on the
  // first match even when the active index was already 0. The transcript
  // container scrolls, never the admin page behind the window:
  // scrollIntoView would walk every scrollable ancestor and move both.
  React.useEffect(() => {
    if (!searchOpen || currentMatch < 0) return;
    const node = matchRefs.current.get(currentMatch);
    const container = scrollRef.current;
    if (!node || !container) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const nodeRect = node.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    container.scrollTo({
      top:
        container.scrollTop +
        (nodeRect.top - containerRect.top) -
        container.clientHeight / 2 +
        nodeRect.height / 2,
      behavior: reduced ? "auto" : "smooth",
    });
  }, [searchOpen, query, currentMatch]);

  // The waiting line changing phase follows only an admin already reading at
  // the bottom; one scrolled up into the transcript stays where they are.
  React.useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const distanceFromBottom = node.scrollHeight - node.scrollTop - node.clientHeight;
    if (distanceFromBottom < 80) node.scrollTop = node.scrollHeight;
  }, [assistant.activity]);

  // Hooks above every early return: the component stays mounted while
  // closed, so a hook below the closed return changes the
  // hook count on open and crashes React.
  const [isPhone, setIsPhone] = React.useState(false);
  React.useEffect(() => {
    const mq = window.matchMedia("(max-width: 639px)");
    const sync = () => setIsPhone(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  // Phone sheet is modal in fact (backdrop blocks the page), so it is
  // modal for keyboard/SR too: trap + Escape + aria-modal. Desktop dock
  // stays honestly non-modal.
  const phoneModal = isPhone && assistant.open && isAdmin;
  const modalRef = useModalFocus<HTMLDivElement>(phoneModal, { initialFocus: "container", restoreFocus: false });
  // Focus moves into the panel on open and back to the top-bar launcher on
  // close, explicitly both ways: the trap's restore can only capture
  // <body> here, and a close that strands focus there restarts Tab from
  // the top of the page. The launcher is a sibling in the shell, found by
  // its id.
  const wasOpenRef = React.useRef(false);
  const windowOpen = assistant.open && isAdmin;
  React.useEffect(() => {
    if (windowOpen && !wasOpenRef.current) modalRef.current?.focus({ preventScroll: true });
    if (!windowOpen && wasOpenRef.current) {
      document.getElementById("admin-assistant-launcher")?.focus({ preventScroll: true });
    }
    wasOpenRef.current = windowOpen;
  }, [windowOpen, modalRef]);
  // Escape layer registers whenever the window is open (desktop dock
  // included, like other panels); only the trap is phone-modal.
  useEscapeLayer(assistant.open && isAdmin, () => {
    // Search peels first; the sheet's own element registers so the stack
    // does not treat its aria-modal sheet as a foreign dialog.
    if (searchOpenRef.current) {
      // Same teardown as closeSearch: clear the query and hand focus back
      // to the search button instead of dropping it on the body.
      setSearchOpen(false); setQuery(""); setActiveMatch(-1);
      searchButtonRef.current?.focus();
      return;
    }
    assistant.setOpen(false);
  }, modalRef);

  // Admin-only in the markup: a content admin or anyone else renders nothing at
  // all, and the route refuses them too.
  if (!isAdmin) return null;

  // Closed, the window renders nothing: the top-bar launcher is the
  // closed state.
  if (!assistant.open) return null;

  const chipsDisabled = assistant.busy || Boolean(assistant.proposal) || assistant.restoring;

  const submit = () => {
    const text = draft.trim();
    if (!text || chipsDisabled) return;
    setDraft("");
    void assistant.send(text);
  };

  const closeSearch = () => {
    setSearchOpen(false);
    setQuery("");
    setActiveMatch(-1);
    // The input unmounts with the search row; without this, focus falls to
    // the page body and the next Tab starts over from the top.
    searchButtonRef.current?.focus();
  };

  const stepMatch = (direction: 1 | -1) => {
    haptic("selection");
    setActiveMatch(stepMatchIndex(currentMatch, matches.length, direction));
  };

  const exportConversation = (format: TranscriptExportFormat) => {
    haptic("light");
    const now = new Date();
    const text = buildTranscriptExport(assistant.messages, format, {
      title: t("admin.assistant.title"),
      you: t("admin.assistant.exportYou"),
      assistant: t("admin.assistant.title"),
      tools: t("admin.assistant.exportTools"),
      toolRead: t("admin.assistant.toolRead"),
      toolWrite: t("admin.assistant.toolWrite"),
      toolFailed: t("admin.assistant.toolFailed"),
      exportedAt: t("admin.assistant.exportedAt", {
        date: now.toLocaleString(dateLocale(lang), { dateStyle: "medium", timeStyle: "short" }),
      }),
    });
    downloadBlob(
      new Blob([text], { type: format === "markdown" ? "text/markdown;charset=utf-8" : "text/plain;charset=utf-8" }),
      transcriptExportFilename(format, now),
    );
  };

  return (
    <>
      {/* At phone width the window is a sheet, and a sheet needs something
          behind it or it reads as a stray panel over a visible page. */}
      <div className="fixed inset-0 z-[55] bg-black/40 sm:hidden" aria-hidden="true" onClick={() => assistant.setOpen(false)} />
      <div
        ref={modalRef}
        tabIndex={-1}
        className={cn(
          "fixed z-[60] flex flex-col border border-border bg-card shadow-e4 outline-none",
        // A sheet on a phone; above it, a panel dropped from the top bar
        // it was opened from (3rem bar + top inset + 0.5rem gap), capped
        // to the viewport so a short window never pushes the composer
        // off-screen.
        "inset-x-0 bottom-0 h-[85dvh] rounded-t-2xl",
        "sm:inset-x-auto sm:bottom-auto sm:top-[calc(3.5rem+var(--osler-top-inset,0px))] sm:end-4 sm:h-[min(560px,calc(100dvh-4.5rem-var(--osler-top-inset,0px)))] sm:w-[420px] sm:rounded-2xl",
      )}
      id="admin-assistant-window"
      role="dialog"
      // Modal on a phone (backdrop + trap + Escape), a non-modal dock
      // above it so the admin can keep working beside it.
      // scripts/audit-modal-a11y.mjs requires every role="dialog" to
      // declare which it is.
      aria-modal={isPhone ? true : false}
      aria-label={t("admin.assistant.title")}
      onKeyDown={(event) => {
        // event.code, not event.key: on an Arabic layout the F key reports
        // a different character, and Ctrl+F must still find. Shift or Alt
        // means a different shortcut (Ctrl+Shift+F is the browser's own
        // search-everywhere on some platforms) - never hijack it.
        if (
          (event.metaKey || event.ctrlKey) &&
          !event.shiftKey &&
          !event.altKey &&
          event.code === "KeyF"
        ) {
          event.preventDefault();
          setSearchOpen(true);
          searchInputRef.current?.select();
        }
      }}
    >
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <Bot className="size-4 text-primary" />
        <span className="text-sm font-semibold">{t("admin.assistant.title")}</span>
        {identity.scope && !identity.scope.global ? (
          <span className="truncate rounded-full border border-border px-2 py-0.5 text-2xs text-muted-foreground" data-assistant-scope>
            {t("admin.staff.scopeBatches", { batches: identity.scope.batches.join(", ") })}
            {identity.scope.cohort ? <> · <span dir="ltr" style={{ unicodeBidi: "isolate" }}>{identity.scope.cohort}{identity.scope.semester ? ` / ${identity.scope.semester}` : ""}</span></> : null}
          </span>
        ) : null}
        <div className="ms-auto flex items-center gap-1">
          <Button
            ref={searchButtonRef}
            variant="ghost"
            size="icon"
            className="size-10 sm:size-7"
            aria-label={t("admin.assistant.search")}
            aria-pressed={searchOpen}
            onClick={() => {
              haptic("light");
              if (searchOpen) closeSearch();
              else setSearchOpen(true);
            }}
            disabled={assistant.messages.length === 0}
          >
            <Search className="size-4" />
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="size-10 sm:size-7"
                aria-label={t("admin.assistant.export")}
                disabled={assistant.messages.length === 0}
              >
                <Download className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="z-[70]">
              <DropdownMenuItem className="cursor-pointer" onClick={() => exportConversation("markdown")}>
                {t("admin.assistant.exportMarkdown")}
              </DropdownMenuItem>
              <DropdownMenuItem className="cursor-pointer" onClick={() => exportConversation("text")}>
                {t("admin.assistant.exportText")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            variant="ghost"
            size="icon"
            className="size-10 sm:size-7"
            aria-label={t("admin.assistant.clear")}
            onClick={assistant.clear}
            disabled={assistant.busy || assistant.messages.length === 0}
          >
            <Trash2 className="size-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-10 sm:size-7"
            aria-label={t("admin.assistant.close")}
            onClick={() => assistant.setOpen(false)}
          >
            <X className="size-4" />
          </Button>
        </div>
      </div>

      {searchOpen ? (
        <div className="flex items-center gap-1 border-b border-border px-2 py-1.5">
          <Input
            ref={searchInputRef}
            value={query}
            dir="auto"
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveMatch(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                stepMatch(event.shiftKey ? -1 : 1);
              } else if (event.key === "Escape") {
                event.preventDefault();
                closeSearch();
              }
            }}
            placeholder={t("admin.assistant.searchPlaceholder")}
            aria-label={t("admin.assistant.search")}
            className="h-8 min-w-0 flex-1 text-sm"
          />
          <span aria-live="polite" className="shrink-0 px-1 text-xs tabular-nums text-muted-foreground">
            {query.trim()
              ? matches.length
                ? t("admin.assistant.searchCount", { current: currentMatch + 1, total: matches.length })
                : t("admin.assistant.searchNoResults")
              : ""}
          </span>
          <Button
            variant="ghost"
            size="icon"
            className="size-10 shrink-0 sm:size-7"
            aria-label={t("admin.assistant.searchPrevious")}
            onClick={() => stepMatch(-1)}
            disabled={!matches.length}
          >
            <ChevronUp className="size-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-10 shrink-0 sm:size-7"
            aria-label={t("admin.assistant.searchNext")}
            onClick={() => stepMatch(1)}
            disabled={!matches.length}
          >
            <ChevronDown className="size-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-10 shrink-0 sm:size-7"
            aria-label={t("admin.assistant.searchClose")}
            onClick={closeSearch}
          >
            <X className="size-4" />
          </Button>
        </div>
      ) : null}

      {visibleAlerts.length ? (
        // Above the conversation, outside the transcript scroll, so a
        // restored history opening at its newest turn cannot bury them.
        // At most two, each dismissible for the session; asking dismisses
        // too, because the turn it sends is the card being acted on.
        <div className="space-y-2 border-b border-border px-3 py-2">
          {visibleAlerts.map((alert) => (
            <div
              key={alert.kind}
              className="flex items-start gap-2 rounded-xl border border-warning/30 bg-warning-soft p-3"
            >
              {alert.kind === "stale-tickets" ? (
                <Ticket className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
              ) : (
                <Bug className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
              )}
              <div className="min-w-0 flex-1">
                <p className="text-xs text-foreground">{alertText(t, alert)}</p>
                <Button
                  size="sm"
                  variant="outline"
                  className="mt-2"
                  disabled={assistant.busy || assistant.restoring}
                  onClick={() => {
                    haptic("selection");
                    dismissAlert(alert.kind);
                    void assistant.send(alertPrompt(t, alert));
                  }}
                >
                  {t("admin.assistant.alert.ask")}
                </Button>
              </div>
              <Button
                variant="ghost"
                size="icon"
                className="size-10 shrink-0 sm:size-7"
                aria-label={t("admin.assistant.alert.dismiss")}
                onClick={() => {
                  haptic("light");
                  dismissAlert(alert.kind);
                }}
              >
                <X className="size-4" />
              </Button>
            </div>
          ))}
        </div>
      ) : null}

      <div ref={scrollRef} className="flex-1 space-y-3 overflow-y-auto px-3 py-3">
        {assistant.messages.length === 0 ? (
          assistant.restoring ? (
            // A window that looks new while the history is still loading offers
            // chips that do nothing: say what is happening instead.
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-3 animate-spin" />
              {t("admin.assistant.restoring")}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">{t("admin.assistant.intro")}</p>
          )
        ) : null}

        {assistant.messages.map((message) => (
          <div key={message.id} className={cn("text-sm", message.role === "user" ? "text-end" : "text-start")}>
            {message.content ? (
              <div
                className={cn(
                  "inline-block max-w-[92%] whitespace-pre-wrap rounded-2xl px-3 py-2",
                  message.role === "user" ? "bg-primary text-primary-foreground" : "bg-muted",
                )}
              >
                {searchOpen && query.trim()
                  ? highlightSegments(message.content, matchesByMessage.get(message.id) ?? []).map((segment, index) =>
                      segment.matchIndex === null ? (
                        <React.Fragment key={index}>{segment.text}</React.Fragment>
                      ) : (
                        <mark
                          key={index}
                          ref={(node) => {
                            if (node) matchRefs.current.set(segment.matchIndex as number, node);
                            else matchRefs.current.delete(segment.matchIndex as number);
                          }}
                          className={cn(
                            "rounded-sm px-px text-inherit",
                            segment.matchIndex === currentMatch
                              ? "bg-warning text-warning-foreground"
                              : "bg-warning-soft",
                          )}
                        >
                          {segment.text}
                        </mark>
                      ),
                    )
                  : message.content}
              </div>
            ) : null}
            {message.tools?.length ? (
              <div className="mt-1 flex flex-wrap gap-1">
                {message.tools.map((tool, index) => (
                  <span
                    key={`${tool.name}-${index}`}
                    className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"
                  >
                    {tool.kind === "read" ? t("admin.assistant.toolRead") : t("admin.assistant.toolWrite")}: {tool.name}
                    {tool.ok ? "" : ` ${t("admin.assistant.toolFailed")}`}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ))}

        {assistant.undo && !assistant.proposal ? (
          <div className="flex items-center gap-2">
            {/* Undo opens the inverse proposal's confirmation card; it
                never runs the inverse itself. The note says so, because a
                button labelled Undo that silently waited for a second
                confirmation would read as broken. */}
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                haptic("light");
                assistant.requestUndo();
              }}
              disabled={assistant.busy}
            >
              <Undo2 className="size-4" />
              <span className="ms-1">{t("admin.assistant.undo")}</span>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={assistant.dismissUndo}
              disabled={assistant.busy}
              aria-label={t("admin.assistant.undoDismiss")}
            >
              <X className="size-4" />
            </Button>
            <p className="text-[11px] text-muted-foreground">{t("admin.assistant.undoNote")}</p>
          </div>
        ) : null}

        {assistant.proposal ? (
          <div className="rounded-xl border border-warning/40 bg-warning-soft p-3">
            <div className="flex items-center gap-2">
              <p className="text-xs font-semibold">{t(assistant.proposal.undoOf ? "admin.assistant.undoProposalTitle" : "admin.assistant.proposalTitle")}</p>
              {assistant.proposal.preview ? (
                <span
                  className={cn(
                    "rounded-full px-2 py-0.5 text-[11px] font-medium",
                    assistant.proposal.preview.kind === "delete"
                      ? "bg-destructive-soft text-destructive"
                      : "bg-background/60 text-foreground",
                  )}
                >
                  {t(`admin.assistant.preview.${assistant.proposal.preview.kind}` as StringKey)}
                </span>
              ) : null}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">{assistant.proposal.summary}</p>
            {assistant.proposal.preview?.changes.length ? (
              <ul className="mt-2 space-y-1.5">
                {assistant.proposal.preview.changes.map((change, index) => (
                  <PreviewChangeRow key={`${change.label}-${index}`} t={t} change={change} />
                ))}
              </ul>
            ) : null}
            {assistant.proposal.preview && !assistant.proposal.preview.currentAvailable ? (
              <p className="mt-2 flex items-start gap-1.5 text-[11px] text-foreground">
                <AlertTriangle className="mt-0.5 size-3 shrink-0 text-warning" aria-hidden="true" />
                <span>{t("admin.assistant.preview.currentUnavailable")}</span>
              </p>
            ) : assistant.proposal.preview?.changes.length ? (
              <p className="mt-2 text-[11px] text-muted-foreground">{t("admin.assistant.preview.currentAsOf")}</p>
            ) : null}
            {assistant.proposal.preview?.notes.length ? (
              <ul className="mt-1.5 space-y-1">
                {assistant.proposal.preview.notes.map((note, index) => (
                  <li key={`${note.code}-${index}`} className="flex items-start gap-1.5 text-[11px] text-foreground">
                    <AlertTriangle className="mt-0.5 size-3 shrink-0 text-warning" aria-hidden="true" />
                    <span>
                      {t(`admin.assistant.preview.note.${note.code}` as StringKey, { count: note.count ?? 0 })}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
            {/* The exact call stays on the card for audit, folded behind the
                readable preview when there is one. Credential-shaped fields
                and data-URI payloads are redacted in the display copy; the
                signed arguments the confirmation runs are untouched. Code
                is LTR in both languages and wraps rather than clipping. */}
            {assistant.proposal.preview ? (
              <details className="mt-2">
                <summary className="cursor-pointer text-[11px] font-medium text-muted-foreground">
                  {t("admin.assistant.preview.rawArguments")}
                </summary>
                <pre
                  dir="ltr"
                  style={{ unicodeBidi: "isolate", overflowWrap: "anywhere" }}
                  className="mt-1.5 rounded-xs bg-background/60 p-2 text-start text-[11px] leading-snug whitespace-pre-wrap break-words"
                >
                  {assistant.proposal.call.name}(
                  {JSON.stringify(redactProposalArgsForDisplay(assistant.proposal.call.arguments), null, 2)})
                </pre>
              </details>
            ) : (
              <pre
                dir="ltr"
                style={{ unicodeBidi: "isolate", overflowWrap: "anywhere" }}
                className="mt-2 rounded-xs bg-background/60 p-2 text-start text-[11px] leading-snug whitespace-pre-wrap break-words"
              >
                {assistant.proposal.call.name}(
                {JSON.stringify(redactProposalArgsForDisplay(assistant.proposal.call.arguments), null, 2)})
              </pre>
            )}
            <div className="mt-2 flex gap-2">
              <Button
                size="sm"
                variant={assistant.proposal.preview?.kind === "delete" ? "destructive" : "default"}
                onClick={() => {
                  haptic("light");
                  void assistant.confirm();
                }}
                disabled={assistant.busy}
              >
                {assistant.busy ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />}
                <span className="ms-1">{t("admin.assistant.confirm")}</span>
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  haptic("selection");
                  assistant.cancel();
                }}
                disabled={assistant.busy}
              >
                <X className="size-4" />
                <span className="ms-1">{t("admin.assistant.cancel")}</span>
              </Button>
            </div>
            <p className="mt-2 text-[11px] text-muted-foreground">{t("admin.assistant.confirmNote")}</p>
          </div>
        ) : null}

        {assistant.busy ? (
          // A live region, so the phase changes are announced as they happen;
          // the spinner stops for reduced motion and the words carry it.
          <div role="status" aria-live="polite" className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-3 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            <span>{activityLabel(t, assistant.activity)}</span>
          </div>
        ) : null}
        {assistant.error ? <p className="text-xs text-destructive">{assistant.error}</p> : null}
      </div>

      {/* Contextual quick actions for the page under the window. A chip only
          sends its ready-made prompt as a normal turn - reads run, writes
          still wait on the confirmation card. The row stays above the
          composer (not just in the empty state) so navigating to another
          admin page swaps in that page's actions mid-conversation. While a
          turn runs, a proposal waits, or the history restores, the row stays
          mounted but disabled and dimmed: unmounting it would jump the
          composer up and drop focus from the chip just pressed. */}
      <div className={cn("border-t border-border px-2 pt-2 transition-opacity", chipsDisabled && "opacity-50")}>
        <AnimatePresence mode="wait" initial={false}>
          <Motion.div
            key={chipSet.context}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            // The exiting row must not take clicks: its prompts belong to the
            // page just left, and mode="wait" keeps it on screen fading.
            exit={{ opacity: 0, y: -4, pointerEvents: "none", transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.standard } }}
            transition={MOTION_SPRING.snappy}
            className="flex flex-wrap gap-1.5"
          >
            {chipSet.chips.map((chip) => (
              <Motion.button
                key={chip.id}
                type="button"
                disabled={chipsDisabled}
                whileTap={chipsDisabled ? undefined : { scale: 0.97 }}
                onClick={() => {
                  haptic("light");
                  void assistant.send(t(chip.promptKey));
                }}
                className={cn(
                  "rounded-full border border-border px-3 py-1.5 text-xs whitespace-nowrap transition-colors",
                  chipsDisabled ? "cursor-not-allowed" : "hover:bg-muted active:bg-muted/80",
                )}
              >
                {t(chip.labelKey)}
              </Motion.button>
            ))}
          </Motion.div>
        </AnimatePresence>
      </div>

      <div className="p-2">
        <div className="flex items-end gap-2">
          {/* Held until the stored conversation has been read: typing into an
              empty window while the restore lands would lose the turn. */}
          <Textarea aria-label={t("admin.assistant.placeholder")}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                submit();
              }
            }}
            rows={3}
            disabled={assistant.restoring}
            placeholder={t("admin.assistant.placeholder")}
            className="min-h-[60px] resize-none text-sm"
          />
          <Button
            size="icon"
            onClick={submit}
            disabled={chipsDisabled || !draft.trim()}
            aria-label={t("admin.assistant.send")}
          >
            <Send className="size-4" />
          </Button>
        </div>
      </div>
      </div>
    </>
  );
}
