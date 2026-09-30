"use client";

import * as React from "react";
import { motion } from "framer-motion";
import {
  Layers,
  RotateCcw,
  Trash2,
  Undo2,
  Check,
  X,
  Clock,
  Sparkles,
  Brain,
  Zap,
  BookOpen,
  ArrowLeft,
  ChevronRight,
  ChevronLeft,
  Lightbulb,
  Folder,
  Download,
  X as XIcon,
  GraduationCap,
  Target,
  TrendingUp,
  CalendarCheck,
  RefreshCw,
  Trophy,
  Info,
  Sliders,
  NotebookPen,
  LifeBuoy,
  SquarePen,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { ENGINE_META, loadContentByUid, collectPackUrls, collectLeafUids, flattenTree, findNodeByUid } from "@/lib/osler/content";
import type {
  AnyContent,
  FlashcardContent,
  ContentTreeNode,
  Flashcard,
  FlashcardImage,
} from "@/lib/osler/types";
import { renderRichText, resolveContentAsset } from "@/lib/osler/richtext";
import { flashcardReview, type CardFontFamily } from "@/lib/osler/storage";
import { formatDueIn, type ReviewRating } from "@/lib/osler/srs";
import { useFlashcardSettings } from "@/hooks/use-flashcard-settings";
import type { RawReviewRecord } from "@/lib/osler/srs";
import type { FlashcardReviewRecord } from "@/lib/osler/storage";
import { useContentTree } from "@/hooks/use-content-tree";
import { useToast } from "@/hooks/use-toast";
import { useShortcutBindings } from "@/hooks/use-shortcuts";
import { isTextInput } from "@/lib/osler/shortcuts";
import { matchSingleChordBinding } from "@/components/osler/qbank/shared";
import { VerticalSnapGallery } from "./vertical-snap-gallery";
import { MOTION_TRANSITION, MOTION_SPRING } from "@/lib/osler/motion";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { haptic } from "@/lib/osler/native";
import { setImmersiveMode } from "./immersive-mode";
import { useI18n } from "./i18n-provider";
import { dirForContent } from "@/lib/osler/i18n";
import { ContentCacheButton } from "./content-cache-button";
import { EmptyState, ComingSoonState, StatTile, ChartCard, HubSkeleton, ContentUnavailableState } from "./ui-primitives";
import { FlashcardSettingsPanel, flashcardWidthClass } from "./flashcard-settings-panel";
import { FlashcardSessionDialog } from "./flashcard-session-dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { NotesPanel } from "@/components/osler/lazy-tools";
import { ReportTicketDialog } from "@/components/osler/report-ticket-dialog";
import type { NotePrefill } from "@/components/osler/notes-panel";
import type { TicketContext } from "@/lib/osler/support";
import { useOslerSession } from "@/lib/osler/session-context";
import { NavigationStack } from "./navigation-stack";
import { useSwipeBackDismiss } from "@/hooks/use-swipe-back-dismiss";
import { useOslerRouter, routeFor } from "@/lib/osler/navigation";
import { ctxLinkAttrs } from "@/lib/osler/deep-link";
import { WalkthroughDialog, isWalkthroughCompleted } from "@/components/osler/walkthrough";
import { downloadBlob } from "@/lib/osler/download";

type ViewMode = "decks" | "study" | "complete";

/** Stable empty node list (see the `tree` binding below). */
const EMPTY_NODES: ContentTreeNode[] = [];

interface FlashcardStudioProps {
  uid?: string | null;
  onExit?: () => void;
  onOpenPack?: (item: ContentTreeNode) => void;
  onNavigateHome?: () => void;
  /** Called when the user swipes back to navigate to the Learn hub. */
  onNavigateBack?: () => void;
}

/** Mutable ref the walkthrough dialog (which lives in the wrapper, so it
 *  survives deck/study mode changes) uses to reach actions only the inner
 *  knows (start a deck, flip the card). */
interface WalkthroughActionBridge {
  current: ((action: string) => void) | null;
}

/** Confirm-before-export dialog for Anki TSV. Exporting used to start the
 *  download immediately while a permanent info card below the buttons
 *  explained the text-only scope — the card ate vertical space on every
 *  folder page whether or not the user ever exports. The explanation now
 *  lives in this dialog, shown only when the Export button is tapped. */
function AnkiExportDialog({
  node,
  exporting,
  onClose,
  onConfirm,
}: {
  node: ContentTreeNode | null;
  exporting: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog open={node !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("flash.anki.title")}</DialogTitle>
          {node && (
            <DialogDescription>
              {t("flash.anki.confirmFor", { title: node.title })}
            </DialogDescription>
          )}
        </DialogHeader>
        <div className="flex items-start gap-2.5 rounded-xl border border-border bg-card p-4">
          <Info className="size-4 shrink-0 mt-0.5 text-info" aria-hidden />
          <div className="min-w-0">
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t("flash.anki.textOnly")}
            </p>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {t("flash.anki.howTo")}
            </p>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={exporting}>
            {t("common.cancel")}
          </Button>
          <Button onClick={onConfirm} loading={exporting}>
            <Download className="size-4" />
            {t("flash.exportAnki")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Due-card counts for every node in the given trees, computed in ONE review-
 *  cache pass. The naive version calls nodeDueCount per rendered deck, and
 *  each call walks the whole hydrated cache — O(decks × cache) per render.
 *  This walks each deck's cards once against a single snapshot instead, and
 *  re-subscribes to review writes so studying updates the grid without a
 *  content reload. Cards resolve through leafContent (populated by the
 *  content-tree warm pass); decks whose bodies haven't landed yet read 0
 *  until they do, exactly like the per-node version. */
function useDeckDueCounts(
  roots: ContentTreeNode[],
  leafContent: Map<string, AnyContent>,
): Map<string, number> {
  const [reviewTick, setReviewTick] = React.useState(0);
  React.useEffect(
    () => flashcardReview.subscribe(() => setReviewTick((t) => t + 1)),
    [],
  );
  return React.useMemo(() => {
    const all: ContentTreeNode[] = roots.flatMap((n) => [n, ...flattenTree(n.items)]);
    return flashcardReview.dueCounts(
      all.map((node) => ({
        uid: node.uid,
        cardIds: collectLeafUids(node).flatMap((uid) => {
          const c = leafContent.get(uid);
          return c?.type === "flashcard"
            ? (c as FlashcardContent).cards.map((card) => card.id)
            : [];
        }),
      })),
    );
  }, [roots, leafContent, reviewTick]);
}

/**
 * Bumps whenever any review is recorded, so scheduler reads that come from an
 * external store (the rate buttons' interval labels) refresh without
 * re-walking the whole review cache on every render.
 */
function useReviewTick(): number {
  const [tick, setTick] = React.useState(0);
  React.useEffect(() => flashcardReview.subscribe(() => setTick((n) => n + 1)), []);
  return tick;
}

export function FlashcardStudio(props: FlashcardStudioProps = {}) {
  const [walkthroughOpen, setWalkthroughOpen] = React.useState(false);
  const walkthroughActions = React.useRef<((action: string) => void) | null>(null);
  // First-time interactive tour for new users. Hub only — a deep-linked
  // deck (?uid) lands inside the study flow where a tour is noise. Delayed
  // so the hub entrance settles before the spotlight appears.
  React.useEffect(() => {
    if (!props.uid && !isWalkthroughCompleted("flashcards")) {
      const t = setTimeout(() => setWalkthroughOpen(true), 1200);
      return () => clearTimeout(t);
    }
  }, []); // mount-time check, mirroring the other hub tours
  return (
    <>
      <FlashcardStudioInner {...props} walkthroughActions={walkthroughActions} />
      <WalkthroughDialog
        tour="flashcards"
        open={walkthroughOpen}
        onOpenChange={setWalkthroughOpen}
        onAction={(action) => walkthroughActions.current?.(action)}
      />
    </>
  );
}

const FLASHCARD_COLOR = ENGINE_META.flashcard.color;

/** Interval, in days, past which a card counts as "mature".
 *
 *  Anki's default, and the same threshold most SRS dashboards use: below three
 *  weeks a card is still being consolidated and will come back soon, so calling
 *  it learned overstates things. Deliberately a module constant rather than a
 *  setting — it is a definition, not a preference, and a number the student can
 *  change is a number that stops meaning anything across their devices. */
const MATURE_INTERVAL_DAYS = 21;

const SUBDECK_ICONS: Record<string, string> = {
  cardiology: "heart",
  neurology: "brain",
  pulmonology: "lungs",
  pharmacology: "pill",
  gastroenterology: "stomach",
};

/* ── Rich-text rendering (shared renderer) ────────────────────────────── */

/**
 * Card markdown goes through the same safe subset renderer as QBank/OSCE
 * (`renderRichText`): bold / italic / inline-code / links / line-breaks plus
 * inline `![alt](src)` images resolved against the pack's `images/` folder.
 */
function renderCardMarkdown(text: string, packPath: string): string {
  return renderRichText(text ?? "", "flashcard", packPath);
}

/** Normalize the `image` / `backImage` field to an array of image objects.
 *  Accepts the canonical `{ src }` shape plus legacy string forms (`"ecg.png"`
 *  or `["a.png", { src: "b.png" }]`) that older packs and API payloads still
 *  carry — without this a bare string lands in `renderImages` as an object
 *  with `src === undefined` and the face renders a broken `<img>`. Entries
 *  without a usable `src` are dropped. */
function asImageList(
  field: unknown,
): FlashcardImage[] {
  if (!field) return [];
  const raw = Array.isArray(field) ? field : [field];
  const out: FlashcardImage[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      if (entry.trim()) out.push({ src: entry });
    } else if (entry && typeof entry === "object") {
      const src = (entry as FlashcardImage).src;
      if (typeof src === "string" && src.trim()) out.push(entry as FlashcardImage);
    }
  }
  return out;
}

/* ── Anki export helpers ──────────────────────────────────────────────── */

/**
 * Take a resolved asset URL/path and return the bare filename Anki uses to
 * reference media in its collection.media folder (e.g. `/osler-content/.../ecg.png`
 * → `ecg.png`). Absolute http(s) URLs and data URIs are returned untouched so
 * Anki can fetch/inline them directly.
 */
function ankiMediaRef(resolved: string): string {
  if (/^https?:\/\//.test(resolved) || resolved.startsWith("data:")) return resolved;
  const clean = resolved.split(/[?#]/)[0];
  const parts = clean.split("/");
  return parts[parts.length - 1] || clean;
}

/**
 * Convert a card's markdown to HTML suitable for an Anki field. Delegates to
 * the shared renderer with an `imageSrc` hook that rewrites resolved image
 * URLs to bare media filenames ({@link ankiMediaRef}) so they line up with
 * files placed in Anki's collection.media folder.
 */
function markdownToAnkiHtml(text: string, packPath: string): string {
  return renderRichText(text ?? "", "flashcard", packPath, { imageSrc: ankiMediaRef });
}

/** Escape a string for safe use inside a double-quoted HTML attribute. */
function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Only allow http(s), mailto and image data: URIs in authored image/link URLs. */
function safeContentUrl(url: string): boolean {
  const trimmed = url.trim();
  return /^(https?:|mailto:)/i.test(trimmed)
    || /^data:image\/(png|jpeg|jpg|gif|webp|avif|bmp);/i.test(trimmed);
}

/**
 * Convert Anki cloze source to an Anki-importable HTML field. The `{{cN::..}}`
 * braces MUST survive (Anki parses them), so markdown is only applied to the
 * text *outside* the braces and to the answer text *inside* each brace.
 */
function clozeToAnkiHtml(text: string, packPath: string): string {
  if (!text) return "";
  const clozeTokens: string[] = [];
  // Extract each cloze, markdown-render its answer/hint, stash a placeholder.
  const withoutCloze = text.replace(
    /\{\{c(\d+)::(.*?)(?:::(.*?))?\}\}/g,
    (_full, idx: string, answer: string, hint?: string) => {
      const ans = markdownToAnkiHtml(answer, packPath);
      const token = hint
        ? `{{c${idx}::${ans}::${hint}}}`
        : `{{c${idx}::${ans}}}`;
      clozeTokens.push(token);
      return `\u0000CLZ${clozeTokens.length - 1}\u0000`;
    },
  );
  let h = markdownToAnkiHtml(withoutCloze, packPath);
  h = h.replace(/\u0000CLZ(\d+)\u0000/g, (_m, i: string) => clozeTokens[Number(i)] ?? "");
  return h;
}

/** Escape a field for a tab-separated Anki import (tabs and newlines are structural). */
function ankiField(html: string): string {
  return html.replace(/\t/g, " ").replace(/\r?\n/g, "<br>");
}

/** Append `<img>` tags for a card's structured image field(s) to a field's HTML. */
function appendImagesHtml(html: string, images: FlashcardImage[], packPath: string): string {
  if (images.length === 0) return html;
  const imgs = images
    .map((img) => {
      if (!safeContentUrl(img.src)) return "";
      const ref = escapeHtmlAttr(ankiMediaRef(resolveContentAsset(img.src, "flashcard", packPath)));
      const alt = (img.alt ?? "").replace(/"/g, "&quot;");
      const caption = img.caption
        ? `<div>${markdownToAnkiHtml(img.caption, packPath)}</div>`
        : "";
      return `<img src="${ref}" alt="${alt}" loading="lazy" decoding="async">${caption}`;
    })
    .join("");
  return html ? `${html}<br>${imgs}` : imgs;
}

/** Trigger a browser download for a text blob. */
function downloadTextFile(filename: string, content: string, mime: string) {
  downloadBlob(new Blob([content], { type: mime }), filename);
}

/* ── Cloze handling ───────────────────────────────────────────────────── */

/** Stateless cloze detector — no `/g`, so no `lastIndex` to go stale. A
 *  shared global instance must never be used with `.test()` here: it
 *  resumes from the previous match's end and silently misclassifies every
 *  second cloze card as basic (blank front/back, images "missing"). */
const CLOZE_DETECT_RE = /\{\{c\d+::/;

/** True when the card is a cloze card (explicit type or cloze markup). */
function isClozeCard(card: Flashcard): boolean {
  return card.type === "cloze" || (!!card.text && CLOZE_DETECT_RE.test(card.text));
}

/** Collect the distinct cloze indices present in a source string. */
function clozeIndices(text: string): number[] {
  const set = new Set<number>();
  // Fresh global instance per call — no shared lastIndex to reset.
  const re = /\{\{c(\d+)::(.*?)(?:::(.*?))?\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    set.add(parseInt(m[1], 10));
  }
  return Array.from(set).sort((a, b) => a - b);
}

/**
 * Render cloze text for a given active index.
 *  - reveal=false → the active deletion shows `[...]` (or `[hint]`), all other
 *    deletions show their answer text.
 *  - reveal=true  → the active deletion shows its highlighted answer, others
 *    show plain answer text.
 */
function renderCloze(text: string, activeIdx: number, reveal: boolean, packPath: string): string {
  // Extract each cloze so its braces survive markdown escaping/rendering,
  // then render markdown on the surrounding (non-cloze) text too. Cloze
  // braces MUST survive untouched — they are not markdown.
  const clozeTokens: string[] = [];
  const withoutCloze = text.replace(
    /\{\{c(\d+)::(.*?)(?:::(.*?))?\}\}/g,
    (_full, idxStr: string, answer: string, hint?: string) => {
      const idx = parseInt(idxStr, 10);
      const inner = renderCardMarkdown(answer, packPath);
      const token = hint
        ? `{{c${idx}::${inner}::${renderCardMarkdown(hint, packPath)}}}`
        : `{{c${idx}::${inner}}}`;
      clozeTokens.push(token);
      return `\u0000CLZ${clozeTokens.length - 1}\u0000`;
    },
  );
  let h = renderCardMarkdown(withoutCloze, packPath);
  h = h.replace(/\u0000CLZ(\d+)\u0000/g, (_m, i: string) => {
    const token = clozeTokens[Number(i)] ?? "";
    const m = token.match(/\{\{c(\d+)::(.*?)(?:::(.*?))?\}\}/);
    if (!m) return token;
    const idx = parseInt(m[1], 10);
    const inner = m[2];
    if (idx !== activeIdx) return inner;
    if (reveal) return `<span class="cloze-answer">${inner}</span>`;
    const label = m[3] ? `[${m[3]}]` : "[&hellip;]";
    return `<span class="cloze-blank">${label}</span>`;
  });
  return h;
}

/* ── Card expansion ───────────────────────────────────────────────────── */

/**
 * A study card is one reviewable unit. Cloze source cards expand into one
 * study card per cloze index (each with a derived `reviewId` so SM-2 tracks
 * them independently). Basic cards map 1:1.
 */
interface StudyCard {
  /** Stable id used for SM-2 review storage (card.id or card.id::c<idx>). */
  reviewId: string;
  card: Flashcard;
  /** Active cloze index (only meaningful for cloze cards). */
  clozeIdx: number | null;
}

/**
 * Drop image markup from a note body, keeping any alt text.
 *
 * Notes have no image support, so an embedded `![](images/x.png)` would render
 * as its own raw source text — the reader sees `![](/osler-content/…)` in the
 * middle of a sentence, which is worse than no image at all. Alt text is kept
 * because it usually carries the teaching point ("right bundle branch block").
 *
 * Image ATTACHMENTS (`card.image` / `card.backImage`) are separate fields rather
 * than inline markdown, so they never reach this function; an image-only card
 * has no text to keep and is reported as such by the caller.
 */
function stripImages(md: string): string {
  return md
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => alt.trim())
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** True when a face carries images but no text to put in a note. */
function hasOnlyImages(card: Flashcard): boolean {
  const imgs = [card.image, card.backImage]
    .flat()
    .filter(Boolean) as FlashcardImage[];
  if (imgs.length === 0) return false;
  const text = isClozeCard(card)
    ? [card.text, card.extra].filter(Boolean).join(" ")
    : [card.front, card.back].filter(Boolean).join(" ");
  // Alt text / captions are the only thing a note could carry, so a card with
  // those is not textless.
  if (stripImages(text)) return false;
  return !imgs.some((i) => (i.alt ?? i.caption ?? "").trim());
}

/**
 * The on-screen card as a note body, as MARKDOWN SOURCE (which is what
 * `NoteRecord.body` holds). A basic card is its front and back with a rule
 * between them. A cloze card has only `text`, so the `{{c1::a::h}}` markup is
 * reduced to the answers — the sentence with its blanks filled in is what the
 * reader wants to keep, and it reads as prose rather than template syntax.
 * Uses `.replace` with /g, not `replaceAll` (not polyfilled).
 */
function cardNoteBody(card: Flashcard, imageOnlyLabel: string): string {
  if (isClozeCard(card) && card.text) {
    return stripImages(card.text.replace(/\{\{c\d+::([\s\S]*?)(?:::[\s\S]*?)?\}\}/g, "$1"));
  }
  const parts = [(card.front ?? "").trim(), (card.back ?? "").trim()]
    .map(stripImages)
    .filter(Boolean);
  const clozeExtra = isClozeCard(card) ? stripImages(card.extra ?? "") : "";
  if (parts.length === 0 && clozeExtra) return clozeExtra;
  // An image-only card would otherwise produce a blank note, which looks like
  // the feature silently failed. Say what it is instead.
  if (parts.length === 0) return imageOnlyLabel;
  const body = parts.length > 1 ? `${parts[0]}\n\n---\n\n${parts.slice(1).join("\n\n")}` : parts[0];
  return clozeExtra ? `${body}\n\n---\n\n${clozeExtra}` : body;
}

/** One line for the note title — markdown syntax stripped, then truncated. */
function cardNoteTitle(card: Flashcard): string {
  const raw = isClozeCard(card) ? card.text ?? "" : card.front ?? card.text ?? "";
  const plain = raw
    .replace(/\{\{c\d+::([\s\S]*?)(?:::[\s\S]*?)?\}\}/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`>#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > 90 ? `${plain.slice(0, 89).trimEnd()}…` : plain;
}

function expandCards(cards: Flashcard[]): StudyCard[] {
  const out: StudyCard[] = [];
  for (const card of cards) {
    if (isClozeCard(card) && card.text) {
      const indices = clozeIndices(card.text);
      if (indices.length === 0) {
        out.push({ reviewId: card.id, card, clozeIdx: null });
      } else {
        for (const idx of indices) {
          out.push({ reviewId: `${card.id}::c${idx}`, card, clozeIdx: idx });
        }
      }
    } else {
      out.push({ reviewId: card.id, card, clozeIdx: null });
    }
  }
  return out;
}

function FlashcardStudioInner({
  uid,
  onExit: propOnExit,
  onOpenPack: propOnOpenPack,
  onNavigateHome: propOnNavigateHome,
  onNavigateBack: propOnNavigateBack,
  walkthroughActions,
}: FlashcardStudioProps & { walkthroughActions?: WalkthroughActionBridge } = {}) {
  const { navigate } = useOslerRouter();
  const router = useRouter();
  const onExit = propOnExit || (() => navigate("flashcards"));
  const onOpenPack = propOnOpenPack || ((item: ContentTreeNode) => navigate("flashcards", { uid: item.uid }));
  const onNavigateHome = propOnNavigateHome || (() => navigate("dashboard"));
  const onNavigateBack = propOnNavigateBack || (() => navigate("learn"));

  const { t, rtl, contentFilter } = useI18n();
  const { toast } = useToast();
  const { cloudSession } = useOslerSession();
  const {
    trees,
    leafContent,
    loading,
    loadError,
    collectLeafUids,
    mergeCards,
    nodeCardCount,
    nodeDueCount,
    ensureLoaded,
  } = useContentTree({ types: ["flashcard"] });

  // Shared stable empty so `tree` keeps its identity when the flashcard
  // manifest hasn't loaded yet — otherwise `?? []` mints a new array every
  // render and any effect depending on `tree` re-runs in a loop.
  const tree = trees.flashcard ?? EMPTY_NODES;

  // One batched due-count pass for the whole tree (see useDeckDueCounts) —
  // the deck grid, the subdecks header and every child row read from this
  // map instead of each walking the review cache.
  const dueByUid = useDeckDueCounts(tree, leafContent);

  // Universal content-language filter (Settings → Language): root leaves are
  // filtered by lang; branches stay intact so the user can still drill in.
  const filteredTree = React.useMemo(() => {
    if (contentFilter === "all") return tree;
    return tree.filter(
      (node) => node.items.length > 0 || (node.lang ?? "en") === contentFilter,
    );
  }, [tree, contentFilter]);

  const [mode, setMode] = React.useState<ViewMode>("decks");

  // Deep-nesting drill path: uids from the root down to the open folder
  // (mirrors the QBank Content tab's selectedFolders and the Videos hub's
  // folderUidPath). Each entry renders its own NavigationStack layer, so
  // folders nest to any depth and swipe-back pops exactly one level. Uids
  // re-resolve against the latest tree so reloads never serve stale nodes.
  const [folderUidPath, setFolderUidPath] = React.useState<string[]>([]);
  // The node a study session runs against (leaf deck or branch folder —
  // branches aggregate every descendant leaf, like video playlists).
  const [studyNodeUid, setStudyNodeUid] = React.useState<string | null>(null);
  // Folder pending Anki export confirmation (the export dialog). Null means
  // closed; set by the folder page's Export button.
  const [ankiNode, setAnkiNode] = React.useState<ContentTreeNode | null>(null);
  const [ankiExporting, setAnkiExporting] = React.useState(false);

  /* Validate a deep-linked deck so the studio stays mounted on a bad uid */
  const [deepLinkError, setDeepLinkError] = React.useState(false);
  React.useEffect(() => {
    if (!uid) {
      setDeepLinkError(false);
      return;
    }
    let cancelled = false;
    setDeepLinkError(false);
    loadContentByUid(uid, "flashcard")
      .then((loaded) => {
        if (cancelled) return;
        if (loaded.type === "osce") {
          router.replace(routeFor("osce", { uid }));
          return;
        }
        if (loaded.type !== "flashcard") {
          router.replace(routeFor("qbank", { uid }));
          return;
        }
      })
      .catch((err) => {
        if (cancelled) return;
        console.error("Failed to load flashcard deck:", err);
        setDeepLinkError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [uid, router]);

  // Hide the global mobile tab bar while actively studying flashcards
  React.useEffect(() => {
    setImmersiveMode(mode === "study" || mode === "complete");
    return () => setImmersiveMode(false);
  }, [mode]);

  const [cardIndex, setCardIndex] = React.useState(0);
  const [flipped, setFlipped] = React.useState(false);
  const [isFlipping, setIsFlipping] = React.useState(false);
  const [navDir, setNavDir] = React.useState<"next" | "prev">("next");
  const [sessionCards, setSessionCards] = React.useState<string[]>([]);
  const [sessionResults, setSessionResults] = React.useState<
    { cardId: string; rating: ReviewRating }[]
  >([]);
  /**
   * The last rating applied, kept with the record it replaced so it can be put
   * back exactly. `previous` is the record as it stood BEFORE the rating — the
   * only thing that can be restored faithfully, since the scheduler's ease, fuzz
   * and lapse maths do not invert.
   */
  const [undoEntry, setUndoEntry] = React.useState<{
    cardIndex: number;
    cardId: string;
    previous: FlashcardReviewRecord | null;
  } | null>(null);
  const [stats, setStats] = React.useState({
    new: 0,
    due: 0,
    total: 0,
    decks: 0,
    /** Started but not graduated — in a relearning step, or a lapsed card. */
    learning: 0,
    /** Graduated with an interval at or past the mature threshold. */
    mature: 0,
    /** Lifetime accuracy, or null before the first review. */
    accuracy: null as number | null,
    reviewsToday: 0,
    basic: 0,
    cloze: 0,
  });

  // Swipe-back gesture to navigate to Learn hub — disabled while studying,
  // on the results screen, or while a folder subpage is open (the
  // NavigationStack owns the drag there and pops one level per swipe).
  const swipeDismissProps = useSwipeBackDismiss({
    onDismiss: () => onNavigateBack?.(),
    direction: "horizontal",
    rtl,
    disabled: mode === "study" || mode === "complete" || folderUidPath.length > 0,
  });

  /* ── Display settings (typography, layout, review bar) ────────────── */
  const { settings: flashSettings, update: updateFlashSettings } = useFlashcardSettings();
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const [notesOpen, setNotesOpen] = React.useState(false);
  const [notesCreateSeq, setNotesCreateSeq] = React.useState(0);
  const [reportOpen, setReportOpen] = React.useState(false);

  /** Opens the notes panel already holding this card, prefilled. A factory
   *  rather than an object so it reads the card on screen when the button is
   *  pressed — a plain value would be captured when the panel last opened. */
  const sendCardToNotes = React.useCallback(() => {
    setNotesOpen(true);
    setNotesCreateSeq((n) => n + 1);
  }, []);

  // Card text is styled through one object rather than a pile of Tailwind size
  // classes, so a font-size change re-renders the face without touching markup.
  // `fontFamily` maps to the same CSS stack the quiz settings panel offers.
  const cardType = React.useMemo<React.CSSProperties>(() => {
    const family: Record<CardFontFamily, string> = {
      system: "inherit",
      serif: "Lora, Georgia, serif",
      sans: "Inter, system-ui, sans-serif",
      mono: "ui-monospace, SFMono-Regular, Menlo, monospace",
    };
    return {
      fontFamily: family[flashSettings.fontFamily],
      fontSize: `${flashSettings.fontSize}px`,
      fontWeight: flashSettings.fontWeight,
      lineHeight: flashSettings.lineHeight,
      textAlign: flashSettings.textAlign,
    };
  }, [flashSettings.fontFamily, flashSettings.fontSize, flashSettings.fontWeight, flashSettings.lineHeight, flashSettings.textAlign]);

  // `osler-prose` sets its own font-size in places, so the settings values ride
  // on the wrapper via CSS custom properties that win on specificity.
  const cardTypeVars = React.useMemo(
    () =>
      ({
        "--card-fs": `${flashSettings.fontSize}px`,
        "--card-lh": String(flashSettings.lineHeight),
      }) as React.CSSProperties,
    [flashSettings.fontSize, flashSettings.lineHeight],
  );

  // Compute dashboard stats from leafContent in one pass.
  //
  // `new` counts cards never reviewed (no record, or a reset tombstone) — not
  // `total - due`, which conflates fresh cards with reviewed-but-not-due ones.
  //
  // The four state counts are MUTUALLY EXCLUSIVE and together equal `total`:
  // new / learning / mature cover the whole library once, and `due` is a
  // cross-cutting slice (any card whose due date has passed, new ones
  // included). The previous single "mastery" number was `(total - due) / total`,
  // which reported 100% for a deck nobody had opened yet — a never-seen card is
  // not due, so it counted as mastered. That is the kind of metric that makes a
  // student trust a number that means nothing.
  //
  // `accuracy` is LIFETIME (correctCount / reviewCount across every card) and is
  // labelled as such in the UI. A recent-window retention is not computable from
  // these records: they store cumulative counters and a single lastReviewed
  // timestamp, not a per-review log. Do not relabel this as "retention".
  React.useEffect(() => {
    const compute = () => {
      const reviews = flashcardReview.getAll();
      const now = Date.now();
      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);
      const todayStart = startOfToday.getTime();
      let totalReviewCount = 0;
      let totalCorrectCount = 0;
      let reviewsToday = 0;
      for (const r of Object.values(reviews)) {
        if (!r || r.deletedAt) continue;
        totalReviewCount += r.reviewCount ?? 0;
        totalCorrectCount += r.correctCount ?? 0;
        if ((r.lastReviewed ?? 0) >= todayStart) reviewsToday += 1;
      }
      let newC = 0, dueC = 0, totalC = 0, basicC = 0, clozeC = 0;
      let learningC = 0, matureC = 0;
      for (const [uid, content] of leafContent) {
        if (content.type !== "flashcard") continue;
        const fc = content as FlashcardContent;
        const studyCards = expandCards(fc.cards);
        for (const sc of studyCards) {
          totalC += 1;
          if (sc.clozeIdx === null) basicC += 1;
          else clozeC += 1;
          const r = reviews[`${uid}:${sc.reviewId}`];
          if (!r || r.deletedAt) {
            newC += 1;
            dueC += 1; // a never-seen card is due now
            continue;
          }
          if (r.dueDate <= now) dueC += 1;
          // A record with no positive interval is mid-relearning: it was rated
          // again and the scheduler parked it in a short step. Interval is in
          // days, so `0` is the only "not graduated" value.
          if (r.interval >= MATURE_INTERVAL_DAYS) matureC += 1;
          else learningC += 1;
        }
      }
      setStats({
        new: newC,
        due: dueC,
        total: totalC,
        decks: flattenTree(tree).filter((n) => n.items.length === 0).length,
        learning: learningC,
        mature: matureC,
        accuracy: totalReviewCount > 0 ? Math.round((totalCorrectCount / totalReviewCount) * 100) : null,
        reviewsToday,
        basic: basicC,
        cloze: clozeC,
      });
    };
    compute();
    return flashcardReview.subscribe(compute);
  }, [leafContent, tree]);

  /* The library's four states as one ordered row, so the bar and its legend
   * cannot drift apart: both render from this list, in this order, with these
   * colors. Each is a semantic token, never a palette literal. */
  const progressSegments = [
    { key: "new", labelKey: "flash.home.new" as const, count: stats.new, className: "bg-info" },
    { key: "learning", labelKey: "flash.home.learning" as const, count: stats.learning, className: "bg-primary" },
    { key: "mature", labelKey: "flash.home.mature" as const, count: stats.mature, className: "bg-success" },
  ];

  // Walkthrough action bridge — the tour dialog lives in the wrapper (stable
  // across deck/study mode changes) while the mode state lives here; re-bound
  // every render so the closure always sees the current tree and handlers.
  React.useLayoutEffect(() => {
    if (!walkthroughActions) return;
    walkthroughActions.current = (action: string) => {
      if (action === "open-sample-deck") {
        const leaf = flattenTree(filteredTree).find((node) => node.items.length === 0)
          ?? flattenTree(tree).find((node) => node.items.length === 0);
        if (leaf) void openSessionDialog(leaf);
      } else if (action === "flip-sample-card" && mode === "study") {
        setFlipped(true);
      }
    };
  });

  // The drill-down folders (root → open folder), re-resolved against the
  // latest tree. Levels whose nodes vanished (admin removed a folder) are
  // pruned so a stale uid can never render an empty page.
  const pathNodes = React.useMemo(
    () =>
      folderUidPath
        .map((uid) => findNodeByUid(tree, uid))
        .filter((n): n is ContentTreeNode => n !== null),
    [folderUidPath, tree],
  );
  React.useEffect(() => {
    if (pathNodes.length !== folderUidPath.length) {
      setFolderUidPath(pathNodes.map((n) => n.uid));
    }
    if (studyNodeUid && !findNodeByUid(tree, studyNodeUid)) {
      // Pack deleted mid-session (admin publish) — drop the session rather
      // than stranding the UI in study mode with no node to study. Toast
      // only when a session was actually in flight, so a stale uid left
      // behind on the hub never pops a message on its own.
      if (mode !== "decks") {
        toast({ title: t("flash.session.deckRemoved"), description: t("flash.session.deckRemovedDesc") });
      }
      setStudyNodeUid(null);
      setMode("decks");
    }
  }, [pathNodes, folderUidPath.length, tree, studyNodeUid, mode, toast, t]);

  // Children visible under the content-language filter. Branches stay
  // intact so the user can always drill in; leaf packs filter by lang.
  const visibleChildren = React.useCallback(
    (node: ContentTreeNode): ContentTreeNode[] => {
      if (contentFilter === "all") return node.items;
      return node.items.filter(
        (child) => child.items.length > 0 || (child.lang ?? "en") === contentFilter,
      );
    },
    [contentFilter],
  );

  function pushFolder(node: ContentTreeNode) {
    haptic("selection");
    setFolderUidPath((p) => (p[p.length - 1] === node.uid ? p : [...p, node.uid]));
  }

  function popFolder(depth?: number) {
    haptic("selection");
    setFolderUidPath((p) => p.slice(0, depth ?? -1));
  }

  // The node the active session studies (leaf deck or branch folder —
  // branches aggregate every descendant leaf). Resolved live so a publish
  // that lands mid-session never studies a stale node object.
  const studyNode = studyNodeUid ? findNodeByUid(tree, studyNodeUid) : null;

  /** Ancestor chain (root → node) for breadcrumb trails. Null on no match. */
  function folderChain(uid: string): ContentTreeNode[] | null {
    const walk = (nodes: ContentTreeNode[], trail: ContentTreeNode[]): ContentTreeNode[] | null => {
      for (const node of nodes) {
        if (node.uid === uid) return [...trail, node];
        if (node.items.length > 0) {
          const found = walk(node.items, [...trail, node]);
          if (found) return found;
        }
      }
      return null;
    };
    return walk(tree, []);
  }
  const studyTrail = studyNodeUid ? folderChain(studyNodeUid) ?? [] : [];

  // The study node's cards, expanded into reviewable units (cloze cards
  // split into one unit per cloze index).
  const currentDeckCards = React.useMemo<StudyCard[]>(() => {
    if (!studyNode) return [];
    return expandCards(mergeCards(collectLeafUids(studyNode)));
  }, [studyNode, mergeCards]);

  // Card id → the folder it was authored in (so image assets resolve against
  // the right pack) and → the data file when the leaf holds exactly one.
  // Built by walking the flashcard tree once and matching leaf uids to content.
  //
  // The admin deep-link needs a whole R2 key — folder AND filename. Several
  // .json files per leaf folder is a supported shape, so only a single-file leaf
  // yields a filename; with several, telling them apart would mean reading each
  // file, which is not worth a network round-trip for a shortcut link.
  const cardOriginById = React.useMemo(() => {
    const path = new Map<string, string>();
    const file = new Map<string, string>();
    const walk = (node: ContentTreeNode) => {
      if (node.items.length === 0) {
        const content = leafContent.get(node.uid);
        if (content?.type === "flashcard") {
          for (const card of (content as FlashcardContent).cards) {
            path.set(card.id, node.path);
            if (node.files?.length === 1) file.set(card.id, node.files[0]);
          }
        }
        return;
      }
      node.items.forEach(walk);
    };
    tree.forEach(walk);
    return { path, file };
  }, [tree, leafContent]);

  /* ── Session setup sheet ─────────────────────────────────────────── */
  const [sessionDialogOpen, setSessionDialogOpen] = React.useState(false);
  const [resetConfirmOpen, setResetConfirmOpen] = React.useState(false);

  // The deck's cards, as review ids — what the sheet filters. Recomputed when
  // the node or its merged content changes, so the sheet's counts are current.
  const sessionReviewIds = React.useMemo(
    () => (studyNode ? expandCards(mergeCards(collectLeafUids(studyNode))).map((c) => c.reviewId) : []),
    [studyNode, mergeCards],
  );

  // Stored records for that deck, so the sheet can classify new / due / leech
  // without every predicate reaching into the store.
  const [deckRecords, setDeckRecords] = React.useState<Record<string, RawReviewRecord>>({});
  React.useEffect(() => {
    if (!studyNode || sessionReviewIds.length === 0) return;
    // Bump on every open so a session that just scheduled half the deck away
    // cannot leave the sheet showing the pre-session counts.
    setDeckRecords(flashcardReview.recordsForDeck(studyNode.uid, sessionReviewIds));
  }, [studyNode, sessionReviewIds, sessionDialogOpen]);

  // Card id → declared pack lang, so study faces follow the CONTENT's
  // direction (Arabic decks render RTL even when the UI is English).
  const cardLangById = React.useMemo(() => {
    const map = new Map<string, string | undefined>();
    const walk = (node: ContentTreeNode) => {
      if (node.items.length === 0) {
        const content = leafContent.get(node.uid);
        if (content?.type === "flashcard") {
          for (const card of (content as FlashcardContent).cards) {
            map.set(card.id, node.lang);
          }
        }
        return;
      }
      node.items.forEach(walk);
    };
    tree.forEach(walk);
    return map;
  }, [tree, leafContent]);

  const currentCard = currentDeckCards[cardIndex];
  const isSessionCard = currentCard
    ? sessionCards.includes(currentCard.reviewId)
    : false;

  /** Seeds the note NotesPanel creates for this card. `engine` + `itemId` are
   *  what let a later reader (or the report dialog) jump back to the exact card
   *  — a flashcard pack file holds many cards, so `questionIdx` alone cannot
   *  identify one. */
  const cardNotePrefill = React.useCallback((): NotePrefill | null => {
    if (!currentCard) return null;
    return {
      title: hasOnlyImages(currentCard.card)
        ? t("flash.notes.imageOnlyShort")
        : cardNoteTitle(currentCard.card) || t("flash.notes.untitled"),
      body: cardNoteBody(currentCard.card, t("flash.notes.imageOnly")),
      engine: "flashcard",
      itemId: currentCard.reviewId,
    };
  }, [currentCard, t]);

  // What each rating would schedule for the current card. Reads through the same
  // scheduler `recordReview` calls, so the button labels cannot drift from the
  // maths. Falls back to a never-reviewed card when there is nothing loaded.
  const reviewTick = useReviewTick();
  const ratePreview = React.useMemo(
    () =>
      flashcardReview.previewIntervals(
        studyNode?.uid ?? "",
        currentCard?.reviewId ?? "",
      ),
    // reviewTick is the invalidation signal for a scheduler read backed by an
    // external store — without it the labels would freeze after the first tap.
    [studyNode?.uid, currentCard?.reviewId, reviewTick],
  );

  // The role comes from the local cloud session — the admin APIs re-verify it
  // on every request, so this is purely an entrance affordance, same as the app
  // shell's own admin shortcut.
  const isAdminUser =
    cloudSession?.user.role === "admin" || cloudSession?.user.role === "content_admin";

  /** Report context for the current card. `qid` carries the CARD's review id,
   *  which is unique per cloze index (so a report on one cloze points at that
   *  cloze) and is what the admin editor's `focus` parameter takes. */
  const reportContext: TicketContext | undefined = React.useMemo(
    () =>
      currentCard
        ? {
            packUid: studyNode?.uid,
            packTitle: studyNode?.title,
            qid: currentCard.reviewId,
            engine: "flashcard",
            questionExcerpt: cardNoteTitle(currentCard.card) || undefined,
          }
        : undefined,
    [currentCard, studyNode?.uid, studyNode?.title],
  );

  /** Deep-link into the admin raw editor at this card.
   *
   *  The key is built from what the client already holds — the pack folder and
   *  data filename the card was authored under — so no admin API call is needed.
   *  `?focus` scrolls the editor to the card. When the card's leaf holds several
   *  data files we cannot say which one, so the shortcut is withheld rather than
   *  pointing at a file that may not contain the card at all. */
  const editCardInAdmin = React.useCallback(() => {
    const card = currentCard?.card;
    const packPath = card ? cardOriginById.path.get(card.id) : undefined;
    const file = card ? cardOriginById.file.get(card.id) : undefined;
    if (!currentCard || !packPath || !file) {
      toast({ title: t("flash.adminResolveFailed"), variant: "destructive" });
      return;
    }
    haptic("selection");
    const key = `content-files/flashcard/${packPath}${file}`;
    router.push(
      `/admin/content/raw?key=${encodeURIComponent(key)}&focus=${encodeURIComponent(currentCard.reviewId)}`,
    );
  }, [currentCard, cardOriginById, router, t]);
  const canEditCardInAdmin = !!currentCard && !!cardOriginById.file.get(currentCard.card.id);

  /** Open a session on an explicit set of study-card ids. The set is chosen by
   *  the session sheet — this function only mounts the session. */
  function startSession(reviewIds: string[]) {
    if (reviewIds.length === 0) return;
    haptic("selection");
    setSessionCards(reviewIds);
    setCardIndex(0);
    setFlipped(false);
    setIsFlipping(false);
    setSessionResults([]);
    setMode("study");
  }

  /** Load a deck/folder and open the session-setup sheet on it. */
  async function openSessionDialog(node: ContentTreeNode) {
    await ensureLoaded(node);
    if (mergeCards(collectLeafUids(node)).length === 0) return;
    setStudyNodeUid(node.uid);
    setSessionDialogOpen(true);
  }

  /**
   * Re-run the current deck.
   *
   * Opens the session sheet rather than jumping straight in. Re-running a deck
   * you just finished used to hand back the same (empty) due queue, and the
   * obvious fix — clearing the deck's records — is destructive and wrong for
   * something labelled "restart": it would discard a student's real history to
   * let them read a deck again. The sheet already offers "Everything" and
   * "Cram", which is what either of those actually wanted. Forgetting a deck is
   * a separate, explicit, confirmed action (`resetDeckProgress`).
   */
  async function restartDeck() {
    if (!studyNode) return;
    await ensureLoaded(studyNode);
    if (mergeCards(collectLeafUids(studyNode)).length === 0) return;
    setSessionDialogOpen(true);
  }

  /** Forget this deck's review history — explicit, and asked for first. */
  function resetDeckProgress() {
    if (!studyNode || sessionReviewIds.length === 0) return;
    haptic("warning");
    flashcardReview.clearDeck(studyNode.uid, sessionReviewIds);
    setResetConfirmOpen(false);
    setSessionDialogOpen(true);
    toast({ title: t("flash.deck.reset") });
  }

  function flipCard() {
    if (isFlipping) return;
    haptic("light");
    setIsFlipping(true);
    setFlipped((f) => !f);
    setTimeout(() => setIsFlipping(false), 350);
  }

  function rateCard(rating: ReviewRating) {
    if (!studyNode || !currentCard) return;
    haptic(rating === "again" ? "light" : "selection");
    const { previous } = flashcardReview.recordReview(
      studyNode.uid,
      currentCard.reviewId,
      rating,
    );
    setSessionResults((prev) => [
      ...prev,
      { cardId: currentCard.reviewId, rating },
    ]);
    setUndoEntry({ cardIndex, cardId: currentCard.reviewId, previous });

    if (cardIndex < sessionCards.length - 1) {
      setCardIndex((i) => i + 1);
      setFlipped(false);
      setIsFlipping(false);
    } else {
      setMode("complete");
    }
  }

  /**
   * Take back the last rating.
   *
   * Restores the record verbatim rather than running the scheduler backwards, and
   * steps back to the card. Also returns to the session when the rating was the
   * one that ended it — otherwise undo on a finished session would drop the
   * student into a deck view with no session behind it.
   */
  function undoLastRating() {
    if (!undoEntry || !studyNode) return;
    haptic("light");
    flashcardReview.revertReview(studyNode.uid, undoEntry.cardId, undoEntry.previous);
    setSessionResults((prev) => {
      const at = prev.findIndex((r) => r.cardId === undoEntry.cardId);
      if (at < 0) return prev;
      return [...prev.slice(0, at), ...prev.slice(at + 1)];
    });
    setUndoEntry(null);
    setMode("study");
    setCardIndex(undoEntry.cardIndex);
    // Land on the answer side: the student just saw it, and flipping it back to
    // the question would make the restored state look like nothing happened.
    setFlipped(true);
    setIsFlipping(false);
  }

  function nextCard() {
    if (cardIndex < sessionCards.length - 1) {
      haptic("selection");
      setNavDir("next");
      setCardIndex((i) => i + 1);
      setFlipped(false);
      setIsFlipping(false);
    }
  }

  function prevCard() {
    if (cardIndex > 0) {
      haptic("selection");
      setNavDir("prev");
      setCardIndex((i) => i - 1);
      setFlipped(false);
      setIsFlipping(false);
    }
  }

  const bindings = useShortcutBindings();

  React.useEffect(() => {
    if (mode !== "study") return;
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isTextInput(e.target)) return;
      const actionId = matchSingleChordBinding(e, bindings, "flashcard");
      if (!actionId) return;
      switch (actionId) {
        case "flashcard.flip": e.preventDefault(); flipCard(); return;
        case "flashcard.exit": e.preventDefault(); closeStudy(); return;
        case "flashcard.prev": e.preventDefault(); prevCard(); return;
        case "flashcard.next": e.preventDefault(); nextCard(); return;
        case "flashcard.restart": e.preventDefault(); restartDeck(); return;
        case "flashcard.settings":
          e.preventDefault();
          haptic("selection");
          setSettingsOpen((v) => !v);
          return;
        case "flashcard.report":
          if (!currentCard) return;
          e.preventDefault();
          haptic("selection");
          setReportOpen(true);
          return;
        case "flashcard.notes":
          if (!currentCard) return;
          e.preventDefault();
          sendCardToNotes();
          return;
        case "flashcard.again": case "flashcard.hard": case "flashcard.good": case "flashcard.easy": {
          if (!flipped) return;
          e.preventDefault();
          rateCard(actionId === "flashcard.again" ? "again" : actionId === "flashcard.hard" ? "hard" : actionId === "flashcard.good" ? "good" : "easy");
          return;
        }
        default: return;
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [mode, flipped, cardIndex, isFlipping, currentCard, sessionCards, studyNode, bindings]);

  // Vertical snap navigation — handled by the reusable VerticalSnapGallery
  // component. The gallery renders prev/current/next cards driven by a
  // single motion value for the Instagram-Reels / TikTok feel. Drag works
  // from anywhere on the screen that isn't an interactive control.
  // Tap-to-flip is preserved via the onTap callback (suppressed after a swipe).
  // Available on both touch and desktop — touch users drag up/down, desktop
  // users use wheel/trackpad.
  const canSwipe = mode === "study";

  

  // Render an image list for a card face. Entries are pre-normalized by
  // asImageList, but the guard below keeps a malformed authoring payload
  // from rendering a broken <img src={undefined}> that hides the whole face.
  const renderImages = (images: FlashcardImage[], packPath: string) => {
    if (images.length === 0) return null;
    return (
      <div className="flex flex-wrap items-center justify-center gap-3 my-3 w-full">
        {images.map((img, i) => {
          if (!img || typeof img.src !== "string" || !img.src.trim()) return null;
          return (
          <figure key={i} className="flex flex-col items-center max-w-full">
            <img
              src={resolveContentAsset(img.src, "flashcard", packPath)}
              alt={img.alt ?? ""}
              className="min-h-24 max-w-full rounded-lg border border-border object-contain bg-muted/40"
              style={{ maxHeight: `calc(42vh * ${flashSettings.imageScale})` }}
              loading="lazy"
              decoding="async"
            />
            {img.caption && (
              <figcaption className="mt-1 text-xs text-muted-foreground text-center">
                {img.caption}
              </figcaption>
            )}
          </figure>
          );
        })}
      </div>
    );
  };

  // Render a single flashcard face.
  //
  // Basic cards use the vertical shrink-to-reveal flip (front cover collapses
  // upward to expose the answer underneath). Cloze cards render a single
  // surface where the flip toggles the active deletion between `[…]` and the
  // highlighted answer.
  //
  // `isFlipped` only affects the current card — preview cards in the
  // gallery (prev/next) are always rendered unflipped.
  const renderFlashcardFace = (
    study: StudyCard | undefined,
    isFlipped: boolean,
  ) => {
    if (!study) return null;
    const { card, clozeIdx } = study;
    const packPath = cardOriginById.path.get(card.id) ?? "";
    const frontImages = asImageList(card.image);
    const backImages = asImageList(card.backImage);

    // ── Cloze card ──────────────────────────────────────────────────
    // Structured images live outside the cloze `text` (front `image` +
    // answer-side `backImage`), so both faces render them explicitly — the
    // question stimulus must be visible BEFORE the reveal, not only after.
    // A cloze-typed card whose text carries no valid deletion falls back to
    // plain markdown so it never renders a blank face.
    if (card.text && (clozeIdx !== null || isClozeCard(card))) {
      const html = clozeIdx !== null
        ? renderCloze(card.text, clozeIdx, isFlipped, packPath)
        : renderCardMarkdown(card.text, packPath);
      const contentDir = dirForContent(cardLangById.get(card.id));
      const contentLang = cardLangById.get(card.id) ?? undefined;
      return (
        <div className="relative w-full h-full overflow-hidden rounded-xl border border-border shadow-e3 bg-card" style={cardTypeVars}>
          <div className="absolute inset-0 flex flex-col">
            <div className="shrink-0 px-4 sm:px-6 pt-4 sm:pt-5 pb-2 border-b border-border">
              <div className="text-[11px] uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                <Sparkles className="size-3" />
                {t("flash.cloze")}
              </div>
            </div>
            {/* Scroll container: plain flex-col + an inner `m-auto` wrapper
                below. `justify-center` on a scrollable flex clips the top of
                tall content (the revealed answer + extra push the main text
                out of reach); `m-auto` centers short cards identically while
                letting tall ones scroll from the very top. */}
            <div className="flex-1 min-h-0 flex flex-col overflow-y-auto overscroll-contain osler-scroll" style={{ touchAction: "none" }}>
              <div className="m-auto w-full flex flex-col items-center px-4 sm:px-8 py-6">
              {renderImages(frontImages, packPath)}
              {/* Keyed by reveal state so the deletion morphs with a gentle
                  lift each flip; the swap itself is instant (no exit wait),
                  only the entrance animates. Transform-only: no reflow. */}
              <motion.div
                key={isFlipped ? "revealed" : "hidden"}
                initial={{ opacity: 0, y: 8, scale: 0.99 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                transition={MOTION_TRANSITION.fast}
                className="w-full max-w-3xl osler-prose osler-card-prose"
                style={cardType}
                dir={contentDir}
                lang={contentLang}
                dangerouslySetInnerHTML={{ __html: html }}
              />
              {isFlipped && (card.extra || backImages.length > 0) && (
                <motion.div
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ ...MOTION_TRANSITION.base, delay: 0.1 }}
                  className="mt-5 pt-4 border-t border-border w-full max-w-3xl"
                >
                  {card.extra && (
                    <div
                      className="osler-prose osler-card-prose text-muted-foreground"
                      style={cardType}
                      dir={contentDir}
                      lang={contentLang}
                      dangerouslySetInnerHTML={{ __html: renderCardMarkdown(card.extra, packPath) }}
                    />
                  )}
                  {renderImages(backImages, packPath)}
                </motion.div>
              )}
              </div>
            </div>
          </div>
        </div>
      );
    }

    // ── Basic card ──────────────────────────────────────────────────
    // Reveal choreography (still a shrink-to-reveal, no 3D): the question
    // content dissolves first so text never visibly squash-stretches, the
    // empty cover then collapses upward, and the answer rises in staggered
    // underneath. All transform/opacity-only — the card box never reflows.
    return (
      <div className="relative w-full h-full overflow-hidden rounded-xl border border-border shadow-e3" style={cardTypeVars}>
        {/* Back layer — full-card answer with a small question echo at top. */}
        <div className="absolute inset-0 flex flex-col bg-card rounded-xl">
          <div className="shrink-0 px-4 sm:px-6 pt-4 sm:pt-5 pb-2 border-b border-border">
            <div className="text-[11px] uppercase tracking-wider text-muted-foreground mb-1 flex items-center gap-1.5">
              <Lightbulb className="size-3" />
              {t("flash.question")}
            </div>
            <div
              className="text-xs sm:text-sm leading-snug max-w-3xl osler-prose text-muted-foreground line-clamp-3"
              dir={dirForContent(cardLangById.get(card.id))}
              lang={cardLangById.get(card.id) ?? undefined}
              dangerouslySetInnerHTML={{ __html: renderCardMarkdown(card.front ?? "", packPath) }}
            />
          </div>
          <motion.div
            className="flex-1 min-h-0 flex flex-col overflow-y-auto overscroll-contain osler-scroll bg-[color-mix(in_oklch,var(--primary)_4%,var(--card))] rounded-b-xl"
            style={{ touchAction: "none" }}
            animate={{
              opacity: isFlipped ? 1 : 0.35,
              y: isFlipped ? 0 : 10,
              scale: isFlipped ? 1 : 0.98,
            }}
            transition={
              isFlipped
                ? { ...MOTION_TRANSITION.base, delay: 0.16 }
                : MOTION_TRANSITION.fast
            }
          >
            <div className="m-auto w-full flex flex-col items-center px-4 sm:px-6 py-5">
            <div className="text-[11px] uppercase tracking-wider text-muted-foreground mb-2 flex items-center gap-1.5">
              <Sparkles className="size-3" />
              {t("flash.answer")}
            </div>
            <motion.div
              className="w-full max-w-3xl osler-prose osler-card-prose"
              style={cardType}
              dir={dirForContent(cardLangById.get(card.id))}
              lang={cardLangById.get(card.id) ?? undefined}
              dangerouslySetInnerHTML={{ __html: renderCardMarkdown(card.back ?? "", packPath) }}
              animate={{ opacity: isFlipped ? 1 : 0, y: isFlipped ? 0 : 6 }}
              transition={
                isFlipped
                  ? { ...MOTION_TRANSITION.base, delay: 0.22 }
                  : MOTION_TRANSITION.fast
              }
            />
            {renderImages(backImages, packPath)}
            </div>
          </motion.div>
        </div>
        {/* Front cover — content dissolves, then the empty shell collapses
            upward to reveal the answer rising underneath. */}
        <motion.div
          className="absolute inset-0 flex flex-col overflow-y-auto overscroll-contain osler-scroll bg-card rounded-xl"
          style={{ originY: 0, touchAction: "none", pointerEvents: isFlipped ? "none" : "auto" }}
          aria-hidden={isFlipped}
          animate={{
            scaleY: isFlipped ? 0 : 1,
            opacity: isFlipped ? 0 : 1,
          }}
          transition={
            isFlipped
              ? { ...MOTION_TRANSITION.slow, delay: 0.08 }
              : MOTION_TRANSITION.slow
          }
        >
          <motion.div
            className="m-auto flex w-full flex-col items-center px-6 sm:px-10 py-8"
            animate={{ opacity: isFlipped ? 0 : 1, y: isFlipped ? -10 : 0 }}
            transition={
              isFlipped
                ? MOTION_TRANSITION.fast
                : { ...MOTION_TRANSITION.base, delay: 0.15 }
            }
          >
            <div className="text-[11px] uppercase tracking-wider text-muted-foreground mb-4 flex items-center gap-1.5">
              <Lightbulb className="size-3" />
              {t("flash.question")}
            </div>
            {renderImages(frontImages, packPath)}
            <div
              className="w-full max-w-3xl osler-prose osler-card-prose"
              style={cardType}
              dir={dirForContent(cardLangById.get(card.id))}
              lang={cardLangById.get(card.id) ?? undefined}
              dangerouslySetInnerHTML={{ __html: renderCardMarkdown(card.front ?? "", packPath) }}
            />
          </motion.div>
        </motion.div>
      </div>
    );
  };

  function backToDecks() {
    haptic("selection");
    setMode("decks");
    setStudyNodeUid(null);
    setFolderUidPath([]);
    setCardIndex(0);
    setFlipped(false);
    setIsFlipping(false);
    setSessionCards([]);
    setSessionResults([]);
  }

  // Closing a session returns to the folder it started from (the drill
  // path is preserved) — only the session state is cleared.
  function closeStudy() {
    haptic("selection");
    setMode("decks");
    setStudyNodeUid(null);
    setCardIndex(0);
    setFlipped(false);
    setIsFlipping(false);
    setSessionCards([]);
    setSessionResults([]);
  }

  /** Export a folder (or leaf deck) to Anki TSV — branches aggregate. */
  async function exportToAnki(node: ContentTreeNode) {
    await ensureLoaded(node);
    haptic("selection");
    const cards = mergeCards(collectLeafUids(node));
    // Empty folders export nothing — say so instead of downloading a
    // header-only file behind a success toast.
    if (cards.length === 0) {
      haptic("warning");
      toast({ title: t("flash.anki.empty") });
      return;
    }
    haptic("success");
    const title = node.title;
    const deckName = title.replace(/::/g, "-").trim() || "Osler";
    // Strip characters that break downloads on Windows/macOS (`/` `:` `?`
    // …) plus trailing dots/spaces, which Windows silently mangles.
    const slug = title.replace(/\s+/g, "-").toLowerCase().replace(/[<>:"/\\|?*\u0000-\u001F]+/g, "").replace(/[. ]+$/g, "") || "deck";

    // Anki imports one note type per file, so basic and cloze rows are kept
    // in separate buckets and written to separate files when both exist.
    const basicRows: string[] = [];
    const clozeRows: string[] = [];

    for (const card of cards) {
      const packPath = cardOriginById.path.get(card.id) ?? "";
      const sdId = card.subdeckId ?? "";
      const tagPrefix = sdId
        ? `${title.replace(/\s+/g, "::")}::${sdId.replace(/\s+/g, "::")}`
        : title.replace(/\s+/g, "::");
      const tags = [tagPrefix, ...(card.tags ?? [])]
        .map((tg) => tg.replace(/\s+/g, "-"))
        .join(" ");

      const isCloze = isClozeCard(card);

      if (isCloze && card.text) {
        // Cloze note type: Text + Extra fields. Braces are preserved so Anki
        // generates the deletions; markdown/images are converted to HTML.
        let textHtml = clozeToAnkiHtml(card.text, packPath);
        textHtml = appendImagesHtml(textHtml, asImageList(card.image), packPath);
        let extraHtml = markdownToAnkiHtml(card.extra ?? "", packPath);
        extraHtml = appendImagesHtml(extraHtml, asImageList(card.backImage), packPath);
        clozeRows.push(`${ankiField(textHtml)}\t${ankiField(extraHtml)}\t${tags}`);
      } else {
        // Basic note type: Front + Back fields.
        let frontHtml = markdownToAnkiHtml(card.front ?? "", packPath);
        frontHtml = appendImagesHtml(frontHtml, asImageList(card.image), packPath);
        let backHtml = markdownToAnkiHtml(card.back ?? "", packPath);
        backHtml = appendImagesHtml(backHtml, asImageList(card.backImage), packPath);
        basicRows.push(`${ankiField(frontHtml)}\t${ankiField(backHtml)}\t${tags}`);
      }
    }

    // Anki import header directives — tell Anki the columns are tab-separated,
    // fields contain HTML, which column holds tags, the note type, and the
    // target deck, so the user doesn't have to configure the import dialog.
    const header = (notetype: string, columns: string) =>
      [
        "#separator:tab",
        "#html:true",
        `#notetype:${notetype}`,
        `#deck:${deckName}`,
        "#tags column:3",
        `#columns:${columns}`,
      ].join("\n") + "\n";

    if (basicRows.length > 0) {
      downloadTextFile(
        `${slug}-anki-basic.txt`,
        header("Basic", "Front\tBack\tTags") + basicRows.join("\n"),
        "text/plain;charset=utf-8",
      );
    }
    if (clozeRows.length > 0) {
      downloadTextFile(
        `${slug}-anki-cloze.txt`,
        header("Cloze", "Text\tExtra\tTags") + clozeRows.join("\n"),
        "text/plain;charset=utf-8",
      );
    }
    toast({ title: t("flash.anki.exported"), description: t("flash.anki.textOnly") });
  }

  /** Run the pending Anki export from the confirm dialog, with a spinner on
   *  the Export button while card bodies load and files generate. */
  async function confirmAnkiExport() {
    const node = ankiNode;
    if (!node || ankiExporting) return;
    setAnkiExporting(true);
    try {
      await exportToAnki(node);
    } finally {
      setAnkiExporting(false);
      setAnkiNode(null);
    }
  }

  const doneCount = sessionResults.length;
  const totalCount = sessionCards.length;
  const correctCount = sessionResults.filter(
    (r) => r.rating === "good" || r.rating === "easy",
  ).length;
  const accuracy = doneCount > 0 ? Math.round((correctCount / doneCount) * 100) : 0;

  /**
   * renderDecksView — the top-level decks grid. Extracted as a closure so
   * the same JSX can be used both as the default view (when `mode ===
   * "decks"`) and as the `home` layer underneath the subdecks subpage in
   * NavigationStack. Reading component state directly avoids prop drilling.
   */
  const renderDecksView = () => {
    // Cold load: paint a structural skeleton that mirrors the hub layout
    // (header + 4 stat tiles + mastery card + deck grid) instead of the
    // centered ComingSoonState — the empty→hub swap was a full-page layout
    // shift (measured 0.235 CLS on /flashcards).
    if (loading && tree.length === 0) {
      return <HubSkeleton statCount={4} cardCount={6} />;
    }
    // A failed manifest is not an empty category — say so instead of
    // rendering the "no decks yet" state a blank hub used to masquerade as.
    if (loadError && tree.length === 0) {
      return (
        <div className="osler-page">
          <div className="osler-page__inner">
            <ContentUnavailableState
              onRetry={() => {
                haptic("light");
                window.dispatchEvent(new CustomEvent("osler-content-invalidated"));
              }}
            />
          </div>
        </div>
      );
    }
    return (
    <div className="osler-page">
      <div className="osler-page__inner">
        {/* Header */}
        <div className="osler-page-header">
          <div className="flex items-center gap-2 text-xs text-muted-foreground mb-1">
            <Layers className="size-3.5" />
            <span>{t("engine.flashcard")}</span>
          </div>
          <h1 className="osler-page-header__title">
            {t("flash.home.title")}
          </h1>
          <p className="osler-page-header__subtitle">
            {t("flash.home.subtitle")}
          </p>
        </div>

        {/* Card states. Due is the one a student acts on, so it leads; the rest
            describe where the library is. Same 4-up StatTile grid the other hubs
            use, so the flashcards hub reads as part of the same app. */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-3" data-walkthrough="flash-stats">
          <StatTile
            compact
            label={t("flash.home.due")}
            value={<span className="tabular-nums">{stats.due}</span>}
            icon={Clock}
            color="warning"
          />
          <StatTile
            compact
            label={t("flash.home.new")}
            value={<span className="tabular-nums">{stats.new}</span>}
            icon={Sparkles}
            color="info"
          />
          <StatTile
            compact
            label={t("flash.home.learning")}
            value={<span className="tabular-nums">{stats.learning}</span>}
            icon={RefreshCw}
            color="primary"
          />
          <StatTile
            compact
            label={t("flash.home.mature")}
            value={<span className="tabular-nums">{stats.mature}</span>}
            icon={Trophy}
            color="success"
          />
        </div>

        {/* Library breakdown. A single percentage hid the difference between "not
            due" and "learned", so this is a stacked bar: each segment is a real
            card state, the segments together are the whole library, and the
            legend carries the numbers. */}
        <ChartCard
          className="mb-6"
          title={
            <span className="flex items-center gap-1.5">
              <Target className="size-3.5" />
              {t("flash.home.progress")}
            </span>
          }
          actions={
            <span className="text-sm font-bold tabular-nums text-muted-foreground">
              {stats.total} {t("flash.home.cards")}
            </span>
          }
        >
          {stats.total === 0 ? (
            <p className="py-4 text-center text-xs text-muted-foreground">
              {t("flash.home.noCardsYet")}
            </p>
          ) : (
            <>
              <div
                className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted/40"
                role="img"
                aria-label={t("flash.home.progressAlt", {
                  new: stats.new,
                  learning: stats.learning,
                  mature: stats.mature,
                })}
              >
                {progressSegments.map(({ key, count, className }) =>
                  count > 0 ? (
                    <div
                      key={key}
                      className={cn("h-full first:rounded-s-full last:rounded-e-full", className)}
                      style={{ width: `${(count / stats.total) * 100}%` }}
                    />
                  ) : null,
                )}
              </div>
              <dl className="mt-3 grid grid-cols-3 gap-2">
                {progressSegments.map(({ key, labelKey, count, className }) => (
                  <div key={key} className="rounded-lg bg-muted/40 px-2 py-2 text-center">
                    <dt className="flex items-center justify-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                      <span className={cn("size-2 rounded-full", className)} aria-hidden />
                      {t(labelKey)}
                    </dt>
                    <dd className="mt-0.5 text-sm font-bold tabular-nums">{count}</dd>
                  </div>
                ))}
              </dl>
            </>
          )}

          {/* Accuracy is LIFETIME, and says so — the records keep cumulative
              counters, not a per-review log, so a recent-window number is not
              available without a schema change. */}
          <div className="mt-3 grid grid-cols-2 gap-2">
            <div className="rounded-lg bg-muted/40 px-2 py-2 text-center">
              <div className="flex items-center justify-center gap-1 text-sm font-bold tabular-nums">
                <TrendingUp className="size-3.5 text-success" />
                {stats.accuracy !== null ? `${stats.accuracy}%` : "—"}
              </div>
              <div className="text-[11px] text-muted-foreground">{t("flash.home.accuracy")}</div>
            </div>
            <div className="rounded-lg bg-muted/40 px-2 py-2 text-center">
              <div className="flex items-center justify-center gap-1 text-sm font-bold tabular-nums">
                <CalendarCheck className="size-3.5 text-info" />
                {stats.reviewsToday}
              </div>
              <div className="text-[11px] text-muted-foreground">{t("flash.home.reviewsToday")}</div>
            </div>
          </div>
          {/* Reserve one line so hydrating basic/cloze counts post-paint
              never pushes the deck grid down (CLS). */}
          <p className={cn(
            "mt-2 text-[11px] text-center min-h-4",
            stats.basic > 0 || stats.cloze > 0 ? "text-muted-foreground" : "invisible",
          )} aria-hidden={stats.basic === 0 && stats.cloze === 0}>
            {stats.basic > 0 || stats.cloze > 0
              ? t("flash.home.basicCloze", { basic: stats.basic, cloze: stats.cloze })
              : " "}
          </p>
        </ChartCard>

        {/* Deck grid */}
        {tree.length === 0 ? (
          <ComingSoonState icon={Layers} />
        ) : filteredTree.length === 0 ? (
          <EmptyState
            icon={Layers}
            title={t("flash.home.empty")}
            description={t("flash.home.emptyDesc")}
          />
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4" data-walkthrough="flash-decks">
            {filteredTree.map((node, idx) => {
              const isBranch = node.items.length > 0;
              // Counts from the manifest (no card allocation) and the batched
              // due map (one cache pass for the whole tree, not one per deck).
              const totalCards = nodeCardCount(node);
              const dueCount = dueByUid.get(node.uid) ?? 0;
              const pct = totalCards > 0
                ? Math.round(((totalCards - dueCount) / totalCards) * 100)
                : 0;
              // Per-pack content URLs for the offline download button —
              // branch nodes include all leaf descendant files.
              // Computed inline (cheap) to avoid hook-in-loop violations.
              const packUrls = collectPackUrls(node);
              return (
                <div
                  key={node.uid}
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    if (isBranch) {
                      pushFolder(node);
                    } else {
                      void openSessionDialog(node);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      if (isBranch) pushFolder(node);
                      else void openSessionDialog(node);
                    }
                  }}
                  {...(isBranch ? {} : ctxLinkAttrs(routeFor("flashcards", { uid: node.uid }), node.title))}
                  className={cn(
                    "osler-fade-in text-start bg-card border border-border rounded-xl p-5 hover:border-primary/40 hover:shadow-e2 hover:bg-primary/[0.02] transition-colors group cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                    node.lang === "ar" && "osler-content-ar",
                  )}
                  dir={node.lang === "ar" ? "rtl" : undefined}
                  lang={node.lang ?? undefined}
                  style={{ animationDelay: `${Math.min(idx, 10) * 0.04}s` }}
                >
                  <div className="flex items-center gap-3 mb-3">
                    <div
                      className="size-11 rounded-xl flex items-center justify-center shrink-0"
                      style={{
                        backgroundColor: `color-mix(in oklch, ${FLASHCARD_COLOR} 15%, transparent)`,
                        color: FLASHCARD_COLOR,
                      }}
                    >
                      {isBranch ? (
                        <Folder className="size-5" />
                      ) : (
                        <Layers className="size-5" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <h3 className="font-semibold truncate">{node.title}</h3>
                      <p className="text-xs text-muted-foreground">
                        {isBranch
                          ? t("flash.home.subdecks", { n: node.items.length })
                          : t("flash.home.cards", { n: totalCards })}
                      </p>
                    </div>
                    <ContentCacheButton packId={node.uid} urls={packUrls} />
                    <ChevronRight className="size-4 text-muted-foreground/40 group-hover:text-muted-foreground transition-colors ml-auto shrink-0" />
                  </div>
                  {node.description && (
                    <p className="text-xs text-muted-foreground/70 line-clamp-2 mb-3">
                      {node.description}
                    </p>
                  )}
                  <div className="flex items-center gap-3 text-xs">
                    <span className="text-success font-medium tabular-nums">
                      {t("flash.dueCount", { count: dueCount })}
                    </span>
                    <span className="text-muted-foreground">
                      {t("flash.totalCount", { count: totalCards })}
                    </span>
                  </div>
                  <div className="mt-2 h-1.5 rounded-full bg-muted/40 overflow-hidden">
                    <div
                      className="h-full rounded-full transition-all duration-200"
                      style={{
                        width: `${pct}%`,
                        backgroundColor: FLASHCARD_COLOR,
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
    );
  };

  /* ── Complete view ──────────────────────────────────────────────── */
  if (deepLinkError && uid) {
    return (
      <div className="osler-page">
        <div className="osler-page__inner flex items-center">
          <EmptyState
            icon={Layers}
            title={t("empty.flashcard.title")}
            description={t("empty.flashcard.description")}
            actions={
              <Button variant="outline" onClick={() => navigate("flashcards")}>
                {t("empty.flashcard.back")}
              </Button>
            }
          />
        </div>
      </div>
    );
  }

  /* ── Overlays shared by every view ─────────────────────────────────
   *
   * These are declared once and included in all three view returns rather than
   * mounted per-view: the session sheet is reachable from the decks grid, from
   * a folder page AND from the session's own restart action, and the reset
   * confirmation is reachable from the completion screen. Duplicating the
   * mounts would mean three places to forget a prop — and a restart action
   * whose sheet silently does not open is the kind of bug that looks like the
   * feature is just broken.
   */
  const sessionDialog = (
    <FlashcardSessionDialog
      open={sessionDialogOpen}
      onClose={() => setSessionDialogOpen(false)}
      title={studyNode?.title ?? t("flash.session.sheetTitle")}
      reviewIds={sessionReviewIds}
      records={deckRecords}
      onStart={startSession}
    />
  );

  // Resetting a deck's history discards real review data, so it asks first.
  const resetDialog = (
    <AlertDialog open={resetConfirmOpen} onOpenChange={setResetConfirmOpen}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("flash.deck.resetTitle")}</AlertDialogTitle>
          <AlertDialogDescription>{t("flash.deck.resetDesc")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => setResetConfirmOpen(false)}>
            {t("common.cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            onClick={resetDeckProgress}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            {t("flash.deck.resetConfirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  if (mode === "complete" && studyNode) {
    return (
      <div className="h-full overflow-y-auto osler-scroll">
        <div className="max-w-lg mx-auto px-4 py-16 text-center">
          <motion.div
            initial={{ scale: 0.8, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            transition={MOTION_SPRING.soft}
            className="size-20 rounded-full bg-success/15 border-2 border-success/30 flex items-center justify-center mx-auto mb-6"
          >
            <Brain className="size-9 text-success" />
          </motion.div>

          <h2 className="text-2xl font-bold tracking-tight mb-2">{t("flash.session.completeTitle")}</h2>
          <p className="text-sm text-muted-foreground mb-8">
            {t("flash.session.reviewedIn", { count: doneCount, deck: studyTrail.map((n) => n.title).join(" :: ") || studyNode.title })}
          </p>

          <div className="grid grid-cols-3 gap-3 mb-8">
            <div className="bg-card border border-border rounded-xl p-4">
              <div className="text-2xl font-bold tracking-tight tabular-nums text-foreground">{doneCount}</div>
              <div className="text-[11px] text-muted-foreground mt-1">{t("flash.session.reviewed")}</div>
            </div>
            <div className="bg-card border border-border rounded-xl p-4">
              <div className="text-2xl font-bold tracking-tight tabular-nums text-success">{accuracy}%</div>
              <div className="text-[11px] text-muted-foreground mt-1">{t("flash.session.accuracy")}</div>
            </div>
            <div className="bg-card border border-border rounded-xl p-4">
              <div className="text-2xl font-bold tracking-tight tabular-nums text-warning">
                {sessionResults.filter((r) => r.rating === "again").length}
              </div>
              <div className="text-[11px] text-muted-foreground mt-1">{t("flash.session.rateAgain")}</div>
            </div>
          </div>

          <div className="flex flex-col gap-2">
            {/* Undo stays available on the completion screen: the rating that ended
                the session is exactly the one most worth taking back. */}
            {undoEntry && (
              <Button size="lg" variant="outline" onClick={undoLastRating} className="w-full">
                <Undo2 className="size-4" />
                {t("flash.undo")}
              </Button>
            )}
            <Button size="lg" onClick={restartDeck} className="w-full">
              <RotateCcw className="size-4" />
              {t("flash.home.studyAgain")}
            </Button>
            {/* Forgetting the deck is destructive and irreversible, so it is a
                separate, confirmed action rather than the same button. */}
            <Button size="lg" variant="outline" onClick={() => setResetConfirmOpen(true)} className="w-full">
              <Trash2 className="size-4" />
              {t("flash.deck.resetAction")}
            </Button>
            <Button size="lg" variant="outline" onClick={backToDecks} className="w-full">
              <Layers className="size-4" />
              {t("flash.home.allDecks")}
            </Button>
          </div>
          {sessionDialog}
          {resetDialog}
        </div>
      </div>
    );
  }

  /* ── Study view (full-screen) ────────────────────────────────────── */
  if (mode === "study" && studyNode && currentCard) {
    return (
      <div className="fixed inset-0 z-50 bg-background flex flex-col safe-pb safe-px">
        {/* Outer owns side + bottom insets only: the header grows its own
            height by the top inset, so safe-screen here would double-count
            the top and crush the bar on notched iPhones. */}
        {/* Top bar (height grows with the notch; content row stays 48px) */}
        <header className="h-[calc(3rem+env(safe-area-inset-top,0px))] flex items-center px-2 sm:px-4 gap-2 shrink-0 border-b border-border bg-card/60 backdrop-blur-md safe-pt">
          <button
            onClick={closeStudy}
            className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground active:text-foreground transition-colors osler-touch-target rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            title={t("flash.exitTooltip")}
            aria-label={t("flash.exitTooltip")}
          >
            <XIcon className="size-4" />
            <span className="hidden sm:inline">{t("flash.exit")}</span>
          </button>

          <div className="h-5 w-px bg-border/60 hidden sm:block" />

          <div className="hidden sm:flex items-center gap-2 text-xs text-muted-foreground min-w-0">
            <BookOpen className="size-3.5 shrink-0" />
            <span className="font-medium text-foreground truncate">
              {studyTrail.map((n) => n.title).join(" / ") || studyNode.title}
            </span>
          </div>

          <div className="flex-1" />

          {/* Navigation arrows + counter */}
          <div className="flex items-center gap-1.5">
            <button
              onClick={prevCard}
              disabled={cardIndex === 0}
              className={cn(
                "size-7 rounded-md flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                cardIndex === 0
                  ? "text-muted-foreground/30 cursor-not-allowed"
                  : "text-muted-foreground hover:text-foreground hover:bg-muted/60 active:bg-muted/80",
              )}
              title={t("flash.prevCardTooltip")}
              aria-label={t("flash.prevCardTooltip")}
            >
              <ChevronLeft className="size-4" />
            </button>
            <div className="text-xs text-muted-foreground tabular-nums min-w-[3.5rem] text-center">
              {cardIndex + 1} / {totalCount}
            </div>
            <button
              onClick={nextCard}
              disabled={cardIndex >= sessionCards.length - 1}
              className={cn(
                "size-7 rounded-md flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                cardIndex >= sessionCards.length - 1
                  ? "text-muted-foreground/30 cursor-not-allowed"
                  : "text-muted-foreground hover:text-foreground hover:bg-muted/60 active:bg-muted/80",
              )}
              title={t("flash.nextCardTooltip")}
              aria-label={t("flash.nextCardTooltip")}
            >
              <ChevronRight className="size-4" />
            </button>
          </div>

          <button
            onClick={restartDeck}
            className="hidden sm:flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground active:text-foreground transition-colors ml-1 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            title={t("flash.restartTooltip")}
            aria-label={t("flash.restartTooltip")}
          >
            <RotateCcw className="size-3.5" />
            <span>{t("flash.restart")}</span>
          </button>

          {/* Keep this card — opens the notes panel already holding it. */}
          <button
            onClick={sendCardToNotes}
            disabled={!currentCard}
            className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground active:text-foreground transition-colors ms-1 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target disabled:opacity-40"
            title={t("flash.sendToNotes")}
            aria-label={t("flash.sendToNotes")}
          >
            <NotebookPen className="size-3.5" />
          </button>

          {/* Report + (for admins) edit the card in place. Both icon-only: the
              header row is tight on a phone and these are infrequent actions. */}
          <button
            onClick={() => { haptic("selection"); setReportOpen(true); }}
            disabled={!currentCard}
            className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground active:text-foreground transition-colors ms-1 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target disabled:opacity-40"
            title={t("flash.report")}
            aria-label={t("flash.report")}
          >
            <LifeBuoy className="size-3.5" />
          </button>

          {/* Undo the last rating. A mis-tap on a four-button bar is easy — an
              "easy" mis-tap schedules the card weeks out, and without this the
              only recovery was resetting the whole deck. */}
          {undoEntry && (
            <button
              onClick={undoLastRating}
              className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground active:text-foreground transition-colors ms-1 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target"
              title={t("flash.undo")}
              aria-label={t("flash.undo")}
            >
              <Undo2 className="size-3.5" />
            </button>
          )}
          {isAdminUser && (
            <button
              onClick={editCardInAdmin}
              disabled={!canEditCardInAdmin}
              className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground active:text-foreground transition-colors ms-1 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target disabled:opacity-40"
              title={t("flash.editInAdmin")}
              aria-label={t("flash.editInAdmin")}
            >
              <SquarePen className="size-3.5" />
            </button>
          )}

          {/* Card settings — typography, layout and the repeat algorithm. Icon-only
              below `sm` because the header row is tight on a phone; the label
              appears once there is room. */}
          <button
            onClick={() => { haptic("selection"); setSettingsOpen(true); }}
            className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground active:text-foreground transition-colors ms-1 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target"
            title={t("flash.settings.title")}
            aria-label={t("flash.settings.title")}
          >
            <Sliders className="size-3.5" />
            <span className="hidden sm:inline">{t("flash.settings.shortLabel")}</span>
          </button>
        </header>

        {/* Progress bar */}
        <div className="shrink-0 h-1 bg-muted/40">
          <div
            className="h-full bg-primary transition-all duration-200"
            style={{ width: `${(doneCount / totalCount) * 100}%` }}
          />
        </div>

        {/* Card area — vertical Reels/TikTok-style snap gallery.
            The gallery fills the ENTIRE flex-1 area so the user can start
            a drag from anywhere — including the empty space above/below
            the card. The surrounding empty space is part of the snap
            interaction zone. The rating bar below is IN the flex flow with a
            constant height (it is mounted whether or not it is revealed), so
            flipping the answer resizes nothing and the card never shifts. That
            in-flow footprint is why the page padding is symmetric: the bar
            already reserves its own space, so nothing has to be reserved
            again with an oversized bottom pad. */}
        <div className="flex-1 min-h-0 bg-card" data-walkthrough="flash-card">
          <VerticalSnapGallery
            items={currentDeckCards}
            currentIndex={cardIndex}
            onNavigateNext={nextCard}
            onNavigatePrev={prevCard}
            onTap={flipCard}
            disabled={!canSwipe}
            rtl={rtl}
            threshold={70}
            className="w-full h-full"
            cardClassName="w-full h-full"
            renderItem={(card, idx, _interactive) => (
              <div className="w-full h-full flex items-center justify-center p-4 sm:p-6">
                <div className={cn("w-full self-stretch", flashcardWidthClass(flashSettings.cardWidth))}>
                  {renderFlashcardFace(card, idx === cardIndex ? flipped : false)}
                </div>
              </div>
            )}
          />
        </div>

        {/* Rating bar — IN the flex flow, and mounted whether or not the answer is
            revealed. A constant height is the whole point: revealing the answer
            resizes nothing, so the card never shifts under the user's thumb.
            Before the first flip it reads as a hint strip that teaches the
            interaction rather than as dead space, and the buttons are disabled
            so they are neither tappable nor tabbable yet.

            No safe-area maths here: the outer container already carries
            `safe-pb` / `safe-px`, and the old overlay re-added the bottom inset
            on top of it — roughly 34px of dead space on a notched iPhone. */}
        <div
          className="shrink-0 border-t border-border bg-card/80 px-4 pt-2.5 pb-2 backdrop-blur-md"
          data-walkthrough="flash-rate"
        >
          <div className="max-w-lg mx-auto">
            <div className="text-[11px] uppercase tracking-wider text-muted-foreground text-center mb-2 h-4">
              {t(flipped ? "flash.ratePrompt" : "flash.rateHint")}
            </div>
            <motion.div
              className={cn("grid grid-cols-4 gap-1.5", !flipped && "opacity-30")}
              animate={{ y: flipped ? 0 : 4 }}
              transition={MOTION_TRANSITION.fast}
            >
              <RateButton
                label={t("flash.session.rateAgain")}
                minutes={ratePreview.again.dueInMinutes}
                showInterval={flashSettings.showIntervals}
                disabled={!flipped}
                shortcut="1"
                rating="again"
                color="red"
                icon={X}
                onRate={rateCard}
              />
              <RateButton
                label={t("flash.session.rateHard")}
                minutes={ratePreview.hard.dueInMinutes}
                showInterval={flashSettings.showIntervals}
                disabled={!flipped}
                shortcut="2"
                rating="hard"
                color="orange"
                icon={RotateCcw}
                onRate={rateCard}
              />
              <RateButton
                label={t("flash.session.rateGood")}
                minutes={ratePreview.good.dueInMinutes}
                showInterval={flashSettings.showIntervals}
                disabled={!flipped}
                shortcut="3"
                rating="good"
                color="emerald"
                icon={Check}
                onRate={rateCard}
              />
              <RateButton
                label={t("flash.session.rateEasy")}
                minutes={ratePreview.easy.dueInMinutes}
                showInterval={flashSettings.showIntervals}
                disabled={!flipped}
                shortcut="4"
                rating="easy"
                color="blue"
                icon={Zap}
                onRate={rateCard}
              />
            </motion.div>
            {/* Only the bindings that are NOT already printed on a button —
                the rating digits live in each RateButton's own kbd chip, and
                duplicating them here cost four labels and a line of height. */}
            {flashSettings.showKeyboardHints && (
              <div className="hidden sm:flex items-center justify-center gap-3 mt-1.5 text-[11px] text-muted-foreground/40">
                <span><kbd className="px-1 py-0.5 rounded border border-border text-[11px]">←</kbd><kbd className="px-1 py-0.5 rounded border border-border text-[11px]">→</kbd> {t("flash.keyboardNav")}</span>
                <span><kbd className="px-1 py-0.5 rounded border border-border text-[11px]">Esc</kbd> {t("flash.exit")}</span>
              </div>
            )}
          </div>
        </div>

        <FlashcardSettingsPanel
          open={settingsOpen}
          onClose={() => setSettingsOpen(false)}
        />

        {/* The panel is scoped to this deck so the note list shows only notes
            taken from it; `boundaryOpen` keeps the lazy chunk's failure from
            painting an empty box before the first note is ever opened. */}
        <NotesPanel
          open={notesOpen}
          boundaryOpen={notesOpen}
          onClose={() => setNotesOpen(false)}
          createSignal={notesCreateSeq}
          createPrefill={cardNotePrefill}
          packUid={studyNode?.uid}
          packTitle={studyNode?.title}
        />

        {/* Mounted only while reporting so its subtree does not sit in the
            flashcards route's static chunk graph. */}
        {reportOpen && (
          <ReportTicketDialog
            open
            onOpenChange={setReportOpen}
            source="flashcard"
            context={reportContext}
          />
        )}
        {sessionDialog}
      </div>
    );
  }

  /* ── Folder pages (one NavigationStack layer per folder depth) ── */
  // Mirrors the QBank Content tab: each drilled folder renders its own keyed
  // layer (key = folder uid), so drilling deeper pushes a new slide-in layer
  // and swiping back pops exactly one level, revealing the parent folder
  // underneath. Branch rows drill deeper; leaf decks start a session.
  const renderFolderPage = (folder: ContentTreeNode, depth: number) => {
    const children = visibleChildren(folder);
    const totalCards = nodeCardCount(folder);
    const totalDue = dueByUid.get(folder.uid) ?? 0;
    const backLabel = depth > 0
      ? (pathNodes[depth - 1]?.title ?? t("flash.home.allDecks"))
      : t("flash.home.allDecks");
    const packUrls = collectPackUrls(folder);
    return (
      <div key={folder.uid} className="max-w-5xl mx-auto px-4 md:px-8 py-8">
        {/* Header */}
        <div className="mb-6">
          <button
            onClick={() => popFolder(depth)}
            className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors mb-3"
          >
            <ArrowLeft className="size-3.5" />
            {backLabel}
          </button>
          <div className="flex items-center gap-2 text-xs text-muted-foreground mb-1">
            <Layers className="size-3.5" />
            <span>{ENGINE_META.flashcard.label}</span>
          </div>
          <h1 className="text-2xl md:text-3xl font-bold tracking-tight mb-1">
            {folder.title}
          </h1>
          <p className="text-sm text-muted-foreground">
            {t("flash.dueToday", { due: totalDue, total: totalCards })}
          </p>
        </div>

        {/* Study All + Export + Offline buttons */}
        <div className="flex flex-wrap items-center gap-2 mb-3">
          <button
            onClick={() => void openSessionDialog(folder)}
            className="h-10 px-4 rounded-xl bg-primary text-primary-foreground font-medium text-sm hover:bg-primary/90 transition-colors flex items-center gap-2"
          >
            <GraduationCap className="size-4" />
            {t("flash.home.studyAll")}
          </button>
          <button
            onClick={() => {
              haptic("selection");
              setAnkiNode(folder);
            }}
            className="h-10 px-4 rounded-xl border border-border text-foreground font-medium text-sm hover:bg-muted/60 transition-colors flex items-center gap-2"
          >
            <Download className="size-4" />
            {t("flash.exportAnki")}
          </button>
          <ContentCacheButton packId={folder.uid} urls={packUrls} />
        </div>

        {/* Child deck grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {children.map((child) => {
            const isBranch = child.items.length > 0;
            const count = nodeCardCount(child);
            const dueCount = dueByUid.get(child.uid) ?? 0;
            return (
              <button
                key={child.uid}
                onClick={() => {
                  if (isBranch) {
                    pushFolder(child);
                  } else {
                    void openSessionDialog(child);
                  }
                }}
                {...(!isBranch ? ctxLinkAttrs(routeFor("flashcards", { uid: child.uid }), child.title) : {})}
                className="osler-fade-in text-left bg-card border border-border rounded-xl p-5 hover:border-primary/40 hover:shadow-e2 hover:bg-primary/[0.02] transition-colors group"
              >
                <div className="flex items-center gap-3 mb-3">
                  <div
                    className="size-11 rounded-xl flex items-center justify-center shrink-0"
                    style={{
                      backgroundColor: `color-mix(in oklch, ${FLASHCARD_COLOR} 15%, transparent)`,
                      color: FLASHCARD_COLOR,
                    }}
                  >
                    {isBranch ? <Folder className="size-5" /> : <Layers className="size-5" />}
                  </div>
                  <div className="min-w-0">
                    <h3 className="font-semibold truncate">{child.title}</h3>
                    <p className="text-xs text-muted-foreground">
                      {isBranch
                        ? t("flash.home.subdecks", { n: child.items.length })
                        : t("flash.home.cards", { n: count })}
                    </p>
                  </div>
                  <ChevronRight className="size-4 text-muted-foreground/40 group-hover:text-muted-foreground transition-colors ml-auto shrink-0" />
                </div>
                {child.description && (
                  <p className="text-xs text-muted-foreground/70 line-clamp-2 mb-3">
                    {child.description}
                  </p>
                )}
                {dueCount > 0 && (
                  <div className="flex items-center gap-1.5">
                    <span className="inline-flex items-center gap-1 text-xs font-medium text-warning bg-warning/10 px-2 py-0.5 rounded-full">
                      <Clock className="size-3" />
                      {t("flash.dueCount", { count: dueCount })}
                    </span>
                  </div>
                )}
                {dueCount === 0 && count > 0 && (
                  <span className="text-xs text-muted-foreground/50">{t("flash.allReviewed")}</span>
                )}
              </button>
            );
          })}
        </div>
      </div>
    );
  };

  /* ── Decks view (grid + folder stack) ───────────────────────────────── */
  // The home layer (decks grid) renders underneath; one pushed layer per
  // folder depth slides in on drill-down and pops on swipe-back — the same
  // iOS-style stack as Settings and the QBank Content tab.
  return (
    <motion.div {...swipeDismissProps} className="h-full">
      <NavigationStack
        className="h-full"
        homeClassName=""
        subpageClassName="osler-page"
        rtl={rtl}
        home={renderDecksView()}
        subpage={pathNodes.map((folder, depth) => renderFolderPage(folder, depth))}
        onBack={() => popFolder()}
      />
      <AnkiExportDialog
        node={ankiNode}
        exporting={ankiExporting}
        onClose={() => setAnkiNode(null)}
        onConfirm={() => void confirmAnkiExport()}
      />
      {sessionDialog}
      {resetDialog}
    </motion.div>
  );
}

function RateButton({
  label,
  minutes,
  showInterval,
  shortcut,
  rating,
  color,
  icon: Icon,
  disabled,
  onRate,
}: {
  label: string;
  /** Minutes until this card would come back if rated this way. */
  minutes: number;
  showInterval?: boolean;
  shortcut: string;
  rating: ReviewRating;
  color: "red" | "orange" | "emerald" | "blue";
  icon: React.ComponentType<{ className?: string }>;
  disabled?: boolean;
  onRate: (r: ReviewRating) => void;
}) {
  const { t } = useI18n();
  const due = formatDueIn(minutes);
  const colorMap = {
    red: "border-destructive/40 hover:border-destructive hover:bg-destructive/10 text-destructive",
    orange: "border-warning/40 hover:border-warning hover:bg-warning/10 text-warning",
    emerald: "border-success/40 hover:border-success hover:bg-success/10 text-success",
    blue: "border-info/40 hover:border-info hover:bg-info/10 text-info",
  };

  return (
    <Button
      type="button"
      variant="outline"
      disabled={disabled}
      onClick={() => onRate(rating)}
      className={cn(
        "h-auto w-full flex-col gap-0.5 px-1.5 py-2 rounded-xl border-2 transition-all",
        colorMap[color],
      )}
    >
      <Icon className="size-4" />
      <span className="text-xs font-semibold">{label}</span>
      {/* Computed from the same scheduler that records the review, so the
          label can never promise a time the scheduler won't honour. Hidden
          lines are kept at their height (`invisible`, not removed) so turning
          the setting off never resizes the bar under the user's finger. */}
      {showInterval === false ? (
        <span className="text-[11px] opacity-70 invisible" aria-hidden />
      ) : (
        <span className="text-[11px] opacity-70 tabular-nums">
          {t(`flash.interval.${due.unit}`, { n: due.value })}
        </span>
      )}
      {/* Desktop only: the bar's footprint is reserved permanently now, so
          every pixel here is permanent mobile height. The same binding is
          listed in the hint strip below the grid on larger screens. */}
      <kbd className="hidden sm:inline text-[11px] px-1 py-0.5 rounded border border-current/20 opacity-50">
        {shortcut}
      </kbd>
    </Button>
  );
}
