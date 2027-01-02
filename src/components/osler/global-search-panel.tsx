"use client";

/**
 * GlobalSearchPanel — content of the global search popover / sheet.
 *
 * Renders a single search input plus grouped results. The parent (AppShell)
 * owns the open/close state and supplies `onSelect` to dispatch navigation.
 *
 * The panel fetches the search index lazily on first open and re-uses it
 * for every subsequent keystroke. Results are grouped by kind and rendered
 * with kind-specific icons.
 */

import { readLocal, writeLocal, removeLocal } from "@/lib/osler/local";
import * as React from "react";
import { m as Motion } from "framer-motion";
import {
  Search as SearchIcon,
  BookOpen,
  ListChecks,
  Layers,
  Activity,
  Video as VideoIcon,
  NotebookPen,
  Settings as SettingsIcon,
  CornerDownLeft,
  ArrowRight,
  X,
  FileQuestion,
  FileText,
  LifeBuoy,
  RotateCw,
  Blocks,
  FolderHeart,
  type LucideIcon,
} from "lucide-react";
import {
  loadSearchIndex,
  searchAll,
  groupResults,
  localiseResultTitle,
  localiseResultSubtitle,
  localiseResultMeta,
  filterByView,
  SEARCH_GROUP_LABEL_KEY,
  type SearchResult,
  type SearchKind,
} from "@/lib/osler/search";
import { VIEW_PLACEHOLDER_KEY } from "@/lib/osler/search/placeholder-keys";
import { searchQuestions, type QuestionSearch } from "@/lib/osler/search-remote";
import { accountScopedKey } from "@/lib/osler/storage";
import { useI18n } from "./i18n-provider";
import type { StringKey } from "@/lib/osler/i18n";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { Skeleton } from "@/components/ui/skeleton";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import { eligibleSurfaceActions, localizedText, usePluginSurfaces } from "@plugins/_host/surfaces";

/**
 * Max rows rendered per result group. Ultra-short queries can match hundreds
 * of items; mounting them all in one frame hitches the panel open/update.
 */
const MAX_RESULTS_PER_GROUP = 8;

interface GlobalSearchPanelProps {
  /** Called when the user picks a result. Parent closes the panel. */
  onSelect: (r: SearchResult) => void;
  /** Current view — filters results to only kinds relevant to this view. */
  view?: string;
  /** Optional: autofocus the input on mount. */
  autoFocus?: boolean;
  /** Optional: render with extra padding (used inside mobile sheet). */
  variant?: "popover" | "sheet" | "spotlight";
  /** Keystrokes typed while the panel chunk was still loading (AppShell
   *  buffers them); they seed — and keep seeding until the input takes
   *  focus — so opening search and typing immediately loses nothing. */
  seedQuery?: string;
}

const KIND_ICON: Record<SearchKind, LucideIcon> = {
  ticket: LifeBuoy,
  question: FileQuestion,
  article: BookOpen,
  pdf: FileText,
  qbank: ListChecks,
  flashcard: Layers,
  osce: Activity,
  video: VideoIcon,
  note: NotebookPen,
  setting: SettingsIcon,
  plugin: Blocks,
  mycontent: FolderHeart,
  nav: ArrowRight,
};

export function GlobalSearchPanel({
  onSelect,
  view,
  autoFocus = true,
  variant = "popover",
  seedQuery = "",
}: GlobalSearchPanelProps) {
  const { t, lang, rtl } = useI18n();
  const pluginSurfaces = usePluginSurfaces();
  // Owned here, not in AppShell: every keystroke used to re-render the
  // entire shell (nav, bars, and the mounted view behind the panel). The
  // popover/sheet unmounts on close, so the query resets naturally.
  const [query, setQuery] = React.useState(seedQuery);
  const [kindFilter, setKindFilter] = React.useState<SearchKind | null>(null);
  const [index, setIndex] = React.useState<SearchResult[] | null>(null);
  const [loading, setLoading] = React.useState(false);
  // A failed index load is its own state. It used to fall through to the
  // "No results for <query>" branch, which told a student the app does not have
  // the topic when in truth the app could not look. Kept apart from `loading`
  // and from an empty result, and rendered as a failure with a retry.
  const [indexFailed, setIndexFailed] = React.useState(false);
  const [indexNonce, setIndexNonce] = React.useState(0);
  // Question search runs on the Worker. Same rule: failed, not built, and
  // matched nothing are three different answers.
  const [remote, setRemote] = React.useState<
    | { state: "idle" | "loading" | "no-cloud" | "failed" }
    | { state: "ok"; result: Extract<QuestionSearch, { ok: true }> }
  >({ state: "idle" });
  const [remoteNonce, setRemoteNonce] = React.useState(0);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const listRef = React.useRef<HTMLDivElement | null>(null);
  const [activeIdx, setActiveIdx] = React.useState(0);
  // Recent picks — local-only, max 5. Gives the desktop popover something
  // useful before the first keystroke (previously hint text only).
  const [recent, setRecent] = React.useState<SearchResult[]>([]);
  React.useEffect(() => {
    try {
      const raw = readLocal(accountScopedKey("osler-search-recent"));
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          // Recents saved before PDFs had their own kind still say
          // "article" — reclassify by file so the icon/filter agree.
          // The haystack is never part of a recent pick: it is the full
          // searchable text (a My Content article body, a note preview),
          // and persisting it copied private content into localStorage
          // where it survived deleting the item and uninstalling the
          // plugin. Strip it on load and rewrite legacy rows clean.
          const cleaned = parsed.slice(0, 5).map((r: SearchResult) => ({
            ...(r.kind === "article" && r.payload?.type === "article" && /\.pdf$/i.test(r.payload.file)
              ? { ...r, kind: "pdf" as const }
              : r),
            _haystack: "",
          }));
          setRecent(cleaned);
          if (JSON.stringify(cleaned) !== raw) {
            writeLocal(accountScopedKey("osler-search-recent"), JSON.stringify(cleaned));
          }
        }
      }
    } catch {}
  }, []);

  const persistRecent = React.useCallback((item: SearchResult) => {
    setRecent((prev) => {
      const next = [{ ...item, _haystack: "" }, ...prev.filter((r) => r.id !== item.id)].slice(0, 5);
      try {
        writeLocal(accountScopedKey("osler-search-recent"), JSON.stringify(next));
      } catch {}
      return next;
    });
  }, []);

  const handleSelect = React.useCallback((r: SearchResult) => {
    haptic("selection");
    persistRecent(r);
    onSelect(r);
  }, [onSelect, persistRecent]);

  const clearRecent = React.useCallback(() => {
    setRecent([]);
    try {
      removeLocal(accountScopedKey("osler-search-recent"));
    } catch {}
  }, []);

  // Lazy-load the search index on first mount, and again after a retry.
  React.useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setIndexFailed(false);
    loadSearchIndex()
      .then((idx) => {
        if (cancelled) return;
        setIndex(idx);
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setIndex(null);
        setIndexFailed(true);
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [indexNonce]);

  // Question search: debounced, cancelled by the next keystroke, and never
  // allowed to turn a failure into an empty list.
  React.useEffect(() => {
    const q = query.trim();
    // Articles/PDFs filter: the Worker question search cannot contribute,
    // so do not spend the request (or flash its notices) at all.
    if (q.length < 2 || (kindFilter !== null && kindFilter !== "question")) {
      setRemote({ state: "idle" });
      return;
    }
    const controller = new AbortController();
    setRemote({ state: "loading" });
    const timer = setTimeout(() => {
      searchQuestions(q, { signal: controller.signal }).then((result) => {
        if (controller.signal.aborted) return;
        if (result.ok) setRemote({ state: "ok", result });
        else setRemote({ state: result.reason === "no-cloud" ? "no-cloud" : "failed" });
      });
    }, 220);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, remoteNonce, kindFilter]);

  // Buffered keystrokes keep arriving until the input owns focus; mirror
  // them in. Once focused the shell stops buffering, so this never fights
  // the user's own typing.
  const seedRef = React.useRef(seedQuery);
  React.useEffect(() => {
    if (seedQuery === seedRef.current) return;
    seedRef.current = seedQuery;
    if (document.activeElement !== inputRef.current) setQuery(seedQuery);
  }, [seedQuery]);

  // Autofocus on mount (popover mounts fresh every time it opens). Layout
  // effect, not passive: focus must land before the next keystroke can,
  // and a passive effect runs after paint — long enough, on a busy main
  // thread, for typed characters to hit the page behind the panel.
  React.useLayoutEffect(() => {
    // preventScroll keeps WebKit from scrolling the LAYOUT viewport when the
    // keyboard opens — it scrolls the wrong viewport on iOS/PWA (skill:
    // ios-keyboard-viewport).
    if (autoFocus) inputRef.current?.focus({ preventScroll: true });
  }, [autoFocus]);

  // The index scan depends only on the query: switching a quick-filter
  // chip re-filters the cached hits instead of rescanning thousands of rows.
  const localHits = React.useMemo(() => {
    if (!index || !query.trim()) return [];
    return searchAll(index, query);
  }, [index, query]);

  const results = React.useMemo(() => {
    // Empty-query browse of one kind: cap while collecting so grouping
    // never walks thousands of rows to render eight.
    const browse: SearchResult[] = [];
    if (index && !query.trim() && kindFilter && kindFilter !== "question") {
      for (const r of index) {
        if (r.kind !== kindFilter) continue;
        browse.push(r);
        if (browse.length >= MAX_RESULTS_PER_GROUP) break;
      }
    }
    const local = query.trim() ? localHits : browse;
    // Server hits and local hits are one list by the time anything is grouped:
    // the student does not care which half answered.
    const questions = remote.state === "ok" && (kindFilter === null || kindFilter === "question")
      ? remote.result.items
      : [];
    // Plugin search entries: static declared items matched locally —
    // no maker call on keystroke, capped at 4 rows.
    const q = query.trim().toLowerCase();
    const pluginHits: SearchResult[] = q && (kindFilter === null || kindFilter === "plugin")
      ? pluginSurfaces.searchItems
          .filter((item) => {
            const haystack = [
              item.label.en, item.label.ar,
              item.description?.en ?? "", item.description?.ar ?? "",
              ...(item.keywords?.en ?? []), ...(item.keywords?.ar ?? []),
              item.pluginName?.en ?? "", item.pluginName?.ar ?? "",
            ].join(" ").toLowerCase();
            return q.split(/\s+/).every((word) => haystack.includes(word));
          })
          .slice(0, 4)
          .map((item) => ({
            kind: "plugin" as const,
            id: `plugin:${item.pluginId}:${item.id}`,
            title: localizedText(item.label, lang),
            subtitle: localizedText(item.description, lang) || undefined,
            meta: localizedText(item.pluginName, lang) || undefined,
            payload: { type: "plugin" as const, pluginId: item.pluginId!, actionId: item.actionId },
            _haystack: "",
          }))
      : [];
    // Plugin commands (command.palette surface): declared actions
    // matched locally by label/plugin name, capped at 4 rows. They
    // run through the same dispatch as search entries, bound to the
    // command-palette permission + toggle server-side.
    const commandHits: SearchResult[] = q && (kindFilter === null || kindFilter === "plugin")
      ? eligibleSurfaceActions(pluginSurfaces.actions, "commandPalette")
          .filter((action) => {
            const haystack = [
              action.label.en, action.label.ar,
              action.description?.en ?? "", action.description?.ar ?? "",
              action.pluginName?.en ?? "", action.pluginName?.ar ?? "",
            ].join(" ").toLowerCase();
            return q.split(/\s+/).every((word) => haystack.includes(word));
          })
          .slice(0, 4)
          .map((action) => ({
            kind: "plugin" as const,
            id: `plugin-command:${action.pluginId}:${action.id}`,
            title: localizedText(action.label, lang),
            subtitle: localizedText(action.description, lang) || undefined,
            meta: localizedText(action.pluginName, lang) || undefined,
            payload: { type: "plugin" as const, pluginId: action.pluginId!, actionId: action.id, surface: "commandPalette" as const },
            _haystack: "",
          }))
      : [];
    const base = [...questions, ...local, ...pluginHits, ...commandHits];
    // Browse chips filter by content kind directly — typing a translated
    // label into the query matched only the nav row, never the content.
    const scoped = kindFilter ? base.filter((r) => r.kind === kindFilter) : base;
    // A browse chip is an explicit kind choice — sub-view filters would drop
    // that kind on pages like Library and make the chip appear broken.
    return kindFilter ? scoped : filterByView(scoped, view);
  }, [index, query, view, kindFilter, remote, localHits, pluginSurfaces, lang]);

  const grouped = React.useMemo(() => groupResults(results), [results]);
  // Browse collects only the first page; count the rest so the overflow
  // line can say how much typing would narrow.
  const browseHidden = React.useMemo(() => {
    if (!index || query.trim() || !kindFilter || kindFilter === "question") return 0;
    let total = 0;
    for (const r of index) if (r.kind === kindFilter) total += 1;
    return Math.max(0, total - MAX_RESULTS_PER_GROUP);
  }, [index, query, kindFilter]);

  // Cap rows per group: an ultra-short query can otherwise match hundreds of
  // items and mount them all in one frame (visible hitch when the panel
  // opens/updates). The overflow line tells the user to keep typing.
  const visibleGroups = React.useMemo(
    () =>
      grouped.map((g) => ({
        ...g,
        items: g.items.slice(0, MAX_RESULTS_PER_GROUP),
        hidden: Math.max(0, g.items.length - MAX_RESULTS_PER_GROUP) + (g.kind === kindFilter ? browseHidden : 0),
      })),
    [grouped, browseHidden, kindFilter],
  );

  // Flat list of results for keyboard navigation (preserves group order).
  const flat = React.useMemo(() => visibleGroups.flatMap((g) => g.items), [visibleGroups]);

  // "1 result(s)" is not a sentence in either language, and Arabic needs
  // four forms (نتيجة واحدة / نتيجتان / ٣ نتائج / ١١ نتيجة). Pick by the
  // language's own plural rules instead of one string for every count.
  const countLabel = React.useMemo(() => {
    const category = new Intl.PluralRules(lang).select(results.length);
    const key = {
      one: "search.countResultsOne",
      two: "search.countResultsTwo",
      few: "search.countResultsFew",
    }[category as "one" | "two" | "few"] ?? "search.countResultsOther";
    return t(key as never, { n: results.length });
  }, [lang, results.length, t]);

  // Combobox semantics: the input owns the listbox, arrow keys move the
  // active option without moving focus, and aria-activedescendant is how a
  // screen reader hears which row Enter would open. Without it the
  // highlight was visual only.
  const listId = `osler-search-${React.useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const hasOptions = flat.length > 0 || (!query && !kindFilter && recent.length > 0);
  const activeOptionId = hasOptions ? `${listId}-option-${activeIdx}` : undefined;

  // Reset active index when the query or kind filter changes.
  React.useEffect(() => { setActiveIdx(0); }, [query, kindFilter]);
  // Async results can replace the list under a stale index; Enter must
  // never target a row that no longer exists.
  React.useEffect(() => {
    setActiveIdx((i) => Math.min(i, Math.max(0, flat.length - 1)));
  }, [flat.length]);

  // True when the last active-index change came from the keyboard. Hovering
  // rows also moves the highlight (for mouse users) but must not yank the
  // scroll position — only keyboard travel scrolls the list.
  const keyNavRef = React.useRef(false);

  // Keyboard nav: ↑/↓ to move, Enter to select, Escape handled by parent.
  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // With an empty query the results list is empty but the Recent list is
    // navigable, so clamp against whichever list is currently rendered.
    const maxIdx = Math.max(
      (flat.length > 0 ? flat.length : (!query && !kindFilter ? recent.length : 0)) - 1,
      0,
    );
    if (e.key === "ArrowDown") {
      e.preventDefault();
      keyNavRef.current = true;
      setActiveIdx((i) => Math.min(i + 1, maxIdx));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      keyNavRef.current = true;
      setActiveIdx((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      const r = flat[activeIdx] ?? (recent.length > 0 && !query && !kindFilter ? recent[Math.min(activeIdx, recent.length - 1)] : undefined);
      if (r) {
        handleSelect(r);
      }
    }
  };

  // Scroll the active row into view when it changes.
  React.useEffect(() => {
    if (!keyNavRef.current) return;
    keyNavRef.current = false;
    const list = listRef.current;
    if (!list) return;
    const el = list.querySelector<HTMLElement>(`[data-idx="${activeIdx}"]`);
    if (el) el.scrollIntoView({ block: "nearest" });
  }, [activeIdx]);

  /**
   * Everything the panel has to say that is not a result.
   *
   * The order matters. A failure is stated before any "nothing found" text can
   * be read, and a failure is stated even when the OTHER half of search did
   * return rows — half a result set presented as a whole is how a student
   * concludes the app does not have the topic.
   */
  const retryButton = (onClick: () => void) => (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs font-medium hover:bg-muted/60 transition-colors"
    >
      <RotateCw className="size-3" />
      {t("search.questionsRetry")}
    </button>
  );

  const notices = (
    <>
      {indexFailed && (
        <div className="mx-2 mb-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive flex items-center gap-2">
          <span className="flex-1">{t("search.indexFailed")}</span>
          {retryButton(() => setIndexNonce((n) => n + 1))}
        </div>
      )}
      {(kindFilter === null || kindFilter === "question") && remote.state === "failed" && (
        <div className="mx-2 mb-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive flex items-center gap-2">
          <span className="flex-1">{t("search.questionsFailed")}</span>
          {retryButton(() => setRemoteNonce((n) => n + 1))}
        </div>
      )}
      {!indexFailed && (kindFilter === null || kindFilter === "question") && remote.state === "ok" && !remote.result.built && query.trim().length >= 2 && (
        <div className="mx-2 mb-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          {t("search.questionsNotSetUp")}
        </div>
      )}
      {(kindFilter === null || kindFilter === "question") && remote.state === "ok" && remote.result.corrected.length > 0 && (
        <div className="mx-2 mb-2 text-xs text-muted-foreground">
          {t("search.showingFor", { term: remote.result.corrected.join(", ") })}
        </div>
      )}
    </>
  );

  const placeholderKey = (VIEW_PLACEHOLDER_KEY[view ?? "dashboard"] ?? "search.globalPlaceholder") as StringKey;
  const isSheet = variant === "sheet";
  const isSpotlight = variant === "spotlight";
  const placeholder = isSpotlight ? t("spotlight.placeholder") : t(placeholderKey);
  const padCls = isSheet ? "p-4" : "p-3";

  let runningIdx = -1; // flat index as we render groups

  return (
    <div className="flex flex-col h-full">
      {/* Input row — taller + more touch-friendly on mobile sheet */}
      <div className={cn("border-b border-border", padCls)}>
        <div className={cn(
          "flex items-center gap-2 rounded-lg transition-shadow focus-within:ring-2 focus-within:ring-primary/20",
          isSheet && "px-3 h-11 bg-muted/40 border border-border",
        )}>
          <SearchIcon className="size-4 text-muted-foreground shrink-0" />
          <input
            ref={inputRef}
            value={query}
            // The Worker refuses q over 200 chars instead of clipping it
            // to a different search; cap the box at the same bound.
            maxLength={200}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={placeholder}
            aria-label={placeholder}
            role="combobox"
            aria-expanded={hasOptions}
            aria-controls={hasOptions ? listId : undefined}
            aria-activedescendant={activeOptionId}
            aria-autocomplete="list"
            // iOS keyboard: Search return key, and no autocorrect /
            // autocapitalization fighting the query.
            enterKeyHint="search"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            className={cn(
              "flex-1 bg-transparent outline-none focus-visible:outline-none placeholder:text-muted-foreground min-w-0",
              isSpotlight ? "text-lg py-2" : isSheet ? "text-base" : "text-base lg:text-sm",
            )}
          />
          {query || kindFilter ? (
            <button
              type="button"
              onClick={() => { setQuery(""); setKindFilter(null); inputRef.current?.focus({ preventScroll: true }); }}
              className="flex size-7 -me-1 items-center justify-center rounded-full bg-muted osler-touch-target text-muted-foreground hover:bg-muted-foreground/20 hover:text-foreground shrink-0 transition-colors"
              aria-label={t("search.clear")}
            >
              <X className="size-3.5" />
            </button>
          ) : (
            <kbd className="text-2xs px-1.5 py-0.5 rounded-xs border border-border text-muted-foreground shrink-0 hidden sm:inline-block">
              ESC
            </kbd>
          )}
        </div>
      </div>

      {/* Quick filters: questions / articles / PDFs, always visible so a
          typed query can be narrowed without clearing it first. */}
      <div className="flex flex-wrap gap-1.5 border-b border-border px-3 py-2" role="group" aria-label={t("search.quickFilters")}>
        {([
          { kind: null, label: t("search.filterAll") },
          { kind: "question", label: t("search.group.questions") },
          { kind: "article", label: t("search.group.articles") },
          { kind: "pdf", label: t("search.group.pdfs") },
        ] as Array<{ kind: SearchKind | null; label: string }>).concat(
          kindFilter && !["question", "article", "pdf"].includes(kindFilter)
            ? [{ kind: kindFilter, label: t(SEARCH_GROUP_LABEL_KEY[kindFilter]) }]
            : [],
        ).map((chip) => (
          <button
            key={chip.kind ?? "all"}
            type="button"
            aria-pressed={kindFilter === chip.kind}
            onClick={() => { haptic("selection"); setKindFilter(chip.kind); inputRef.current?.focus({ preventScroll: true }); }}
            className={cn(
              "min-h-8 rounded-full border px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
              kindFilter === chip.kind
                ? "border-primary/50 bg-primary-soft text-foreground"
                : "border-border bg-card text-muted-foreground hover:border-primary/40 hover:text-foreground",
            )}
          >
            {chip.label}
          </button>
        ))}
      </div>

      {/* Results — taller rows on mobile sheet for better touch targets */}
      <div ref={listRef} className={cn(
        "flex-1 overflow-y-auto osler-scroll",
        isSheet ? "min-h-0" : "max-h-[60vh] min-h-[120px]",
        "p-2",
      )}>
        {loading ? (
          <div className="space-y-2 p-1">
            {[0, 1, 2].map((i) => (
              <div key={i} className={cn("flex items-center gap-3 rounded-md", isSheet ? "px-2 py-3" : "px-2 py-2")}>
                <Skeleton className="size-8 rounded-lg shrink-0" />
                <div className="flex-1 flex flex-col gap-1.5">
                  <Skeleton className="h-3.5 w-1/2" />
                  <Skeleton className="h-2.5 w-1/3" />
                </div>
              </div>
            ))}
          </div>
        ) : !query && !kindFilter ? (
          /* Empty state — quick-access category chips on every form factor
             (previously mobile-sheet only) plus recent picks, so the panel
             is useful on first open even without a query. */
          <div className="px-2 py-4 space-y-4">
            {/* The keyboard shortcut is a desktop affordance; the phone
                sheet is opened by tapping the search pill, so the Ctrl+K
                tip there only teaches a gesture the device cannot make. */}
            {!isSheet && !isSpotlight && (
              <p className="text-xs text-muted-foreground px-2">{t("search.globalHint")}</p>
            )}
            {recent.length > 0 && (
              <div>
                <div className="flex items-center justify-between px-2 mb-2">
                  <span className="text-2xs uppercase tracking-wider text-muted-foreground font-medium">
                    {t("search.recent")}
                  </span>
                  <button
                    type="button"
                    onClick={clearRecent}
                    className="text-2xs text-muted-foreground hover:text-foreground transition-colors"
                  >
                    {t("search.clear")}
                  </button>
                </div>
                <div className="space-y-0.5" role="listbox" id={listId} aria-label={t("search.recent")}>
                  {recent.filter((r) => r.kind !== "mycontent"
                        || pluginSurfaces.enabledPluginIds?.includes("osler.my-content")).map((r, i) => {
                    const Icon = KIND_ICON[r.kind] ?? SearchIcon;
                    const subtitle = localiseResultSubtitle(r, t);
                    const meta = localiseResultMeta(r, t, lang);
                    return (
                      <div
                        key={r.id}
                        role="option"
                        id={`${listId}-option-${i}`}
                        aria-selected={i === activeIdx}
                        data-idx={i}
                        onClick={() => handleSelect(r)}
                        onMouseEnter={() => {
                          keyNavRef.current = false;
                          setActiveIdx(i);
                        }}
                        className={cn(
                          "w-full cursor-pointer text-start px-2 rounded-lg transition-colors flex items-center gap-3",
                          isSheet ? "py-2.5" : "py-2",
                          i === activeIdx ? "bg-primary/10 text-foreground" : "hover:bg-muted/60",
                        )}
                      >
                        <span className={cn(
                          "rounded-lg bg-muted/60 flex items-center justify-center shrink-0",
                          isSheet ? "size-8" : "size-7",
                        )}>
                          <Icon className={cn("text-muted-foreground", isSheet ? "size-4" : "size-3.5")} />
                        </span>
                        <div className="flex-1 min-w-0">
                          <div className="text-sm font-medium truncate">{localiseResultTitle(r, t, lang)}</div>
                          {(subtitle || meta) && (
                            <div className="text-xs text-muted-foreground truncate">
                              {[subtitle, meta].filter(Boolean).join(" · ")}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
            {isSpotlight && index && (
              <div>
                <div className="text-2xs uppercase tracking-wider text-muted-foreground font-medium px-2 mb-2">
                  {t("spotlight.quickActions")}
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {index.filter((r) => r.kind === "nav").map((r) => (
                    <button
                      key={r.id}
                      type="button"
                      onClick={() => { haptic("selection"); handleSelect(r); }}
                      className="flex items-center gap-2.5 px-3 py-3 rounded-xl border border-border bg-card hover:border-primary/40 hover:bg-primary/5 transition-colors text-sm font-medium"
                    >
                      <span className="size-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                        <ArrowRight className="size-4 rtl:-scale-x-100" />
                      </span>
                      <span className="truncate">{localiseResultTitle(r, t, lang)}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div>
              <div className="text-2xs uppercase tracking-wider text-muted-foreground font-medium px-2 mb-2">
                {t("search.browse")}
              </div>
              <div className={cn("grid gap-2", isSheet ? "grid-cols-2" : "grid-cols-2")}>
                {([
                  { kind: "qbank", icon: ListChecks, label: t("nav.qbank") },
                  { kind: "article", icon: BookOpen, label: t("nav.library") },
                  { kind: "pdf", icon: FileText, label: t("search.group.pdfs") },
                  { kind: "flashcard", icon: Layers, label: t("nav.flashcards") },
                  { kind: "video", icon: VideoIcon, label: t("nav.videos") },
                ] as const).map((cat) => {
                  const CatIcon = cat.icon;
                  return (
                    <button
                      key={cat.kind}
                      type="button"
                      onClick={() => {
                        haptic("selection");
                        setQuery("");
                        setKindFilter(cat.kind);
                        // Like the quick-filter chips: browsing a kind is
                        // the start of typing, so hand focus back to the
                        // input instead of leaving it on the tile, where
                        // keystrokes go nowhere and Enter re-taps the tile.
                        inputRef.current?.focus({ preventScroll: true });
                      }}
                      className="flex items-center gap-2.5 px-3 py-3 rounded-xl border border-border bg-card hover:border-primary/40 hover:bg-primary/5 transition-colors text-sm font-medium"
                    >
                      <span className="size-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                        <CatIcon className="size-4" />
                      </span>
                      <span className="truncate">{cat.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        ) : flat.length === 0 ? (
          <div>
            {notices}
            {/* "No results" is only ever said when search actually ran. A
                failed local index or a failed server search already has its
                own line above, and saying "no results" underneath it would
                claim the topic is absent when we could not look. */}
            {!indexFailed && remote.state !== "failed" ? (
              <div className="px-3 py-8 text-center text-sm text-muted-foreground">
                {kindFilter === "question" && query.trim().length < 2
                  ? t("search.questionsPrompt")
                  : query ? t("search.noResults", { query }) : t("search.noResultsEmpty")}
              </div>
            ) : (
              <div className="pb-6" />
            )}
          </div>
        ) : (
          // Groups are enter-only: an exit fade here flickered while typing
          // (a group vanishing at one keystroke and rematching at the next
          // faded out and back in instead of swapping cleanly).
          <div className="space-y-3">
              {notices}
              <div role="listbox" id={listId} aria-label={placeholder} className="space-y-3">
              {visibleGroups.map((group) => {
                const Icon = KIND_ICON[group.kind];
                return (
                  <Motion.div
                    key={group.kind}
                    role="group"
                    aria-label={t(SEARCH_GROUP_LABEL_KEY[group.kind])}
                    initial={{ opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={MOTION_TRANSITION.fast}
                  >
                    <div className="text-2xs uppercase tracking-wider text-muted-foreground px-2 py-1.5 flex items-center gap-1.5">
                      <Icon className="size-3" />
                      {t(SEARCH_GROUP_LABEL_KEY[group.kind])}
                    </div>
                    <div className="space-y-0.5">
                      {group.items.map((r) => {
                        runningIdx += 1;
                        const idx = runningIdx;
                        const isActive = idx === activeIdx;
                        const title = localiseResultTitle(r, t, lang);
                        const subtitle = localiseResultSubtitle(r, t);
                        const meta = localiseResultMeta(r, t, lang);
                        return (
                          <div
                            key={r.id}
                            role="option"
                            id={`${listId}-option-${idx}`}
                            aria-selected={isActive}
                            data-idx={idx}
                            onClick={() => {
                              handleSelect(r);
                            }}
                            onMouseEnter={() => {
                              keyNavRef.current = false;
                              setActiveIdx(idx);
                            }}
                            className={cn(
                              "relative w-full cursor-pointer text-start px-2 rounded-lg transition-colors flex items-center gap-3",
                              isSheet ? "py-2.5" : "py-2",
                              isActive ? "bg-primary/10 text-foreground" : "hover:bg-muted/60",
                            )}
                          >
                            <span className={cn(
                              "rounded-lg bg-muted/60 flex items-center justify-center shrink-0",
                              isSheet ? "size-8" : "size-7",
                            )}>
                              <Icon className={cn("text-muted-foreground", isSheet ? "size-4" : "size-3.5")} />
                            </span>
                            <div className="flex-1 min-w-0">
                              <div className="text-sm font-medium truncate">{title}</div>
                              {(subtitle || meta || r.qid || r.ticketNo) && (
                                <div className="text-xs text-muted-foreground truncate">
                                  {[
                                    // The number is always beside its word: a
                                    // bare "1042" reads as a page or a
                                    // pack-local number, which is the one thing
                                    // the number is there to rule out.
                                    r.qid ? t("qid.question", { n: r.qid }) : null,
                                    r.ticketNo ? t("qid.ticket", { n: r.ticketNo }) : null,
                                    subtitle,
                                    meta,
                                  ].filter(Boolean).join(" · ")}
                                </div>
                              )}
                            </div>
                            {isActive && (
                              <CornerDownLeft
                                className={cn(
                                  "size-3.5 text-muted-foreground shrink-0",
                                  rtl && "rtl-flip-x",
                                )}
                              />
                            )}
                          </div>
                        );
                      })}
                      {group.hidden > 0 && (
                        <div className="px-2 py-1 text-2xs text-muted-foreground">
                          {t("search.moreInGroup", { n: group.hidden })}
                        </div>
                      )}
                    </div>
                  </Motion.div>
                );
              })}
              </div>
          </div>
        )}
      </div>

      {/* Keyboard footer — desktop only (hidden on mobile sheet). The count
          reflects total matches across groups, which can exceed the capped
          rows rendered above. */}
      {/* The count is announced, not just painted: a screen-reader user
          typing in the combobox otherwise hears options appear with no
          idea how many matched. The sheet has no footer, so there the
          live region is visually hidden. */}
      {flat.length > 0 && isSheet && (
        <span className="sr-only" role="status">
          {countLabel}
        </span>
      )}
      {flat.length > 0 && !isSheet && (
        <div className="border-t border-border px-3 py-1.5 text-2xs text-muted-foreground flex items-center gap-3">
          <span className="flex items-center gap-1">
            <kbd className="px-1 py-0.5 rounded-xs border border-border">↑</kbd>
            <kbd className="px-1 py-0.5 rounded-xs border border-border">↓</kbd>
            {t("common.previous")} / {t("common.next")}
          </span>
          <span className="flex items-center gap-1">
            <kbd className="px-1 py-0.5 rounded-xs border border-border">↵</kbd>
            {t("common.confirm")}
          </span>
          <span className="ms-auto" role="status">
            {countLabel}
          </span>
        </div>
      )}
    </div>
  );
}
