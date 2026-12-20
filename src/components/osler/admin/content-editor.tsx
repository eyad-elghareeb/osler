"use client";

import { isAdminRole } from "@/lib/osler/roles";
import { readLocal } from "@/lib/osler/local";
import * as React from "react";
import { formatNumber } from "@/lib/number-format";
import {
  Save,
  Send,
  Upload,
  Trash2,
  ScanSearch,
  ArrowLeft,
  ArrowUp,
  ArrowDown,
  ChevronRight,
  Pin,
  PinOff,
  Code2,
  Columns2,
  GitMerge,
  MoreHorizontal,
  Info,
  FormInput,
  CheckCircle2,
  XCircle,
  Loader2,
  ShieldCheck,
  ShieldAlert,
  PackagePlus,
  AlertTriangle,
  Repeat2,
  X,
  Bell,
  BellOff,
  FilePenLine,
  MessageSquareWarning,
  Eye,
  BarChart3,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import {
  Tabs,
  TabsList,
  TabsTrigger,
  TabsContent,
} from "@/components/ui/tabs";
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
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useI18n } from "@/components/osler/i18n-provider";
import { useAdminSettings } from "@/components/osler/admin/admin-settings-context";
import type { AdminRecentItem } from "@/components/osler/admin/admin-settings-context";
import { useAdminIdentity } from "@/components/osler/admin/admin-context";
import { haptic } from "@/lib/osler/native";
import { m as Motion } from "framer-motion";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import { useHideOnScroll } from "@/hooks/use-hide-on-scroll";
import { useShortcutBindings } from "@/hooks/use-shortcuts";
import { matchSingleChordBinding } from "@/components/osler/qbank/shared";
import { cn } from "@/lib/utils";
import { LoadingState, SegmentedControl } from "@/components/osler/ui-primitives";
import { LoadFailedState } from "@/components/osler/admin/load-failed-state";
import { clearSidecarCache } from "@/lib/osler/articles";
import { clearContentCache, loadContentForTypes } from "@/lib/osler/content";
import { invalidateContentVersion } from "@/lib/osler/content-version";
import {
  adminApi,
  errText,
  AdminApiError,
  type ContentObject,
  type AdminCapabilities,
  type ContentType,
  type AdminSupportTicket,
} from "@/components/osler/admin/admin-api";
import { previewPublishChanges, type PublishPreview } from "@/lib/osler/publish-preview";
import { StudentPreviewDialog } from "@/components/osler/admin/student-preview-dialog";
import { ContentQuestionStatsDialog } from "@/components/osler/admin/content-question-stats-dialog";
import { useToast } from "@/hooks/use-toast";
import { JsonCodeEditor } from "@/components/osler/admin/editors/json-code-editor";
import {
  QuizEditor,
  FlashcardEditor,
  OsceEditor,
  VideoEditor,
  LibraryArticleEditor,
  WrittenEditor,
  BankEditor,
  MixedEditor,
} from "@/components/osler/admin/editors/structured-editors";
import { r2KeyToWorkerUrl, formatBytes } from "@/components/osler/admin/editors/image-upload";
import {
  extractStems,
  findIntraPackDuplicates,
  buildShingleIndex,
  findLibraryMatches,
  mergeParsedPair,
  locateItem,
  unionStrings,
  type LibraryStem,
  type LibraryMatch,
  type StemPair,
} from "@/components/osler/admin/editors/duplicates";
// Small shell (the heavy epubjs reader inside is dynamically imported), so a
// static import keeps prop types exact without growing the initial bundle.
import { ArtifactEditor, type ArtifactKind } from "@/components/osler/admin/editors/structured/artifact-editor";
import { scrollRowIntoView } from "@/components/osler/admin/editors/structured/shared";
import dynamic from "next/dynamic";
const ConvertDialog = dynamic(
  () => import("@/components/osler/admin/content-studio/convert-dialog").then((m) => ({ default: m.ConvertDialog })),
  { ssr: false },
);
import { convertOptionsFrom } from "@/components/osler/admin/content-studio/converters";
import { studioFolderForKey } from "@/components/osler/admin/content-studio/types";
import { dateLocale } from "@/lib/osler/i18n";
import {
  PublishDivergedDialog,
  LIVE_DIVERGED_MARKER,
} from "@/components/osler/admin/content-studio/publish-diverged-dialog";
import {
  arrayBufferToDataUri,
  dataUriApproxBytes,
  dataUriToBytes,
  hasPdfMagic,
  hasZipMagic,
  isEpubDataUri,
  EPUB_MIME,
  PDF_MIME,
} from "@/components/osler/admin/editors/epub-tools";

/** True for artifact keys whose bytes must travel as data URIs, never text. */
function isBinaryArtifactKey(key: string): boolean {
  const lower = key.toLowerCase();
  return lower.endsWith(".pdf") || lower.endsWith(".epub");
}

/** Draft bodies larger than this never materialize for preview — the one-time
 *  base64 decode alone would freeze the tab. Metadata stays editable. */
const DRAFT_PREVIEW_MAX_BYTES = 40_000_000;

/** Explicit Replace uploads larger than this are refused before reading. */
const ARTIFACT_REPLACE_MAX_BYTES = 100 * 1024 * 1024;

class ArtifactPreviewTooLargeError extends Error {}

const STATUS_COLOR: Record<string, string> = {
  draft: "text-muted-foreground",
  pending: "text-warning",
  published: "text-success",
  rejected: "text-destructive",
};

interface ContentEditorProps {
  /** Managed content_object id. Mutually exclusive with `rawR2Key`. */
  id?: string;
  /** Raw R2 key (e.g. "content-files/library/asthma.md") to edit in place
   *  without a backing content_object. When set, the editor loads the body
   *  directly from the Worker's /v1/content/* endpoint and saves via
   *  /v1/admin/content/upload-file. */
  rawR2Key?: string;
  /** Question/prompt id to expand + scroll to on load (`?focus=` deep link,
   *  e.g. from a support-ticket shortcut). */
  focusId?: string | null;
  /** Support-ticket id this edit was opened from (`?from=tickets&ticketId=`).
   *  When set, the back button returns to that ticket's dialog so the admin
   *  fixes the reported item and lands back on triage. */
  returnTicketId?: string | null;
  capabilities: AdminCapabilities;
}

type EditorMode = "form" | "code";

export function ContentEditor({ id, rawR2Key, focusId, returnTicketId, capabilities }: ContentEditorProps) {
  const { t, lang } = useI18n();
  const { settings, update: updateSettings } = useAdminSettings();
  const identity = useAdminIdentity();
  const { toast } = useToast();
  const router = useRouter();

  const isRawMode = !id && !!rawR2Key;

  const [obj, setObj] = React.useState<ContentObject | null>(null);
  const canEdit = isAdminRole(identity.user.role) || (!isRawMode && !!obj && obj.created_by === identity.user.id);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  /** Bumped by the retry action to re-run the load effect. */
  const [loadNonce, setLoadNonce] = React.useState(0);
  const [body, setBody] = React.useState("");
  const [dirty, setDirty] = React.useState(false);
  // `dirty` is also read from a timer callback scheduled in the render BEFORE
  // the edit landed, where the state was still false. That closure never sees
  // the update, so a single change event (a paste, a drop, a programmatic
  // fill) was never autosaved: the timer fired, read `dirty === false` and
  // returned, and nothing rescheduled it. Typing hid it, because later
  // keystrokes schedule from renders where the state is already true. The ref
  // is what the timer reads; the state stays for rendering.
  const dirtyRef = React.useRef(dirty);
  const markDirty = (value: boolean) => {
    dirtyRef.current = value;
    setDirty(value);
  };
  const [saving, setSaving] = React.useState(false);
  const [lastSavedAt, setLastSavedAt] = React.useState<number | null>(null);
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);
  const [publishOpen, setPublishOpen] = React.useState(false);
  /** Live-divergence refusal from the last publish attempt (409): the live
   *  student file changed since the last publish, so the dialog asks before
   *  the draft overwrites it. */
  const [diverged, setDiverged] = React.useState<{ detail: string; targetPath?: string } | null>(null);
  const [divergedBusy, setDivergedBusy] = React.useState<null | "live" | "force">(null);
  const [convertOpen, setConvertOpen] = React.useState(false);
  // Duplicate dialog state — intra-pack pairs merge in place, the library
  // tab scans every other MCQ pack read-only.
  const [previewOpen, setPreviewOpen] = React.useState(false);
  const [qstatsOpen, setQstatsOpen] = React.useState(false);
  // Driven by the URL on load, and later by the analytics dialog's Fix action.
  // The structured editors use this to expand a collapsed parent row before
  // scrolling, which a one-shot querySelector cannot do for nested questions.
  const [activeFocusId, setActiveFocusId] = React.useState<string | null>(focusId ?? null);
  React.useEffect(() => { setActiveFocusId(focusId ?? null); }, [focusId, id]);
  const [dupeOpen, setDupeOpen] = React.useState(false);
  const [dupeTab, setDupeTab] = React.useState<"intra" | "library">("intra");
  const [dupePhase, setDupePhase] = React.useState<"loading" | "comparing" | "done">("loading");
  const [dupeResults, setDupeResults] = React.useState<LibraryMatch[]>([]);
  const [intraPairs, setIntraPairs] = React.useState<StemPair[]>([]);
  const [mergingPair, setMergingPair] = React.useState<string | null>(null);
  // Metadata dialog — the old always-visible sidebar + mobile disclosure,
  // collapsed into one info-button panel.
  const [metaOpen, setMetaOpen] = React.useState(false);
  const [publishTargetPath, setPublishTargetPath] = React.useState("");
  const [publishSilent, setPublishSilent] = React.useState(false);
  const [publishPreview, setPublishPreview] = React.useState<PublishPreview | null>(null);
  const [publishPreviewLoading, setPublishPreviewLoading] = React.useState(false);
  const [linkedTicket, setLinkedTicket] = React.useState<AdminSupportTicket | null>(null);
  const [resolveReport, setResolveReport] = React.useState(true);
  // Unsaved-changes-on-back confirmation — replaces the old `confirm()` so
  // the prompt is a proper modal (dismissible, focus-trapped, keyboard-
  // accessible) rather than a blocking native dialog.
  const [unsavedBackOpen, setUnsavedBackOpen] = React.useState(false);
  const [validating, setValidating] = React.useState(false);
  const [validationErrors, setValidationErrors] = React.useState<string[] | null>(null);
  const [showValidation, setShowValidation] = React.useState(false);
  const [mode, setMode] = React.useState<EditorMode>("form");
  const [artifactContentType, setArtifactContentType] = React.useState<"md" | "pdf" | "html" | "epub">("md");
  /**
   * Binary artifact mode (EPUB/PDF): the archive bytes are NEVER held in
   * editor state. The reader streams from `previewUrl` (a parent-owned blob
   * URL, revoked on navigation/replace), metadata edits persist only the
   * sidecar, and Replace uploads straight to storage. This is what keeps a
   * 100MB book from freezing the tab on open.
   */
  const [binaryArtifact, setBinaryArtifact] = React.useState<ArtifactKind | null>(null);
  const [previewUrl, setPreviewUrl] = React.useState<string | null>(null);
  const [previewSize, setPreviewSize] = React.useState<number | null>(null);
  const [previewLoading, setPreviewLoading] = React.useState(false);
  const [previewTooLarge, setPreviewTooLarge] = React.useState(false);
  const [previewFailed, setPreviewFailed] = React.useState(false);
  const [replacing, setReplacing] = React.useState(false);
  const previewUrlRef = React.useRef<string | null>(null);
  const [adopting, setAdopting] = React.useState(false);
  /**
   * Article sidecar metadata (library .md only). Lives OUTSIDE the markdown
   * body — persisted as `<article>.meta.json` (raw / published) or the
   * object's `assets/meta.json` draft asset (managed), so the WYSIWYG editor
   * never has to touch frontmatter.
   */
  const [articleMeta, setArticleMeta] = React.useState<Record<string, unknown> | null>(null);
  const articleMetaRef = React.useRef<Record<string, unknown> | null>(null);
  articleMetaRef.current = articleMeta;
  const debounceRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  // Latest body, kept in a ref so the debounced autosave and a manual save
  // always write the most recent content — never a stale snapshot captured
  // when the timer was scheduled (which could otherwise land AFTER a newer
  // save and revert the draft).
  const bodyRef = React.useRef(body);
  const savingRef = React.useRef(false);
  const mutatingRef = React.useRef(false);
  const editRevRef = React.useRef(0);
  /** updated_at the loaded draft was read with — the compare-and-swap token
   *  for every draft write. Refreshed on each successful save so rapid
   *  autosaves never trip over each other; a write based on an older token is
   *  refused by the worker (409) instead of reverting newer work. */
  const draftTokenRef = React.useRef<number | null>(null);

  type DraftSaveOutcome = { ok: true } | { ok: false; conflict: boolean; error: unknown };
  /** Persist the draft with the concurrency token. Never throws: silent
   *  callers (autosave) ignore failures — a manual save surfaces them — and
   *  only a success advances the token. */
  async function persistDraft(nextBody: string): Promise<DraftSaveOutcome> {
    if (!id || isRawMode) return { ok: false, conflict: false, error: new Error("Nothing to save") };
    try {
      const token = draftTokenRef.current;
      const res = await adminApi.saveDraft(id, nextBody, token == null ? undefined : { expectedUpdatedAt: token });
      if (res.updatedAt !== undefined) draftTokenRef.current = res.updatedAt;
      return { ok: true };
    } catch (error) {
      return { ok: false, conflict: error instanceof AdminApiError && error.status === 409, error };
    }
  }

  // Floating scroll shortcuts — the form list and the code textarea scroll
  // internally, and modes unmount the container, so resolve it from the
  // root on each use instead of holding a stale element ref.
  const editorRootRef = React.useRef<HTMLDivElement | null>(null);
  const resolveScrollEl = React.useCallback((): HTMLElement | null => {
    const root = editorRootRef.current;
    if (!root) return null;
    // Form inputs contain their own textareas — never mistake one for the
    // pane. Only code mode scrolls a textarea.
    const el = mode === "code"
      ? root.querySelector("textarea")
      : root.querySelector("[data-editor-scroll]");
    return el instanceof HTMLElement ? el : null;
  }, [mode]);
  // Each shortcut shows only while its direction can actually scroll, so
  // short packs show nothing and long ones show exactly what's useful.
  const [scrollEdges, setScrollEdges] = React.useState({ top: false, bottom: false });

  // When the editor was opened from a support ticket, load that ticket so the
  // publish dialog can offer to close the loop after the fix lands.
  React.useEffect(() => {
    if (!returnTicketId) return;
    let live = true;
    adminApi.getTicketThread(returnTicketId)
      .then((res) => {
        if (!live) return;
        const rows = res.tickets ?? [];
        setLinkedTicket(rows.find((row) => row.id === returnTicketId) ?? rows[0] ?? null);
      })
      .catch(() => {});
    return () => { live = false; };
  }, [returnTicketId]);

  // A read-only change summary is fetched only when the publish dialog opens.
  React.useEffect(() => {
    if (!publishOpen || !id || isRawMode) return;
    let live = true;
    setPublishPreviewLoading(true);
    flushFormBody();
    const draftBody = bodyRef.current;
    if (!draftBody) {
      setPublishPreview(null);
      setPublishPreviewLoading(false);
      return;
    }
    adminApi.getDiff(id)
      .then((diff) => { if (live) setPublishPreview(previewPublishChanges(diff.published, draftBody)); })
      .catch(() => { if (live) setPublishPreview(null); })
      .finally(() => { if (live) setPublishPreviewLoading(false); });
    return () => { live = false; };
  }, [publishOpen, id, isRawMode]);

  // NOTE: no `body.length` dep — every keystroke used to remove/re-add the
  // scroll listener and recompute edges. The listener itself updates edges
  // on scroll. `loading` stays: the effect first runs while the spinner is
  // up (no scroll container yet → early return with NO listener), so it
  // must re-resolve once the load finishes or the buttons never appear.
  // Mode switches re-resolve via resolveScrollEl.
  React.useEffect(() => {
    const el = resolveScrollEl();
    if (!el) {
      setScrollEdges({ top: false, bottom: false });
      return;
    }
    const update = () => {
      const max = el.scrollHeight - el.clientHeight;
      setScrollEdges((prev) => {
        const next = { top: el.scrollTop > 300, bottom: max - el.scrollTop > 300 };
        return prev.top === next.top && prev.bottom === next.bottom ? prev : next;
      });
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    return () => el.removeEventListener("scroll", update);
  }, [resolveScrollEl, loading]);

  // Draft content type for gating MCQ-only tools (duplicate scan, bulk
  // import, test-drive). Managed mode reads it off the object; raw mode
  // infers from the key + body (memoized — the inference JSON-parses).
  const draftType = React.useMemo<ContentType | null>(() => {
    if (obj?.content_type) return obj.content_type;
    if (isRawMode) {
      try {
        return inferContentTypeFromR2Key(rawR2Key ?? "", body);
      } catch {
        return null;
      }
    }
    return null;
  }, [obj?.content_type, isRawMode, rawR2Key, body]);
  const isMcqPack = draftType === "quiz" || draftType === "bank" || draftType === "written" || draftType === "mixed";

  // Breadcrumb trail: Studio › path segments › title › focused question.
  // Middle segments are location context only — the studio hub has no
  // folder deep-link, so only the Studio root and the focused question
  // (scrolls to its row) are clickable.
  const crumbs = React.useMemo(() => {
    const raw = !isRawMode && obj
      ? (obj.target_path || obj.published_r2_key || obj.r2_key_base || "")
      : (rawR2Key ?? "");
    const stripped = raw.replace(/^content-files\/[^/]+\//, "");
    const parts = stripped.split("/").filter(Boolean);
    if (parts.length > 0 && parts[parts.length - 1].includes(".")) parts.pop();
    return parts;
  }, [isRawMode, obj, rawR2Key]);

  function scrollToQuestionRow(qid: string) {
    haptic("selection");
    const root = editorRootRef.current;
    if (!root || typeof document === "undefined") return;
    const safeId = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(qid) : qid.replace(/["\\]/g, "\\$&");
    const el = root.querySelector(`[data-focus-id="${safeId}"]`);
    if (el instanceof HTMLElement) scrollRowIntoView(el, true);
  }

  /** Route both the breadcrumb and the analytics Fix action through the focused
   *  id: the structured editors expand collapsed parent rows for nested ids
   *  (bank passage sub-questions, EMQ stems) before scrolling to them. */
  function focusQuestion(qid: string) {
    haptic("selection");
    // The editors expand a collapsed parent only when focusId CHANGES. On a
    // repeat click (or when the id arrived via ?focus= at mount) the id is
    // already current, so bounce it to null and back to re-run that effect;
    // a plain scroll would land on a collapsed, invisible row.
    if (activeFocusId === qid) {
      setActiveFocusId(null);
      window.setTimeout(() => setActiveFocusId(qid), 0);
    } else {
      setActiveFocusId(qid);
    }
  }

  function scrollEditorTo(edge: "top" | "bottom") {
    haptic("light");
    const el = resolveScrollEl();
    if (!el) return;
    const reduce = typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ top: edge === "top" ? 0 : el.scrollHeight, behavior: reduce ? "auto" : "smooth" });
  }

  // Recent-items tracking — the studio rail's shortcut list. Silent write
  // (no buzz/toast) on every editor open; deduped + capped.
  const recentKey = isRawMode ? `raw:${rawR2Key ?? ""}` : (obj?.id ?? null);
  function recentEntry(): AdminRecentItem | null {
    if (!recentKey) return null;
    // The rail's "show in folder" button needs the studio folder holding
    // the file. Prefer the published key (full category path); unpublished
    // packs fall back to target_path under their engine's category.
    let folder: string | null = null;
    if (isRawMode) {
      folder = studioFolderForKey(rawR2Key);
    } else if (obj?.published_r2_key) {
      folder = studioFolderForKey(obj.published_r2_key);
    } else if (obj?.target_path) {
      const cat = obj.content_type === "flashcard" ? "flashcard"
        : obj.content_type === "osce" ? "osce"
        : obj.content_type === "library" ? "library"
        : obj.content_type === "video" ? "videos"
        : "qbank";
      folder = `${cat}/${obj.target_path}`.replace(/\/$/, "") || null;
    }
    return {
      id: recentKey,
      title: isRawMode
        ? ((rawR2Key ?? "").split("/").pop() || recentKey)
        : (obj?.title || t("admin.content.untitled")),
      type: isRawMode ? "raw" : (obj?.content_type ?? "draft"),
      at: Date.now(),
      rawKey: isRawMode ? (rawR2Key ?? null) : null,
      folder,
    };
  }
  React.useEffect(() => {
    const entry = recentEntry();
    if (!entry) return;
    const curr = settings.recentItems;
    if (curr[0]?.id === entry.id) return;
    updateSettings("recentItems", [entry, ...curr.filter((r) => r.id !== entry.id)].slice(0, 12), undefined, { silent: true });
    // Runs once per opened item — curr is read, never a dep.
  }, [recentKey]);

  const isPinned = recentKey != null && settings.pinnedItems.some((p) => p.id === recentKey);
  function togglePin() {
    const entry = recentEntry();
    if (!entry) return;
    haptic("selection");
    if (isPinned) {
      updateSettings("pinnedItems", settings.pinnedItems.filter((p) => p.id !== entry.id));
    } else {
      updateSettings("pinnedItems", [entry, ...settings.pinnedItems.filter((p) => p.id !== entry.id)].slice(0, 30));
    }
  }

  // Scroll-away breadcrumb — the secondary chrome hides on scroll-down and
  // returns on scroll-up (same shared controller as the mobile top bar, so
  // all chrome moves together). This replaces the old focus-mode toggle:
  // reading room is reclaimed by scrolling, not by a mode switch.
  // reservePx is the breadcrumb row's layout height; collapse is skipped
  // when the pack would become unscrollable without it.
  const chromeHidden = useHideOnScroll(isRawMode ? (rawR2Key ?? "raw") : (id ?? "editor"), { reservePx: 34 });

  // ── Large-file handling ──────────────────────────────────────────────
  // Three rules keep 400KB+ documents responsive:
  //   1. Parse once per body — the parse result is cached against the exact
  //      text it came from (parsedSourceRef) and reused by mode inference.
  //   2. In form mode the parsed object is the live source of truth — it
  //      updates synchronously so controlled inputs never lag, while the
  //      serialized body follows on a short debounce (a 400KB stringify per
  //      keystroke is what freezes typing).
  //   3. Code-mode re-parses debounce ~300ms after typing pauses.
  const LARGE_BODY = 150_000;
  const [parseState, setParseState] = React.useState<{
    parsed: any;
    error: string | null;
    parsing: boolean;
  }>({ parsed: null, error: null, parsing: false });
  const parseTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const formSyncTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const parsedRef = React.useRef<any>(null);
  /** The exact body text that parsedRef/parseState came from. */
  const parsedSourceRef = React.useRef<string | null>(null);

  const computeParse = React.useCallback((text: string) => {
    parsedSourceRef.current = text;
    try {
      const parsed = JSON.parse(text);
      parsedRef.current = parsed;
      setParseState({ parsed, error: null, parsing: false });
    } catch (err) {
      parsedRef.current = null;
      setParseState({
        parsed: null,
        error: String(err).replace(/^SyntaxError:\s*/, ""),
        parsing: false,
      });
    }
  }, []);

  /** Serialize the latest parsed document into the body (ref + state). */
  function syncBodyFromParsed() {
    const s = JSON.stringify(parsedRef.current ?? {}, null, 2);
    parsedSourceRef.current = s;
    bodyRef.current = s;
    setBody(s);
  }

  // Flush any pending debounced form-mode serialization so saves,
  // validation, and mode switches always see the latest text.
  function flushFormBody() {
    if (formSyncTimerRef.current) {
      clearTimeout(formSyncTimerRef.current);
      formSyncTimerRef.current = null;
      syncBodyFromParsed();
    }
  }

  // Duplicate dialog — the intra-pack tab is synchronous (merge in place),
  // the library tab fetches every MCQ pack once (cached after the first run)
  // and compares draft stems against a shingle index. The pack being edited
  // is excluded by path + title so saving a published pack doesn't flag itself.
  async function openDupeDialog() {
    const stems = extractStems(parsedRef.current);
    if (stems.length === 0) {
      toast({ title: t("admin.content.editor.dupNoQuestions") });
      return;
    }
    haptic("selection");
    let pairs: StemPair[] = [];
    try {
      pairs = findIntraPackDuplicates(stems);
    } catch {
      pairs = [];
    }
    setIntraPairs(pairs);
    setDupeTab("intra");
    setDupeResults([]);
    setDupePhase("loading");
    setDupeOpen(true);
    try {
      const { items } = await loadContentForTypes(["quiz", "bank", "written", "mixed"]);
      const fold = (s: string) => s.toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]/g, "");
      const selfKeys = new Set<string>();
      const raw = !isRawMode && obj
        ? (obj.target_path || obj.published_r2_key || obj.r2_key_base || "")
        : (rawR2Key ?? "");
      if (raw) {
        selfKeys.add(fold(raw));
        const noFile = raw.split("/").slice(0, -1).join("/");
        if (noFile) selfKeys.add(fold(noFile));
      }
      const selfTitle = fold(!isRawMode ? (obj?.title ?? "") : ((rawR2Key ?? "").split("/").pop() ?? ""));
      const entries: LibraryStem[] = [];
      for (const { node, content } of items) {
        if (!content || typeof content !== "object") continue;
        if (selfKeys.has(fold(node.path)) || (selfTitle && fold(node.title) === selfTitle)) continue;
        for (const s of extractStems(content)) {
          entries.push({ ...s, packTitle: node.title, packPath: node.path });
        }
      }
      // Let the dialog paint "comparing" before the synchronous refine.
      setDupePhase("comparing");
      await new Promise((r) => setTimeout(r, 30));
      setDupeResults(findLibraryMatches(stems, entries, buildShingleIndex(entries), []));
      setDupePhase("done");
    } catch {
      setDupePhase("done");
    }
  }

  /** Fold pair B into pair A: tags union, longest text wins per field, the
   *  fuller option list keeps its answer key. B's row is removed. */
  function mergeIntraPair(pair: StemPair) {
    if (isReadOnly || mergingPair) return;
    const key = `${pair.a.id}≈${pair.b.id}`;
    setMergingPair(key);
    try {
      const res = mergeParsedPair(parsedRef.current, pair.a.id, pair.b.id);
      if (!res) {
        toast({ title: t("admin.content.editor.dupMergeStale"), variant: "destructive" });
        return;
      }
      if (isLibrary) {
        handleBodyChange(typeof res.next === "string" ? res.next : JSON.stringify(res.next));
      } else {
        // Same synchronous path as form edits: parsed is the source of
        // truth, the serialized body follows (debounced on large packs).
        parsedRef.current = res.next;
        setParseState({ parsed: res.next, error: null, parsing: false });
        editRevRef.current++;
        markDirty(true);
        if (validationErrors !== null) setValidationErrors(null);
        if (!isRawMode && settings.autoSaveDrafts) {
          if (debounceRef.current) clearTimeout(debounceRef.current);
          debounceRef.current = setTimeout(() => autoSave(), 2500);
        }
        if ((bodyRef.current?.length ?? 0) <= LARGE_BODY) syncBodyFromParsed();
        else if (!formSyncTimerRef.current) {
          formSyncTimerRef.current = setTimeout(() => {
            formSyncTimerRef.current = null;
            syncBodyFromParsed();
          }, 400);
        }
      }
      try {
        setIntraPairs(findIntraPackDuplicates(extractStems(res.next)));
      } catch {
        setIntraPairs([]);
      }
      haptic("success");
      toast({ title: t("admin.content.editor.dupMerged", { a: pair.a.id, b: pair.b.id }) });
    } finally {
      setMergingPair(null);
    }
  }

  // Intra-pack duplicate warning — non-blocking; the save proceeds and the
  // toast names the colliding ids. Full review + merging is on demand via
  // the toolbar button (openDupeDialog) because the library tab fetches
  // every pack. Deferred to a macrotask so the O(n²) trigram scan never
  // sits on the save's critical path, and skipped for very large packs
  // (the dialog still scans on demand).
  function warnIntraPackDuplicates() {
    if (binaryArtifact) return;
    const snapshot = parsedRef.current;
    setTimeout(() => {
      try {
        const stems = extractStems(snapshot);
        if (stems.length > 800) return;
        const dups = findIntraPackDuplicates(stems);
        if (dups.length === 0) return;
        toast({
          title: t("admin.content.editor.dupWarning", { n: String(dups.length) }),
          description: dups
            .slice(0, 3)
            .map((d) => `${d.a.id} ≈ ${d.b.id}`)
            .join(" · "),
        });
      } catch {
        // Best-effort only — never block a save on the similarity check.
      }
    }, 0);
  }

  /** Parse the latest text right now, cancelling any pending debounced
   *  parse. Used when switching to Form mode so the structured editors
   *  never render a stale snapshot of a large body. */
  function forceParseNow() {
    if (parseTimerRef.current) {
      clearTimeout(parseTimerRef.current);
      parseTimerRef.current = null;
    }
    if (parsedSourceRef.current !== bodyRef.current) computeParse(bodyRef.current);
  }

  function inferModeFromBody(text: string, parsed: any, key: string) {
    // Infer artifact content type from the key extension.
    if (key.endsWith(".md")) setArtifactContentType("md");
    else if (key.endsWith(".pdf") || text.startsWith("data:application/pdf;base64,")) setArtifactContentType("pdf");
    else if (key.endsWith(".epub") || text.startsWith("data:application/epub")) setArtifactContentType("epub");
    else if (key.endsWith(".html") || (text.startsWith("<") && !text.startsWith("---"))) setArtifactContentType("html");
    // Default to code mode for raw files (no form mapping unless we
    // can recognise the shape) — `parsed` comes from the single load-time
    // parse, never a second JSON.parse here.
    if (parsed != null) {
      if (Array.isArray(parsed.questions) || Array.isArray(parsed.passages) || Array.isArray(parsed.emqs) || Array.isArray(parsed.cards) ||
          Array.isArray(parsed.stations) || Array.isArray(parsed.videos) || Array.isArray(parsed.prompts)) {
        setMode("form");
      } else {
        setMode("code");
      }
    } else {
      // Not JSON — if it's markdown, use form (LibraryArticleEditor); otherwise code.
      if (artifactContentType === "md" || key.endsWith(".md")) setMode("form");
      else setMode("code");
    }
  }

  // ── Binary artifact preview (EPUB/PDF) ───────────────────────────────
  // The archive bytes are NEVER held in editor state — the reader streams
  // from a parent-owned blob URL that is revoked on navigation/replace.

  /** Drop the current preview blob URL, if any. */
  function clearPreview() {
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setPreviewUrl(null);
    setPreviewSize(null);
    setPreviewTooLarge(false);
    setPreviewFailed(false);
  }

  /** Adopt a preview blob (takes ownership of its URL lifecycle). */
  function adoptPreviewBlob(blob: Blob) {
    clearPreview();
    previewUrlRef.current = URL.createObjectURL(blob);
    setPreviewUrl(previewUrlRef.current);
    setPreviewSize(blob.size);
  }

  /** Fetch an R2 key's bytes as a Blob (staging via admin, public via worker). */
  async function fetchKeyBlob(r2Key: string): Promise<Blob> {
    if (r2Key.startsWith("content-staging/")) {
      const blob = await adminApi.getR2Binary(r2Key);
      if (blob.size > DRAFT_PREVIEW_MAX_BYTES) throw new ArtifactPreviewTooLargeError();
      return blob;
    }
    const url = r2KeyToWorkerUrl(r2Key);
    if (!url) throw new Error("Cloud not configured");
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${res.status}`);
    const contentLength = Number(res.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > DRAFT_PREVIEW_MAX_BYTES) {
      await res.body?.cancel();
      throw new ArtifactPreviewTooLargeError();
    }
    const blob = await res.blob();
    if (blob.size > DRAFT_PREVIEW_MAX_BYTES) throw new ArtifactPreviewTooLargeError();
    return blob;
  }

  // Revoke the preview URL on unmount (navigation re-runs the load effect,
  // which clears it via clearPreview below).
  React.useEffect(() => () => {
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
  }, []);

  // ── Load body ──
  React.useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setBinaryArtifact(null);
    clearPreview();
    (async () => {
      try {
        if (isRawMode && rawR2Key) {
          // Raw mode — fetch the body. Public keys (content-files/) are
          // served directly by the Worker's public content endpoint; staged
          // keys (content-staging/) are private and go through the
          // admin-gated endpoint instead.
          const loadSidecar = async () => {
            const sideKey = sidecarKeyForR2Key(rawR2Key);
            try {
              let text: string | null = null;
              if (rawR2Key.startsWith("content-staging/")) {
                text = (await adminApi.getR2Content(sideKey)).body;
              } else {
                const url = r2KeyToWorkerUrl(sideKey);
                if (url) {
                  const res = await fetch(url);
                  if (res.ok) text = await res.text();
                }
              }
              if (!cancelled && text) setArticleMeta(JSON.parse(text));
            } catch {}
          };
          // Binary artifacts (EPUB/PDF) enter artifact mode — the archive is
          // never read into editor state (`res.text()` would UTF-8-decode it
          // into mojibake, and base64 staging would freeze the tab). EPUBs
          // preview from a blob URL like the client reader; PDFs show a
          // placeholder. Only the sidecar metadata is editable.
          if (isBinaryArtifactKey(rawR2Key)) {
            const kind: ArtifactKind = rawR2Key.toLowerCase().endsWith(".pdf") ? "pdf" : "epub";
            setBinaryArtifact(kind);
            setArtifactContentType(kind);
            setMode("form");
            bodyRef.current = "";
            setBody("");
            await loadSidecar();
            if (cancelled) return;
            if (kind === "epub") {
              setPreviewLoading(true);
              try {
                const blob = await fetchKeyBlob(rawR2Key);
                if (cancelled) return;
                adoptPreviewBlob(blob);
              } catch {
                if (!cancelled) setPreviewFailed(true);
              } finally {
                if (!cancelled) setPreviewLoading(false);
              }
            }
            return;
          }
          if (rawR2Key.startsWith("content-staging/")) {
            const res = await adminApi.getR2Content(rawR2Key);
            if (cancelled) return;
            const text = res.body;
            bodyRef.current = text;
            setBody(text);
            if (!rawR2Key.endsWith(".md") && !rawR2Key.endsWith(".html") && !rawR2Key.endsWith(".pdf") && !rawR2Key.endsWith(".epub")) {
              computeParse(text);
            }
            inferModeFromBody(text, parsedRef.current, rawR2Key);
            await loadSidecar();
            return;
          }
          const url = r2KeyToWorkerUrl(rawR2Key);
          if (!url) throw new Error("Cloud not configured");
          const res = await fetch(url);
          if (!res.ok) throw new Error(`${res.status}`);
          const text = await res.text();
          if (cancelled) return;
          bodyRef.current = text;
          setBody(text);
          if (!rawR2Key.endsWith(".md") && !rawR2Key.endsWith(".html") && !rawR2Key.endsWith(".pdf") && !rawR2Key.endsWith(".epub")) {
            computeParse(text);
          }
          inferModeFromBody(text, parsedRef.current, rawR2Key);
          if (rawR2Key.endsWith(".md")) await loadSidecar();
        } else if (id) {
          // Managed mode — fetch the content_object + body from the admin API.
          const c = await adminApi.getContent(id, { skipBinaryArtifactBody: true });
          if (cancelled) return;
          setObj(c);
          draftTokenRef.current = c.updated_at ?? null;
          const text = c.body ?? "{}";
          // A published artifact is identified by its file key even when an
          // older managed record carries a text placeholder instead of a data URI.
          const artifactKey = c.published_r2_key || c.target_path || c.r2_key_base || "";
          const lowerArtifactKey = artifactKey.toLowerCase();
          const artifactKindFromKey: ArtifactKind | null = lowerArtifactKey.endsWith(".pdf")
            ? "pdf"
            : lowerArtifactKey.endsWith(".epub")
              ? "epub"
              : null;
          const artifactBody = text.trimStart();
          if (c.content_type === "library" && (artifactBody.startsWith("data:") || artifactKindFromKey)) {
            const kind: ArtifactKind = artifactKindFromKey ?? (artifactBody.startsWith("data:application/pdf") ? "pdf" : "epub");
            setBinaryArtifact(kind);
            setArtifactContentType(kind);
            setMode("form");
            bodyRef.current = "";
            setBody("");
            try {
              let sideText: string | null = null;
              try {
                sideText = await (await adminApi.getAssetBlob(id, "assets/meta.json")).text();
              } catch {}
              if (!sideText && artifactKey) {
                const pubUrl = r2KeyToWorkerUrl(sidecarKeyForR2Key(artifactKey));
                if (pubUrl) {
                  const res = await fetch(pubUrl);
                  if (res.ok) sideText = await res.text();
                }
              }
              if (!cancelled && sideText) setArticleMeta(JSON.parse(sideText));
            } catch {}
            if (cancelled) return;
            if (kind === "epub") {
              // One-time draft decode for books with no published copy. The
              // string is dropped as soon as the blob URL exists, and books
              // past the cap skip preview entirely (metadata stays editable).
              const decodeDraft = () => {
                if (!isEpubDataUri(artifactBody)) {
                  setPreviewFailed(true);
                  return;
                }
                if (dataUriApproxBytes(artifactBody) > DRAFT_PREVIEW_MAX_BYTES) {
                  setPreviewTooLarge(true);
                  return;
                }
                const raw = dataUriToBytes(artifactBody);
                if (raw) adoptPreviewBlob(new Blob([raw as unknown as BlobPart], { type: EPUB_MIME }));
                else setPreviewFailed(true);
              };
              setPreviewLoading(true);
              try {
                // The published copy previews as a blob (no base64 at all).
                if (artifactKey) {
                  try {
                    const blob = await fetchKeyBlob(artifactKey);
                    if (cancelled) return;
                    adoptPreviewBlob(blob);
                  } catch (error) {
                    if (!cancelled && error instanceof ArtifactPreviewTooLargeError) setPreviewTooLarge(true);
                    else if (!cancelled) decodeDraft();
                  }
                } else {
                  decodeDraft();
                }
              } finally {
                if (!cancelled) setPreviewLoading(false);
              }
            }
            return;
          }
          bodyRef.current = text;
          setBody(text);
          if (c.content_type !== "library") computeParse(text);
          // Library sidecar: draft asset first, then the published copy.
          if (c.content_type === "library") {
            try {
              let sideText: string | null = null;
              try {
                sideText = await (await adminApi.getAssetBlob(id, "assets/meta.json")).text();
              } catch {}
              if (!sideText && c.published_r2_key) {
                const pubUrl = r2KeyToWorkerUrl(sidecarKeyForR2Key(c.published_r2_key));
                if (pubUrl) {
                  const res = await fetch(pubUrl);
                  if (res.ok) sideText = await res.text();
                }
              }
              if (!cancelled && sideText) setArticleMeta(JSON.parse(sideText));
            } catch {}
          }
        }
      } catch (e: any) {
        if (!cancelled) {
          setLoadError(e?.message ?? null);
          toast({ title: t("admin.toast.contentNotFound"), variant: "destructive" });
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [id, rawR2Key, isRawMode, t, toast, computeParse, loadNonce]);

  // Auto-pick the best initial editor mode for managed library content.
  React.useEffect(() => {
    if (isRawMode || !obj) return;
    if (obj.content_type === "library") {
      setMode("form");
      const b = obj.body ?? "";
      if (b.startsWith("data:application/pdf;base64,")) setArtifactContentType("pdf");
      else if (isEpubDataUri(b)) setArtifactContentType("epub");
      else if (b.startsWith("<") && !b.startsWith("---")) setArtifactContentType("html");
      else setArtifactContentType("md");
      return;
    }
    // Reuse the load-time parse when it matches the current body; fall back
    // to a synchronous parse only if the cache is cold (e.g. a mode pick
    // raced ahead of the load). Never re-parse per keystroke.
    if (parsedSourceRef.current === bodyRef.current) {
      if (parsedRef.current != null) {
        setMode(isFormSupported(obj.content_type, parsedRef.current) ? "form" : "code");
      } else {
        setMode("code");
      }
    } else {
      try {
        const parsed = JSON.parse(bodyRef.current || "{}");
        if (isFormSupported(obj.content_type, parsed)) setMode("form");
        else setMode("code");
      } catch {
        setMode("code");
      }
    }
    // Runs once when the object loads — later edits must not re-run this.
  }, [obj, isRawMode]);

  // Debounced JSON parse — see LARGE_BODY above. Skips text that has
  // already been parsed (load path, form-mode sync).
  React.useEffect(() => {
    // Inline `isLibrary` (the render-time const is declared after the
    // loading early-return, so it isn't initialized on the first render).
    const isLib = isRawMode
      ? (rawR2Key?.endsWith(".md") ?? false)
        || (rawR2Key?.endsWith(".html") ?? false)
        || (rawR2Key?.endsWith(".pdf") ?? false)
        || (rawR2Key?.endsWith(".epub") ?? false)
      : obj?.content_type === "library";
    if (isLib) return;
    if (parsedSourceRef.current === body) return; // already parsed this exact text
    if (parseTimerRef.current) {
      clearTimeout(parseTimerRef.current);
      parseTimerRef.current = null;
    }
    if (body.length <= LARGE_BODY) {
      computeParse(body);
      return;
    }
    setParseState((s) => ({ ...s, parsing: true }));
    parseTimerRef.current = setTimeout(() => {
      parseTimerRef.current = null;
      computeParse(bodyRef.current);
    }, 300);
    return () => {
      if (parseTimerRef.current) {
        clearTimeout(parseTimerRef.current);
        parseTimerRef.current = null;
      }
    };
  }, [body, isRawMode, rawR2Key, obj, computeParse]);

  function handleBodyChange(value: string) {
    if (!canEdit) return;
    bodyRef.current = value;
    setBody(value);
    editRevRef.current++;
    markDirty(true);
    if (validationErrors !== null) setValidationErrors(null);
    if (isRawMode) return; // no autosave in raw mode (would be confusing without explicit save)
    if (!settings.autoSaveDrafts) return;
    // Binary artifacts (EPUB/PDF data URIs) are multi-megabyte base64 — a
    // debounced autosave would re-POST the whole archive as JSON on every
    // edit tick. They persist on explicit Save only.
    if (value.startsWith("data:")) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => autoSave(), 2500);
  }

  async function autoSave() {
    if (!canEdit || !obj || !id) return;
    if (savingRef.current) return; // a manual save is in flight and writes the latest body
    if (!dirtyRef.current) return; // nothing unsaved — a manual save already persisted it
    // Binary artifacts persist metadata only, on explicit Save (or the
    // metadata-only autosave below) — a body POST here would push an empty
    // sentinel over the stored archive.
    if (binaryArtifact || bodyRef.current.startsWith("data:")) return;
    flushFormBody();
    const savedBody = bodyRef.current;
    const savedRev = editRevRef.current;
    try {
      const saved = await persistDraft(savedBody);
      if (!saved.ok) return; // conflict or error — stay silent; a manual save surfaces it
      await persistArticleMeta();
      setLastSavedAt(Date.now());
      // A newer edit may have landed while the request was in flight — only
      // clear the unsaved flag if the editor still shows what we persisted.
      if (bodyRef.current === savedBody && editRevRef.current === savedRev) markDirty(false);
    } catch {}
  }

  /** Metadata-only autosave for binary artifacts (tiny sidecar JSON — safe). */
  async function autoSaveMetadata() {
    if (!canEdit || !binaryArtifact) return;
    if (savingRef.current) return;
    if (!dirtyRef.current) return;
    const savedRev = editRevRef.current;
    try {
      await persistArticleMeta();
      setLastSavedAt(Date.now());
      if (editRevRef.current === savedRev) markDirty(false);
    } catch {}
  }
  // Client-side navigation never fires beforeunload, so a debounced autosave
  // still waiting when the editor unmounts is dropped with the component: the
  // last couple of seconds of typing disappear with no prompt. Flush it on
  // unmount instead. The ref is refreshed every render so the flush sees the
  // current `dirty` and the current save path, and autoSave is a no-op when
  // nothing is dirty or a manual save is already in flight.
  const flushOnUnmountRef = React.useRef<() => void>(() => {});
  flushOnUnmountRef.current = () => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    if (dirty) void autoSave();
  };
  React.useEffect(() => () => flushOnUnmountRef.current(), []);

  /**
   * Persist the sidecar metadata alongside the body. Raw mode writes the
   * `.meta.json` next to the article file; managed mode writes the draft
   * asset and mirrors it next to the published copy when one exists.
   * Best-effort — a metadata write failure must not fail the body save.
   */
  async function persistArticleMeta(required = false): Promise<void> {
    const meta = articleMetaRef.current;
    if (meta === null) return;
    const json = JSON.stringify(meta);
    try {
      if (isRawMode && rawR2Key) {
        await adminApi.uploadFile(sidecarKeyForR2Key(rawR2Key), json);
        clearSidecarCache();
      } else if (id) {
        await adminApi.uploadAsset(id, "assets/meta.json", json, "application/json");
        const pub = obj?.published_r2_key;
        if (pub) {
          await adminApi.uploadFile(sidecarKeyForR2Key(pub), json);
          clearSidecarCache();
        }
      }
    } catch (error) {
      if (required) throw error;
    }
  }

  async function saveDraft() {
    if (!canEdit || savingRef.current || mutatingRef.current) return;
    haptic("light");
    if (debounceRef.current) { clearTimeout(debounceRef.current); debounceRef.current = null; }
    // Binary artifacts persist the sidecar only — there is no body in editor
    // state, and POSTing the empty sentinel would wipe the stored archive.
    if (binaryArtifact) {
      setSaving(true);
      try {
        await persistArticleMeta(true);
        markDirty(false);
        setLastSavedAt(Date.now());
        toast({ title: t("admin.content.saved") });
      } catch (err) {              toast({ title: t("admin.toast.saveFailed"), description: errText(err), variant: "destructive" });
      } finally {
        setSaving(false);
      }
      return;
    }
    setSaving(true);
    savingRef.current = true;
    flushFormBody();
    warnIntraPackDuplicates();
    const latest = bodyRef.current;
    const savedRev = editRevRef.current;
    try {
      if (isRawMode && rawR2Key) {
        // Save raw R2 key directly. The upload-file endpoint accepts a text
        // body or a data URI for binary assets — text is the common case.
        await adminApi.uploadFile(rawR2Key, latest);
        await persistArticleMeta();
      } else if (id) {
        const saved = await persistDraft(latest);
        if (!saved.ok) {
          if (saved.conflict) {
            // Someone (another tab, admin, or agent) saved a newer draft
            // after this editor loaded. Keep the user's edits (dirty stays
            // set) and make them reload instead of overwriting it.
            haptic("error");
            toast({ title: t("admin.content.saveConflict"), description: errText(saved.error), variant: "destructive" });
            return;
          }
          throw saved.error;
        }
        await persistArticleMeta();
      } else {
        throw new Error("Nothing to save");
      }
      if (editRevRef.current === savedRev) markDirty(false);
      setLastSavedAt(Date.now());
      toast({ title: t("admin.content.saved") });
    } catch (err) {          toast({ title: t("admin.toast.saveFailed"), description: errText(err), variant: "destructive" });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  // ── Ctrl/Cmd+S (registry action admin.save) ──
  // NOTE: no `body` dep — the handler saves via refs (saveDraft reads
  // bodyRef), so re-registering the window listener on every keystroke was
  // pure churn.
  const shortcutBindings = useShortcutBindings();
  const saveStateRef = React.useRef({ saving, canEdit });
  saveStateRef.current = { saving, canEdit };
  const saveDraftRef = React.useRef(saveDraft);
  saveDraftRef.current = saveDraft;
  React.useEffect(() => {
    function handler(e: KeyboardEvent) {
      if (matchSingleChordBinding(e, shortcutBindings, "admin") !== "admin.save") return;
      e.preventDefault();
      const s = saveStateRef.current;
      if (!s.saving && s.canEdit) void saveDraftRef.current();
    }
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [isRawMode, rawR2Key, id, shortcutBindings]);

  /** Best-effort manifest rebuild for the category a published key belongs
   *  to — keeps student-facing manifests in sync after editor-side deletes
   *  and publishes. */
  /** Rebuild a category's manifest; resolves false when the rebuild failed. */
  const autoRebuildForCategory = React.useCallback(async (categoryOrKey: string): Promise<boolean> => {
    // Only a publish, unpublish, or delete-of-published can change what
    // students are served, and all three are isAdmin in the Worker. A
    // content_admin's draft saves touch only their own R2 slot, so there is
    // nothing to regenerate -- asking anyway just earned a swallowed 403 on
    // every debounced save.
    if (!capabilities.manageUsers || !categoryOrKey) return true;
    const clean = categoryOrKey
      .replace(/^content-files\//, "")
      .replace(/^content-staging\//, "")
      .replace(/^content\//, "")
      .replace(/^\/+/, "");
    const cat = clean.split("/")[0];
    if (!(cat && ["library", "pdf", "qbank", "flashcard", "osce", "videos"].includes(cat))) return true;
    try {
      await adminApi.regenerateManifest(cat);
      clearContentCache();
      invalidateContentVersion();
      return true;
    } catch (err) {
      // Students keep being served the old manifest, so the caller decides how
      // to say it: after a delete that means the deleted item is still live for
      // students, which a console line never told the admin.
      console.warn("manifest regen failed:", cat, err);
      return false;
    }
  }, [capabilities.manageUsers]);

  // ── Unsaved-changes guard ──
  React.useEffect(() => {
    function beforeUnload(e: BeforeUnloadEvent) {
      if (!dirty) return;
      e.preventDefault();
      e.returnValue = "";
    }
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [dirty]);

  async function promoteToManaged() {
    if (!rawR2Key || !canEdit) return;
    setAdopting(true);
    try {
      const res = await adminApi.adoptR2Key(rawR2Key);
      toast({
        title: res.alreadyExisted
          ? t("admin.toast.adoptAlreadyManaged")
          : t("admin.toast.adopted", { id: res.id.slice(0, 8) }),
      });
      // Route to the managed editor. `adopt` reads the last-saved body from
      // R2, so push any unsaved edits into the (new or existing) managed
      // draft — otherwise they'd be lost on re-adopt of an already-managed
      // file, or stale after a fresh adopt. Binary artifacts hold no body in
      // editor state, so there is nothing to push (and the empty sentinel
      // must never be written over the stored archive).
      flushFormBody();
      if (dirty && !binaryArtifact) {
        // Push the unsaved edits into the managed draft before routing to it.
        // Routing anyway on a failed save dropped them silently behind an
        // "adopted" toast, so a refusal keeps the editor open with the text
        // still in the form and says what happened.
        const pushed = await adminApi.saveDraft(res.id, bodyRef.current).then(() => true).catch(() => false);
        if (!pushed) {
          haptic("error");
          toast({ title: t("admin.toast.adoptEditsLost"), variant: "destructive" });
          return;
        }
      }
      router.replace(`/admin/content?id=${encodeURIComponent(res.id)}`);
    } catch (err: any) {
      toast({ title: t("admin.toast.adoptFailed", { error: String(err?.message ?? err) }), variant: "destructive" });
    } finally {
      setAdopting(false);
    }
  }

  async function submit() {
    if (!id || !canEdit || mutatingRef.current) return;
    mutatingRef.current = true;
    haptic("light");
    const savedRev = editRevRef.current;
    try {
      flushFormBody();
      // Binary artifacts hold no body — persist the sidecar only.
      if (binaryArtifact) await persistArticleMeta();
      else {
        const saved = await persistDraft(bodyRef.current);
        if (!saved.ok && saved.conflict) {
          // The pre-submit save lost a race — submitting the older stored
          // draft now would silently drop the user's latest edits.
          haptic("error");
          toast({
            title: t("admin.content.saveConflict"),
            description: errText(saved.error),
            variant: "destructive",
            action: <Button variant="outline" size="sm" onClick={() => setLoadNonce((n) => n + 1)}>{t("admin.content.reloadDraft")}</Button>,
          });
          return;
        }
        await persistArticleMeta();
      }
      const res = await adminApi.submitForReview(id);
      if (res.updatedAt !== undefined) draftTokenRef.current = res.updatedAt;
      setObj((o) => (o ? { ...o, status: res.status as any } : o));
      if (editRevRef.current === savedRev) markDirty(false);
      setLastSavedAt(Date.now());
      toast({ title: t("admin.content.submitted") });
    } catch (err) {
      toast({ title: t("admin.toast.submitFailed"), description: errText(err), variant: "destructive" });
    } finally {
      mutatingRef.current = false;
    }
  }

  /** Close the report loop: resolve the ticket and tell the reporter the fix
   *  is live. Best-effort — a ticket sync failure must not undo a publish. */
  async function resolveLinkedReport(silent: boolean) {
    if (!returnTicketId || !resolveReport) return;
    try {
      const thread = await adminApi.getTicketThread(returnTicketId);
      const ticket = thread.tickets.find((row) => row.id === returnTicketId) ?? thread.tickets[0];
      if (!ticket || ticket.status === "resolved") return;
      await adminApi.updateTicket(ticket.id, {
        status: "resolved",
        reply: t(silent ? "admin.content.reportFixedReplySilent" : "admin.content.reportFixedReply"),
        expectedVersion: ticket.version ?? 1,
      });
      haptic("success");
      toast({ title: t("admin.content.reportResolved") });
    } catch (err) {
      toast({ title: t("admin.content.reportResolveFailed"), description: errText(err), variant: "destructive" });
    }
  }

  async function doPublish(targetPath?: string, force = false, silent = false): Promise<boolean> {
    if (!id || !canEdit || mutatingRef.current) return false;
    mutatingRef.current = true;
    haptic("light");
    const savedRev = editRevRef.current;
    try {
      flushFormBody();
      warnIntraPackDuplicates();
      // Binary artifacts hold no body — persist the sidecar only, then publish
      // the stored draft as-is.
      if (binaryArtifact) await persistArticleMeta();
      else {
        const saved = await persistDraft(bodyRef.current);
        if (!saved.ok && saved.conflict) {
          // Same race as submit: publishing the older stored draft now would
          // silently drop the user's latest edits.
          haptic("error");
          toast({
            title: t("admin.content.saveConflict"),
            description: errText(saved.error),
            variant: "destructive",
            action: <Button variant="outline" size="sm" onClick={() => setLoadNonce((n) => n + 1)}>{t("admin.content.reloadDraft")}</Button>,
          });
          return false;
        }
        await persistArticleMeta();
      }
      const res = await adminApi.publishDirect(id, { ...(targetPath ? { targetPath } : {}), ...(force ? { force: true } : {}), ...(silent ? { silent: true } : {}) });
      if (res.updatedAt !== undefined) draftTokenRef.current = res.updatedAt;
      // Mirror the sidecar next to the freshly published article so the
      // student app merges it over frontmatter without a republish.
      const pubKey = obj?.published_r2_key ?? null;
      let sidecarFailed = false;
      if (pubKey && articleMetaRef.current !== null && obj?.content_type === "library" && artifactContentType === "md") {
        // The article details ride in a sidecar beside the published file. A
        // refusal here leaves the student copy on the previous details, so the
        // success toast says so instead of reporting a clean publish.
        sidecarFailed = await adminApi.uploadFile(sidecarKeyForR2Key(pubKey), JSON.stringify(articleMetaRef.current))
          .then(() => false)
          .catch(() => true);
        clearSidecarCache();
      }
      setObj((o) => (o ? { ...o, status: res.status as any } : o));
      if (editRevRef.current === savedRev) markDirty(false);
      setLastSavedAt(Date.now());
      toast({
        title: t("admin.content.published"),
        description: sidecarFailed
          ? t("admin.content.publishedSidecarFailed")
          : res.hybridKeys.length
            ? t("admin.content.syncedToStudent", { count: res.hybridKeys.length })
            : undefined,
        variant: sidecarFailed ? "destructive" : undefined,
      });
      void resolveLinkedReport(silent);
      return true;
    } catch (err) {
      const msg = errText(err);
      if (!force && msg.includes(LIVE_DIVERGED_MARKER)) {
        // The live student file changed since the last publish — publishing
        // blind would delete that change, so ask instead of toasting.
        setDiverged({ detail: msg, targetPath });
        return false;
      }
      toast({ title: t("admin.toast.publishFailed"), description: msg, variant: "destructive" });
      return false;
    } finally {
      mutatingRef.current = false;
    }
  }

  async function handleDivergedUseLive() {
    if (!id || divergedBusy) return;
    setDivergedBusy("live");
    try {
      await adminApi.syncFromLive(id);
      haptic("success");
      setDiverged(null);
      // The editor buffer still holds the overwritten draft — reload from the
      // freshly synced draft so the next save starts from what students see.
      markDirty(false);
      setLoadNonce((n) => n + 1);
      toast({ title: t("admin.toast.liveLoaded") });
    } catch (err) {
      haptic("error");
      toast({ title: t("admin.toast.syncFailed", { error: errText(err) }), variant: "destructive" });
    } finally {
      setDivergedBusy(null);
    }
  }

  async function handleDivergedForce() {
    if (divergedBusy) return;
    const targetPath = diverged?.targetPath;
    setDivergedBusy("force");
    try {
      if (await doPublish(targetPath, true, publishSilent)) setDiverged(null);
    } finally {
      setDivergedBusy(null);
    }
  }

  /** Persist a replacement archive straight to storage (never editor state). */
  async function replaceArtifact(file: File) {
    const kind = binaryArtifact;
    if (!kind || !canEdit || replacing) return;
    haptic("light");
    if (file.size > ARTIFACT_REPLACE_MAX_BYTES) {
      haptic("error");
      toast({
        title: t("admin.content.editor.artifactTooLarge", { size: formatBytes(ARTIFACT_REPLACE_MAX_BYTES) }),
        variant: "destructive",
      });
      return;
    }
    setReplacing(true);
    try {
      // Single ArrayBuffer read + chunked base64 — the btoa-spread form
      // throws a RangeError past ~100k arguments on real-world books.
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const valid = kind === "pdf" ? hasPdfMagic(bytes) : hasZipMagic(bytes);
      if (!valid) throw new Error("bad-magic");
      const dataUri = arrayBufferToDataUri(buf, kind === "pdf" ? PDF_MIME : EPUB_MIME);
      if (isRawMode && rawR2Key) {
        await adminApi.uploadFile(rawR2Key, dataUri);
      } else if (id) {
        const saved = await persistDraft(dataUri);
        if (!saved.ok) {
          if (saved.conflict) {
            haptic("error");
            toast({ title: t("admin.content.saveConflict"), description: errText(saved.error), variant: "destructive" });
            return;
          }
          throw saved.error;
        }
      } else {
        throw new Error("Nothing to save");
      }
      // Refresh the reader from the same bytes — no second read, no state.
      if (kind === "epub") {
        adoptPreviewBlob(new Blob([buf], { type: EPUB_MIME }));
      } else {
        setPreviewSize(file.size);
      }
      markDirty(false);
      haptic("success");
      toast({ title: t("admin.content.editor.artifactLoaded", { name: file.name }) });
    } catch (err) {
      // A failed save is not a bad file — say what actually went wrong.
      haptic("error");
      toast({ title: t("admin.content.editor.artifactInvalid", { kind: kind.toUpperCase() }), description: errText(err), variant: "destructive" });
    } finally {
      setReplacing(false);
    }
  }

  async function runValidation() {
    if (!obj && !isRawMode) return;
    flushFormBody();
    setValidating(true);
    setShowValidation(true);
    try {
      // Binary artifacts hold no validatable body — only the sidecar is
      // editable, and it needs no schema check. Report valid locally.
      if (binaryArtifact || bodyRef.current.startsWith("data:")) {
        setValidationErrors([]);
        toast({ title: t("admin.content.valid") });
        return;
      }
      let res: { errors: string[] };
      if (isRawMode) {
        // No content_object — use the standalone validator. Infer
        // contentType from the raw key shape. Always validate the latest
        // body from the ref, never the (possibly debounced) state.
        const ct = inferContentTypeFromR2Key(rawR2Key ?? "", bodyRef.current);
        if (!ct) {
          // Library articles can't be validated standalone.
          res = { errors: [] };
        } else {
          res = await adminApi.validateStandalone(ct, bodyRef.current);
        }
      } else if (id) {
        res = await adminApi.validateContent(id, bodyRef.current);
      } else {
        res = { errors: [] };
      }
      setValidationErrors(res.errors);
      if (res.errors.length === 0) toast({ title: t("admin.content.valid") });
      else toast({ title: t("admin.content.validationIssues", { n: String(res.errors.length) }), variant: "destructive" });
    } catch (err) {          toast({ title: t("admin.toast.saveFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setValidating(false);
    }
  }

  async function deleteContent() {
    // One delete per click: the second request would 404 and report a failure
    // over a delete that already worked.
    if (!id || !canEdit || deleting) return;
    haptic("warning");
    setDeleting(true);
    try {
      // Snapshot the hybrid key before deletion so we can rebuild that
      // category's manifest after the object (and its student-facing copy)
      // is gone.
      const pubKey = obj?.published_r2_key ?? null;
      await adminApi.deleteContent(id);
      // A published item leaves a manifest behind; if that rebuild fails the
      // item is gone here and still served to students, so say it instead of
      // leaving a console line and a clean exit.
      const rebuilt = pubKey ? await autoRebuildForCategory(pubKey) : true;
      if (!rebuilt) {
        haptic("error");
        toast({ title: t("admin.content.deleteManifestFailed"), variant: "destructive" });
      }
      goBackToStudio();
    } catch (err) {
      toast({ title: t("admin.toast.deleteFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setDeleting(false);
    }
  }

  if (loading) return <LoadingState label={t("common.loading")} />;
  if (!isRawMode && !obj) {
    return (
      <div className="osler-page">
        <div className="osler-page__inner--wide">
          <LoadFailedState
            onRetry={() => {
              setLoadError(null);
              setLoadNonce((n) => n + 1);
            }}
            backHref="/admin/content"
            detail={loadError}
          />
        </div>
      </div>
    );
  }

  const isPending = !isRawMode && obj?.status === "pending";
  // The Worker rejects a submit on a published object ("unpublish to draft
  // first"), so the button must not be offered at all rather than failing
  // on click.
  const isPublished = !isRawMode && obj?.status === "published";
  const isReadOnly = isPending || !canEdit;
  const isLibrary = isRawMode
    ? (rawR2Key?.endsWith(".md") ?? false)
      || (rawR2Key?.endsWith(".html") ?? false)
      || (rawR2Key?.endsWith(".pdf") ?? false)
      || (rawR2Key?.endsWith(".epub") ?? false)
    : obj?.content_type === "library";

  // Parsed JSON comes from the debounced parse effect — never a synchronous
  // JSON.parse in the render body (that re-parsed the full document on every
  // keystroke and unrelated re-render).
  const parsed = parseState.parsed;
  const parseError = parseState.error;

  function handleFormChange(next: any) {
    if (isReadOnly) return;
    // Binary artifacts emit sidecar-only updates ({ body: "", meta }) — the
    // body sentinel must never reach handleBodyChange, or Save would push it
    // over the stored archive.
    if (binaryArtifact) {
      if (typeof next === "object" && next !== null && "meta" in next) setArticleMeta(next.meta ?? null);
      editRevRef.current++;
      markDirty(true);
      if (validationErrors !== null) setValidationErrors(null);
      if (settings.autoSaveDrafts) {
        if (debounceRef.current) clearTimeout(debounceRef.current);
        debounceRef.current = setTimeout(() => void autoSaveMetadata(), 2500);
      }
      return;
    }
    if (isLibrary) {
      // next can be a string (legacy) or { body, contentType, meta? } —
      // `meta` carries the sidecar metadata for markdown articles.
      const nextBody = typeof next === "string" ? next : (next?.body ?? "");
      // Route through handleBodyChange so dirty state, autosave, and the
      // unsaved-changes guard all fire for library edits too (raw mode's
      // Save button depends on `dirty` being set).
      handleBodyChange(nextBody);
      // Binary artifact updates (PDF/EPUB uploads, type switches) carry no
      // `meta` key — only touch the sidecar when the editor sent one, or a
      // just-applied OPF metadata draft would be wiped before Save.
      if (typeof next === "object" && "meta" in next) setArticleMeta(next.meta ?? null);
      // Store contentType on the component for publish path logic
      if (typeof next === "object" && next?.contentType) {
        setArtifactContentType(next.contentType);
      } else {
        // Detect from body
        if (nextBody.startsWith("data:application/pdf;base64,")) setArtifactContentType("pdf");
        else if (nextBody.startsWith("data:application/epub")) setArtifactContentType("epub");
        else if (nextBody.startsWith("<") && !nextBody.startsWith("---")) setArtifactContentType("html");
        else setArtifactContentType("md");
      }
    } else {
      // Form mode: the parsed document is the source of truth. It updates
      // synchronously so the controlled inputs stay live, while the
      // serialized body follows on a short debounce — serializing a 400KB
      // document on every keystroke is what freezes typing on big packs.
      parsedRef.current = next;
      setParseState({ parsed: next, error: null, parsing: false });
      editRevRef.current++;
      markDirty(true);
      if (validationErrors !== null) setValidationErrors(null);
      if (settings.autoSaveDrafts) {
        if (debounceRef.current) clearTimeout(debounceRef.current);
        debounceRef.current = setTimeout(() => autoSave(), 2500);
      }
      if ((bodyRef.current?.length ?? 0) <= LARGE_BODY) {
        syncBodyFromParsed();
      } else if (!formSyncTimerRef.current) {
        formSyncTimerRef.current = setTimeout(() => {
          formSyncTimerRef.current = null;
          syncBodyFromParsed();
        }, 400);
      }
    }
  }

  // Compute a suggested target path for publishing (used as the default in
  // the publish dialog). Prefers the object's existing student-facing
  // location (published_r2_key) so re-publishing keeps the file in its
  // original folder; falls back to a title-slug path for never-published
  // drafts. Library articles use the selected artifact extension.
  const suggestedPath = (() => {
    if (isRawMode) return rawR2Key?.replace(/^content-files\//, "") ?? "";
    if (!obj) return "";
    // Strip the leading category — the worker re-prepends it from
    // content_type. Keeps "qbank/cardiology/questions.json" as
    // "cardiology/questions.json".
    const fromPublished = (obj.published_r2_key ?? "").replace(/^content-files\//, "").split("/").slice(1).join("/");
    if (fromPublished) return fromPublished;
    // Category-relative slugs — hybridPublish() already prepends the
    // category folder from content_type.
    const slug = (obj.title ?? obj.id).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    switch (obj.content_type) {
      case "library": {
        const ext = artifactContentType === "pdf" ? ".pdf" : artifactContentType === "epub" ? ".epub" : artifactContentType === "html" ? ".html" : ".md";
        return `${slug}${ext}`;
      }
      case "flashcard": return `${slug}/cards.json`;
      case "osce": return `${slug}/stations.json`;
      case "video": return `${slug}/videos.json`;
      case "bank": return `${slug}/passages.json`;
      case "written": return `${slug}/prompts.json`;
      case "quiz":
      default: return `${slug}/questions.json`;
    }
  })();

  // Preview assets resolve against a PACK FOLDER, not a data-file path, and
  // contentFileUrl() re-adds the category — so the path here is category-relative.
  const previewPackPath = (() => {
    if (isRawMode && rawR2Key) {
      const rel = rawR2Key.replace(/^content-files\//, "").replace(/\/[^/]+\.(json|md|html|pdf|epub)$/i, "");
      return rel.split("/").slice(1).join("/");
    }
    const raw = (obj?.target_path || suggestedPath || "").replace(/\/+$/, "");
    return raw.replace(/\/[^/]+\.(json|md|html|pdf|epub)$/i, "");
  })();

  // Toolbar overflow — Save (+ Delete) stay visible on phones; everything
  // else collapses into the More menu below `sm`. Computed once so the
  // desktop row and the mobile menu cannot disagree about what's offered.
  const showValidate = !binaryArtifact;
  const showDupes = mode === "form" && isMcqPack && canEdit && !binaryArtifact;
  // The student preview reads the CURRENT editor body, so unsaved edits are
  // visible exactly as they will render — including in raw (unmanaged) mode.
  const showPreview = !binaryArtifact && !!body &&
    (draftType === "quiz" || draftType === "bank" || draftType === "written" || draftType === "mixed");
  // The per-question stats endpoint is admin-only on the worker (isAdmin),
  // so mirror that gate here instead of showing a button that always 403s.
  const showQStats = !isRawMode && mode === "form" && isMcqPack && !binaryArtifact && !!capabilities.viewStats;
  const showConvert = !isRawMode && !binaryArtifact && !!obj && convertOptionsFrom(obj.content_type as ContentType).length > 0;
  const showSubmit = !isRawMode && canEdit && !isPublished;
  const showPublish = !isRawMode && !!capabilities.publishDirect && canEdit;
  const showPromote = !!isRawMode && !!capabilities.manageContent && canEdit;
  const showDelete = !isRawMode && !!capabilities.manageUsers;
  const mobileMenuCount =
    (showValidate ? 1 : 0) +
    (showPreview ? 1 : 0) +
    (showQStats ? 1 : 0) +
    (!isRawMode && showDupes ? 1 : 0) +
    (showConvert ? 1 : 0) +
    (showSubmit ? 1 : 0) +
    (showPublish ? 1 : 0) +
    (showPromote ? 1 : 0) +
    (showDelete ? 1 : 0);

  // ── Back to the studio ─────────────────────────────────────────────
  // Returns to the folder the admin was in (persisted by the studio on every
  // navigation), so editing several files in one folder is back-and-forth
  // instead of drill-down each time. The key literal mirrors
  // STUDIO_LAST_FOLDER_KEY in content-studio.tsx — kept inline (not imported)
  // so the editor chunk never pulls in the whole studio.
  //
  // A ticket-originated jump (`?from=tickets&ticketId=`) returns to that
  // ticket's dialog instead — the tickets table deep-links `?ticket=<id>`
  // and re-opens the dialog even across filters/pages, so the admin fixes
  // the reported item and lands back on triage. This one function serves
  // the top-bar back button, the unsaved-changes discard action, and the
  // post-delete navigation.
  function goBackToStudio() {
    haptic("selection");
    if (returnTicketId) {
      router.push(`/admin/tickets?ticket=${encodeURIComponent(returnTicketId)}`);
      return;
    }
    try {
      const last = readLocal("osler-studio-last-folder") ?? "";
      if (/^(qbank|flashcard|osce|library|videos)(\/[^?]*)?$/.test(last)) {
        router.push(`/admin/content?folder=${encodeURIComponent(last)}`);
        return;
      }
    } catch {}
    router.push("/admin/content");
  }

  return (
    <div ref={editorRootRef} className="relative flex h-full flex-col">
      {/* Inset is the shell header's job — a safe-pt here double-pads under
          the WCO env alias and crushes this fixed-height bar's content row. */}
      <div className="flex h-12 shrink-0 items-center gap-1.5 border-b border-border bg-card/60 px-3 sm:px-4 backdrop-blur-md">
        <Button variant="ghost" size="iconXs" aria-label={t("common.back")} title={t("common.back")} onClick={() => {
          if (dirty) {
            // Defer the navigation to the confirmation modal so the user
            // can still change their mind after seeing the prompt.
            setUnsavedBackOpen(true);
            return;
          }
          goBackToStudio();
        }}>
          <ArrowLeft className="size-3.5 rtl-flip-x" />
        </Button>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="min-w-0 flex-1 truncate font-semibold text-sm">
            {isRawMode ? (rawR2Key ?? "").replace(/^content-files\//, "") : (obj?.title ?? t("admin.content.untitled"))}
          </span>
          {isRawMode ? (
            <span className="hidden shrink-0 items-center gap-1 text-xs text-warning sm:inline-flex">
              <AlertTriangle className="size-3" />
              {t("admin.content.editor.rawBadge")}
            </span>
          ) : (
            <span className={cn("shrink-0 text-xs font-medium", STATUS_COLOR[obj?.status ?? "draft"])}>
              {t(`admin.content.status.${obj?.status ?? "draft"}` as any)}
            </span>
          )}
          {dirty && (
            <span
              className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
              title={t("admin.content.editor.dirty")}
            >
              <span className="size-1.5 rounded-full bg-warning" />
              <span className="hidden sm:inline">{t("admin.content.editor.dirty")}</span>
            </span>
          )}
          {!dirty && lastSavedAt && (
            <span className="hidden shrink-0 items-center gap-1 text-xs text-muted-foreground/70 sm:inline-flex">
              <CheckCircle2 className="size-3" />
              {t("admin.content.editor.lastSaved", { time: new Date(lastSavedAt).toLocaleTimeString(dateLocale(lang)) })}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          {/* Pin this pack to the studio rail shortcuts (desktop; phones use More) */}
          {recentKey && (
            <Button
              variant="ghost"
              size="iconXs"
              aria-label={t(isPinned ? "admin.studio.unpinItem" : "admin.studio.pinItem")}
              title={t(isPinned ? "admin.studio.unpinItem" : "admin.studio.pinItem")}
              aria-pressed={isPinned}
              onClick={togglePin}
              className={cn("hidden sm:inline-flex", isPinned && "text-primary")}
            >
              {isPinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
            </Button>
          )}
          {/* Metadata — the old persistent sidebar, collapsed to an info button (desktop; phones use More) */}
          <Button
            variant="ghost"
            size="iconXs"
            aria-label={t("admin.content.editor.metadata")}
            title={t("admin.content.editor.metadata")}
            aria-pressed={metaOpen}
            onClick={() => { haptic("selection"); setMetaOpen(true); }}
            className="hidden sm:inline-flex"
          >
            <Info className="size-3.5" />
          </Button>
          {/* Raw mode: Save stays visible; Validate + Promote join the
              mobile More menu on phones. No submit/publish/delete (those
              require a backing content_object). */}
          {isRawMode && (
            <>
              {/* No body to validate in artifact mode — only the sidecar. */}
              {showValidate && (
              <Button variant="outline" size="xs" onClick={runValidation} disabled={validating} title={t("admin.content.editor.validate")} aria-label={t("admin.content.editor.validate")} className="hidden sm:inline-flex">
                {validating ? <Loader2 className="size-3 animate-spin" /> : <ShieldCheck className="size-3" />}
              </Button>
              )}
              {canEdit && <Button variant="outline" size="xs" onClick={saveDraft} disabled={saving || !dirty}>
                {saving ? <Loader2 className="size-3 sm:me-1 animate-spin" /> : <Save className="size-3 sm:me-1" />}
                <span className="hidden sm:inline">{t("admin.content.saveDraft")}</span>
              </Button>}
              {showPromote && (
                <Button size="xs" onClick={promoteToManaged} disabled={adopting} title={t("admin.content.editor.promote")} aria-label={t("admin.content.editor.promote")} className="hidden sm:inline-flex">
                  {adopting ? <Loader2 className="size-3 animate-spin" /> : <PackagePlus className="size-3" />}
                </Button>
              )}
            </>
          )}
          {/* Managed mode: Save stays visible; the workflow buttons render
              inline on desktop and collapse into More on phones. */}
          {!isRawMode && !isPending && (
            <>
              {/* No body to validate in artifact mode — only the sidecar. */}
              {showValidate && (
              <Button variant="outline" size="xs" onClick={runValidation} disabled={validating} title={t("admin.content.editor.validate")} aria-label={t("admin.content.editor.validate")} className="hidden sm:inline-flex">
                {validating ? <Loader2 className="size-3 animate-spin" /> : <ShieldCheck className="size-3" />}
              </Button>
              )}
              {/* Student preview — renders the CURRENT (unsaved) body in QuizView */}
              {showPreview && (
              <Button variant="outline" size="xs" onClick={() => { haptic("selection"); setPreviewOpen(true); }} title={t("admin.preview.button")} aria-label={t("admin.preview.button")} className="hidden sm:inline-flex">
                <Eye className="size-3" />
              </Button>
              )}
              {/* Question analytics — answer distribution vs the answer key */}
              {showQStats && (
              <Button variant="outline" size="xs" onClick={() => { haptic("selection"); setQstatsOpen(true); }} title={t("admin.content.qstats.title")} aria-label={t("admin.content.qstats.title")} className="hidden sm:inline-flex">
                <BarChart3 className="size-3" />
              </Button>
              )}
              {/* Duplicate review — intra-pack merge + library scan */}
              {showDupes && (
              <Button variant="outline" size="xs" onClick={openDupeDialog} title={t("admin.content.editor.duplicates")} aria-label={t("admin.content.editor.duplicates")} className="hidden sm:inline-flex">
                <ScanSearch className="size-3" />
              </Button>
              )}
              {/* Convert quiz/bank/written in place — same dialog as the
                  studio list, fed with the live editor body. */}
              {showConvert && (
              <Button variant="outline" size="xs" onClick={() => { haptic("selection"); setConvertOpen(true); }} title={t("admin.content.editor.convert")} aria-label={t("admin.content.editor.convert")} className="hidden sm:inline-flex">
                <Repeat2 className="size-3" />
              </Button>
              )}
              {canEdit && <Button variant="outline" size="xs" onClick={saveDraft} disabled={saving} title={t("admin.content.saveDraft")}>
                {saving ? <Loader2 className="size-3 sm:me-1 animate-spin" /> : <Save className="size-3 sm:me-1" />}
                <span className="hidden sm:inline">{t("admin.content.saveDraft")}</span>
              </Button>}
              {showSubmit && <Button variant="outline" size="xs" onClick={submit} title={t("admin.content.submit")} className="hidden sm:inline-flex">
                <Send className="size-3 me-1" />
                {t("admin.content.submit")}
              </Button>}
              {showPublish && (
                <Button size="xs" onClick={() => { setPublishTargetPath(suggestedPath); setPublishSilent(false); setPublishOpen(true); }} title={t("admin.content.publishDirect")} className="hidden sm:inline-flex">
                  <Upload className="size-3 me-1" />
                  {t("admin.content.publishDirect")}
                </Button>
              )}
            </>
          )}
          {/* Mobile More menu — the phone top bar keeps Back + title + Save
              only. Everything else (the desktop row's workflow actions plus
              the pin/metadata/focus shortcuts) lives here, so behavior
              cannot drift between the two surfaces. */}
          <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="iconXs"
                  className="sm:hidden"
                  aria-label={t("admin.studio.moreActions")}
                  title={t("admin.studio.moreActions")}
                >
                  <MoreHorizontal className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                {showValidate && (
                  <DropdownMenuItem onSelect={() => void runValidation()} disabled={validating}>
                    <ShieldCheck className="size-3.5" />
                    {t("admin.content.editor.validate")}
                  </DropdownMenuItem>
                )}
                {showPreview && (
                  <DropdownMenuItem onSelect={() => { haptic("selection"); setPreviewOpen(true); }}>
                    <Eye className="size-3.5" />
                    {t("admin.preview.button")}
                  </DropdownMenuItem>
                )}
                {showQStats && (
                  <DropdownMenuItem onSelect={() => { haptic("selection"); setQstatsOpen(true); }}>
                    <BarChart3 className="size-3.5" />
                    {t("admin.content.qstats.title")}
                  </DropdownMenuItem>
                )}
                {!isRawMode && showDupes && (
                  <DropdownMenuItem onSelect={() => void openDupeDialog()}>
                    <ScanSearch className="size-3.5" />
                    {t("admin.content.editor.duplicates")}
                  </DropdownMenuItem>
                )}
                {showConvert && (
                  <DropdownMenuItem onSelect={() => { haptic("selection"); setConvertOpen(true); }}>
                    <Repeat2 className="size-3.5" />
                    {t("admin.content.editor.convert")}
                  </DropdownMenuItem>
                )}
                {showSubmit && (
                  <DropdownMenuItem onSelect={() => void submit()}>
                    <Send className="size-3.5" />
                    {t("admin.content.submit")}
                  </DropdownMenuItem>
                )}
                {showPublish && (
                  <DropdownMenuItem onSelect={() => { setPublishTargetPath(suggestedPath); setPublishSilent(false); setPublishOpen(true); }}>
                    <Upload className="size-3.5" />
                    {t("admin.content.publishDirect")}
                  </DropdownMenuItem>
                )}
                {showPromote && (
                  <DropdownMenuItem onSelect={() => void promoteToManaged()} disabled={adopting}>
                    <PackagePlus className="size-3.5" />
                    {t("admin.content.editor.promote")}
                  </DropdownMenuItem>
                )}
                {/* View shortcuts — the desktop pin/metadata icons,
                    one level deeper on phones (common path first). */}
                {mobileMenuCount > 0 && <DropdownMenuSeparator />}
                {recentKey && (
                  <DropdownMenuItem onSelect={() => togglePin()}>
                    {isPinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                    {t(isPinned ? "admin.studio.unpinItem" : "admin.studio.pinItem")}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onSelect={() => { haptic("selection"); setMetaOpen(true); }}>
                  <Info className="size-3.5" />
                  {t("admin.content.editor.metadata")}
                </DropdownMenuItem>
                {showDelete && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={() => setDeleteOpen(true)}>
                      <Trash2 className="size-3.5 text-destructive" />
                      {t("admin.content.delete")}
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          {!isRawMode && isPending && (
            <span className="text-xs text-muted-foreground px-2">{t("admin.content.pendingNotice")}</span>
          )}
          {showDelete && (
            <Button
              variant="ghost"
              size="iconXs"
              className="hidden sm:inline-flex text-destructive hover:text-destructive hover:bg-destructive/10 active:bg-destructive/20"
              onClick={() => setDeleteOpen(true)}
              aria-label={t("admin.content.delete")}
              title={t("admin.content.delete")}
            >
              <Trash2 className="size-3.5" />
            </Button>
          )}
        </div>
      </div>

      {!!returnTicketId && (
        <div className="flex shrink-0 items-center gap-2.5 border-b border-info/20 bg-info-soft px-4 py-2 sm:px-5">
          <MessageSquareWarning className="size-4 shrink-0 text-info" />
          <div className="min-w-0 flex-1">
            <div className="text-xs font-semibold text-foreground">{t("admin.content.reportBannerTitle")}</div>
            <div className="truncate text-xs text-muted-foreground">
              {linkedTicket
                ? `${linkedTicket.subject}${focusId ? ` · ${focusId}` : ""}`
                : t("admin.content.reportBannerLoading")}
            </div>
          </div>
          <Button variant="ghost" size="xs" onClick={goBackToStudio} className="shrink-0">
            {t("admin.content.backToReport")}
          </Button>
        </div>
      )}

      {/* Breadcrumb: Studio › path › title › focused question. Only the
          Studio root (back to the hub) and the focused question (scrolls
          to its row) are clickable; the path is location context. The row
          is scroll-away chrome (same shared controller as the mobile
          topbar): it hides on scroll-down and returns on scroll-up, so
          reading room is reclaimed by scrolling, not by a mode switch. */}
      <Motion.div
        // Remount per file so the bar is always freshly expanded on arrival
        // (same reason as the mobile topbar's per-view key).
        key={isRawMode ? (rawR2Key ?? "raw") : (id ?? "editor")}
        initial={false}
        animate={{
          height: chromeHidden ? 0 : "auto",
          opacity: chromeHidden ? 0 : 1,
        }}
        transition={MOTION_TRANSITION.collapseBar}
        className={cn(
          "shrink-0 overflow-hidden border-b border-border bg-muted/20",
          // In-flow sibling above the scroller — nothing renders behind it,
          // so a backdrop blur would cost GPU time for no visual effect.
          // contain scopes the per-frame layout invalidation of the height
          // tween to this subtree; pointer-events-none keeps the collapsed
          // (invisible) content out of hit-testing.
          "[contain:layout_paint]",
          chromeHidden && "pointer-events-none",
        )}
      >
      <nav
        aria-label={t("admin.content.editor.breadcrumb")}
        className="flex items-center gap-1 overflow-x-auto whitespace-nowrap px-3 sm:px-4 py-1.5 text-xs text-muted-foreground"
      >
        <button
          type="button"
          onClick={() => goBackToStudio()}
          className="shrink-0 rounded px-1 py-0.5 font-medium hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          {t("admin.nav.content")}
        </button>
        {crumbs.map((seg) => (
          <React.Fragment key={seg}>
            <ChevronRight className="size-3 shrink-0 opacity-50 rtl-flip-x" />
            <span className="shrink-0 px-1 py-0.5">{seg}</span>
          </React.Fragment>
        ))}
        <ChevronRight className="size-3 shrink-0 opacity-50 rtl-flip-x" />
        <span aria-current="page" className="truncate px-1 py-0.5 font-medium text-foreground">
          {isRawMode
            ? ((rawR2Key ?? "").split("/").pop() ?? t("admin.content.untitled"))
            : (obj?.title ?? t("admin.content.untitled"))}
        </span>
        {activeFocusId && (
          <>
            <ChevronRight className="size-3 shrink-0 opacity-50 rtl-flip-x" />
            <button
              type="button"
              onClick={() => focusQuestion(activeFocusId)}
              className="shrink-0 rounded px-1 py-0.5 font-mono hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              {activeFocusId}
            </button>
          </>
        )}
        {/* Mode switcher + column toggle + validity — moved off their own strip into this row */}
        {!isLibrary && (
          <span className="ms-auto flex shrink-0 items-center gap-2 ps-2">
            {/* Review weight — one number for the whole file, next to the mode
                switch rather than inside an engine editor, because it belongs
                to the pack and every engine that can hold questions has it.
                Above 0 the file's questions enter the student Review tab,
                ordered by this number; 0 removes the field entirely so an
                unweighted file carries no trace of the feature. */}
            {!binaryArtifact && mode === "form" && (
              <label
                className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
                title={t("admin.content.editor.reviewWeightHint")}
              >
                {t("admin.content.editor.reviewWeight")}
                <Input
                  type="number"
                  min={0}
                  max={100}
                  step={1}
                  inputMode="numeric"
                  disabled={isReadOnly}
                  value={typeof parsed?.reviewWeight === "number" ? parsed.reviewWeight : 0}
                  onChange={(e) => {
                    const next = { ...(parsed ?? {}) };
                    const value = Math.round(Number(e.target.value));
                    if (Number.isFinite(value) && value > 0) next.reviewWeight = Math.min(100, value);
                    else delete next.reviewWeight;
                    handleFormChange(next);
                  }}
                  className="h-7 w-16 text-xs"
                  aria-label={t("admin.content.editor.reviewWeight")}
                />
              </label>
            )}
            <SegmentedControl
              value={mode}
              onChange={(v) => {
                if (v === "form") {
                  forceParseNow();
                  setMode("form");
                } else {
                  flushFormBody();
                  setMode("code");
                }
              }}
              label={t("admin.content.editor.mode")}
              options={[
                { value: "form", label: t("admin.content.editor.form"), icon: FormInput, disabled: !!parseError && !parseState.parsing },
                { value: "code", label: t("admin.content.editor.code"), icon: Code2 },
              ]}
            />
            {mode === "form" && (
              <Button
                variant="ghost"
                size="iconXs"
                aria-label={t(settings.twoColumnEditor ? "admin.content.editor.oneColumn" : "admin.content.editor.twoColumns")}
                title={t(settings.twoColumnEditor ? "admin.content.editor.oneColumn" : "admin.content.editor.twoColumns")}
                aria-pressed={settings.twoColumnEditor}
                onClick={() => {
                  haptic("selection");
                  updateSettings("twoColumnEditor", !settings.twoColumnEditor);
                }}
                className={settings.twoColumnEditor ? "text-primary" : undefined}
              >
                <Columns2 className="size-3.5" />
              </Button>
            )}
            {parseState.parsing ? (
              <span className="flex items-center gap-1">
                <Loader2 className="size-3.5 animate-spin" />
              </span>
            ) : parseError ? (
              <span className="flex items-center gap-1 text-destructive">
                <XCircle className="size-3.5" />
                <span className="max-w-[140px] truncate">{parseError}</span>
              </span>
            ) : (
              <span className="flex items-center gap-1 text-success">
                <CheckCircle2 className="size-3.5" />
                <span className="hidden sm:inline">{t("admin.content.editor.valid")}</span>
              </span>
            )}
          </span>
        )}
      </nav>
      </Motion.div>

      {/* Raw-mode banner */}
      {isRawMode && (
        <div className="border-b border-warning/30 bg-warning/10 px-4 py-2 text-xs text-warning flex items-start gap-2">
          <AlertTriangle className="size-4 shrink-0 mt-0.5" />
          <div className="flex-1">
            <p className="font-medium">{t("admin.content.editor.rawBannerTitle")}</p>
            <p className="text-warning/80 mt-0.5">{t("admin.content.editor.rawBannerDesc")}</p>
          </div>
        </div>
      )}

      {/* Pending notice — object is read-only while awaiting review */}
      {isPending && (
        <div className="border-b border-warning/30 bg-warning-soft px-4 py-2 text-xs text-warning flex items-center gap-2">
          <AlertTriangle className="size-4 shrink-0" />
          <p className="flex-1">{t("admin.content.pendingNotice")}</p>
          {/* The review queue is super-admin-only. A content_admin who
              submitted this would have clicked into a route that bounces
              straight back here, so the link is only offered to reviewers. */}
          {isAdminRole(identity.user.role) && (
            <Button variant="outline" size="xs" onClick={() => router.push("/admin/review")}>
              {t("admin.content.goToReview")}
            </Button>
          )}
        </div>
      )}

      {/* Rejection notice - the only place the reason is surfaced, so it
          names the next action rather than just stating the verdict. */}
      {!isRawMode && obj?.status === "rejected" && obj.rejection_reason && (
        <div className="border-b border-destructive/30 bg-destructive-soft px-4 py-3 text-sm text-destructive flex flex-wrap items-center gap-2">
          <AlertTriangle className="size-4 shrink-0" />
          <p className="flex-1 min-w-[12rem]">{t("admin.content.rejectedReason", { reason: obj.rejection_reason })}</p>
          {canEdit && (
            <Button variant="outline" size="xs" onClick={submit}>
              <Send className="size-3 sm:me-1" />
              <span className="hidden sm:inline">{t("admin.content.resubmit")}</span>
            </Button>
          )}
        </div>
      )}

      {/* Validation panel */}
      {showValidation && validationErrors !== null && (
        <div className={cn(
          "border-b px-4 py-2 text-sm flex items-center gap-2",
          validationErrors.length === 0
            ? "border-success/30 bg-success-soft text-success"
            : "border-warning/30 bg-warning-soft text-warning"
        )}>
          {validationErrors.length === 0 ? (
            <><ShieldCheck className="size-4" /> {t("admin.content.validDesc")}</>
          ) : (
            <details className="flex-1">
              <summary className="cursor-pointer flex items-center gap-2">
                <ShieldAlert className="size-4" />
                {t("admin.content.validationIssues", { n: String(validationErrors.length) })}
              </summary>
              <ul className="mt-1 ms-6 list-disc text-xs space-y-0.5">
                {validationErrors.map((e, i) => <li key={i}>{e}</li>)}
              </ul>
            </details>
          )}
          <Button variant="ghost" size="iconSm" onClick={() => setShowValidation(false)} aria-label={t("common.close")}>
            <X className="size-3.5" />
          </Button>
        </div>
      )}

      {/* Editor metadata dialog — replaces the old always-visible sidebar and
          the mobile-only disclosure; one info button, one panel, all sizes. */}
      <Dialog open={metaOpen} onOpenChange={setMetaOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t("admin.content.editor.metadata")}</DialogTitle>
          </DialogHeader>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
            {!isRawMode && obj ? (
              <>
                <div className="min-w-0">
                  <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.col.type")}</dt>
                  <dd className="mt-0.5"><Badge variant="outline" className="font-mono">{obj.content_type}</Badge></dd>
                </div>
                <div className="min-w-0">
                  <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.language")}</dt>
                  <dd className="mt-0.5 truncate">{obj.language}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.col.author")}</dt>
                  <dd className="mt-0.5 truncate">@{obj.creator_username ?? obj.created_by.slice(0, 8)}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.col.updated")}</dt>
                  <dd className="mt-0.5 truncate">{new Date(obj.updated_at).toLocaleString(dateLocale(lang))}</dd>
                </div>
                {settings.showAdvancedFields && (
                  <>
                    <div className="col-span-2 border-t border-border pt-2 mt-1">
                      <div className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.editor.advanced")}</div>
                    </div>
                    <div className="col-span-2 min-w-0">
                      <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.metadata.id")}</dt>
                      <dd className="mt-0.5 font-mono break-all">{obj.id}</dd>
                    </div>
                    <div className="col-span-2 min-w-0">
                      <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.metadata.r2Key")}</dt>
                      <dd className="mt-0.5 font-mono break-all">{obj.r2_key_base}</dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.metadata.created")}</dt>
                      <dd className="mt-0.5">{new Date(obj.created_at).toLocaleString(dateLocale(lang))}</dd>
                    </div>
                    {obj.submitted_at && (
                      <div className="min-w-0">
                        <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.metadata.submitted")}</dt>
                        <dd className="mt-0.5">{new Date(obj.submitted_at).toLocaleString(dateLocale(lang))}</dd>
                      </div>
                    )}
                    {obj.reviewed_at && (
                      <div className="min-w-0">
                        <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.metadata.reviewed")}</dt>
                        <dd className="mt-0.5">{new Date(obj.reviewed_at).toLocaleString(dateLocale(lang))}</dd>
                      </div>
                    )}
                  </>
                )}
              </>
            ) : (
              <>
                <div className="col-span-2 min-w-0">
                  <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.metadata.r2Key")}</dt>
                  <dd className="mt-0.5 font-mono break-all">{rawR2Key}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.editor.rawSize")}</dt>
                  <dd className="mt-0.5 font-mono">{binaryArtifact ? (previewSize != null ? formatBytes(previewSize) : "—") : `${formatNumber(body.length)} chars`}</dd>
                </div>
              </>
            )}
          </dl>
          {isRawMode && capabilities.manageContent && (
            <div className="border-t border-border pt-3">
              <Button size="sm" className="w-full" onClick={promoteToManaged} disabled={adopting}>
                {adopting ? <Loader2 className="me-1.5 size-3.5 animate-spin" /> : <PackagePlus className="me-1.5 size-3.5" />}
                {t("admin.content.editor.promote")}
              </Button>
              <p className="text-2xs text-muted-foreground mt-1.5 leading-relaxed">
                {t("admin.content.editor.promoteHint")}
              </p>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Editor body */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
        {/* Editor main pane */}
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
          {mode === "form" ? (
            <div data-editor-scroll className={cn(
              "flex-1",
              // `osler-page` registers this scroller with the shared
              // hide-on-scroll controller (admin-shell reserves no tab-bar
              // space, so no dead padding) and brings its thin scrollbar,
              // overscroll containment, and scroll-anchoring opt-out.
              isLibrary ? "min-h-0 p-3 sm:p-4 flex flex-col overflow-hidden" : "osler-page osler-scroll-y p-3 sm:p-4"
            )}>
              {binaryArtifact ? (
                <ArtifactEditor
                  kind={binaryArtifact}
                  previewUrl={previewUrl}
                  previewLoading={previewLoading}
                  previewTooLarge={previewTooLarge}
                  previewFailed={previewFailed}
                  previewKey={isRawMode ? `admin-artifact:${rawR2Key}` : `admin-artifact:${id}`}
                  title={
                    isRawMode
                      ? (rawR2Key ?? "").split("/").pop() ?? t("admin.content.untitled")
                      : (obj?.title ?? t("admin.content.untitled"))
                  }
                  meta={articleMeta}
                  onChange={handleFormChange}
                  onReplace={replaceArtifact}
                  replacing={replacing}
                  readOnly={isReadOnly}
                />
              ) : isLibrary ? (
                <LibraryArticleEditor
                  value={body}
                  onChange={handleFormChange}
                  readOnly={isReadOnly}
                  r2KeyBase={isRawMode ? undefined : obj?.r2_key_base}
                  rawR2Key={isRawMode ? rawR2Key : undefined}
                  meta={articleMeta}
                />
              ) : parseState.parsing ? (
                <LoadingState label={t("admin.content.editor.parsing")} />
              ) : parseError ? (
                <div className="flex flex-col items-center justify-center h-full text-center p-6">
                  <XCircle className="size-8 text-destructive mb-2" />
                  <p className="text-sm font-medium">{t("admin.content.cannotShowForm")}</p>
                  <p className="text-xs text-muted-foreground mt-1 mb-3 max-w-sm">
                    {t("admin.content.invalidJsonHint")}
                  </p>
                  <Button size="sm" variant="outline" onClick={() => setMode("code")}>
                    <Code2 className="size-3.5 me-1.5" />
                    {t("admin.content.editor.code")}
                  </Button>
                </div>
              ) : (
                <FormEditorSwitch
                  contentType={obj?.content_type ?? inferContentTypeFromR2Key(rawR2Key ?? "", body) ?? "quiz"}
                  parsed={parsed}
                  onChange={handleFormChange}
                  readOnly={isReadOnly}
                  r2KeyBase={isRawMode ? undefined : obj?.r2_key_base}
                  rawR2Key={isRawMode ? rawR2Key : undefined}
                  focusId={activeFocusId}
                  twoColumn={settings.twoColumnEditor}
                />
              )}
            </div>
          ) : (
            <JsonCodeEditor
              value={body}
              onChange={handleBodyChange}
              readOnly={isReadOnly}
              className="flex-1"
            />
          )}
        </div>
      </div>

      {/* Floating scroll shortcuts — jump the active pane (form list or
          code textarea) to top / bottom. Each shows only while its
          direction can actually scroll. */}
      {(scrollEdges.top || scrollEdges.bottom) && (
        <div className="absolute bottom-4 end-4 z-30 flex flex-col gap-2">
          {scrollEdges.top && (
            <Button
              variant="secondary"
              size="icon"
              className="rounded-full shadow-e2 border border-border osler-fade-in"
              aria-label={t("admin.content.editor.scrollTop")}
              title={t("admin.content.editor.scrollTop")}
              onClick={() => scrollEditorTo("top")}
            >
              <ArrowUp className="size-4" />
            </Button>
          )}
          {scrollEdges.bottom && (
            <Button
              variant="secondary"
              size="icon"
              className="rounded-full shadow-e2 border border-border osler-fade-in"
              aria-label={t("admin.content.editor.scrollBottom")}
              title={t("admin.content.editor.scrollBottom")}
              onClick={() => scrollEditorTo("bottom")}
            >
              <ArrowDown className="size-4" />
            </Button>
          )}
        </div>
      )}

      {/* Duplicate review dialog — intra-pack merge + library scan */}
      <Dialog open={dupeOpen} onOpenChange={setDupeOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t("admin.content.editor.dupScanTitle")}</DialogTitle>
          </DialogHeader>
          <Tabs value={dupeTab} onValueChange={(v) => setDupeTab(v as "intra" | "library")}>
            <TabsList>
              <TabsTrigger value="intra">
                {t("admin.content.editor.dupTabIntra", { n: String(intraPairs.length) })}
              </TabsTrigger>
              <TabsTrigger value="library">{t("admin.content.editor.dupTabLibrary")}</TabsTrigger>
            </TabsList>
            <TabsContent value="intra">
              {intraPairs.length === 0 ? (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  {t("admin.content.editor.dupIntraNone")}
                </p>
              ) : (
                <div className="max-h-[60vh] overflow-y-auto divide-y divide-border">
                  <p className="pb-2 text-xs text-muted-foreground">
                    {t("admin.content.editor.dupMergeHint")}
                  </p>
                  {intraPairs.map((pair) => {
                    const key = `${pair.a.id}≈${pair.b.id}`;
                    const aItem = locateItem(parsedRef.current, pair.a.id);
                    const bItem = locateItem(parsedRef.current, pair.b.id);
                    const mergedTags = unionStrings((aItem?.item as any)?.tags, (bItem?.item as any)?.tags);
                    return (
                      <div key={key} className="flex items-start gap-3 py-2.5">
                        <Badge variant="outline" className="mt-0.5 shrink-0 tabular-nums">
                          {Math.round(pair.score * 100)}%
                        </Badge>
                        <div className="min-w-0 flex-1">
                          <button
                            type="button"
                            onClick={() => { setDupeOpen(false); scrollToQuestionRow(pair.a.id); }}
                            className="block truncate font-mono text-xs text-primary hover:underline"
                            title={pair.a.stem}
                          >
                            {pair.a.id}
                          </button>
                          <p className="text-sm line-clamp-2">{pair.a.stem}</p>
                          <button
                            type="button"
                            onClick={() => { setDupeOpen(false); scrollToQuestionRow(pair.b.id); }}
                            className="mt-1 block truncate font-mono text-xs text-primary hover:underline"
                            title={pair.b.stem}
                          >
                            {pair.b.id}
                          </button>
                          <p className="text-sm line-clamp-2 text-muted-foreground">{pair.b.stem}</p>
                          {mergedTags.length > 0 && (
                            <p className="mt-1 text-xs text-muted-foreground">
                              {t("admin.content.editor.dupMergedTags", { tags: mergedTags.join(", ") })}
                            </p>
                          )}
                        </div>
                        <Button
                          variant="outline"
                          size="xs"
                          disabled={isReadOnly || mergingPair !== null}
                          onClick={() => mergeIntraPair(pair)}
                          title={t("admin.content.editor.dupMergeTitle", { a: pair.a.id, b: pair.b.id })}
                        >
                          {mergingPair === key ? (
                            <Loader2 className="size-3 animate-spin" />
                          ) : (
                            <GitMerge className="size-3 sm:me-1" />
                          )}
                          <span className="hidden sm:inline">{t("admin.content.editor.dupMerge")}</span>
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}
            </TabsContent>
            <TabsContent value="library">
              {dupePhase !== "done" ? (
                <div className="flex items-center gap-2 py-8 justify-center text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" />
                  {dupePhase === "loading" ? t("admin.content.editor.dupLoading") : t("admin.content.editor.dupComparing")}
                </div>
              ) : dupeResults.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              {t("admin.content.editor.dupNone")}
            </p>
          ) : (
            <div className="max-h-[60vh] overflow-y-auto divide-y divide-border">
              <p className="pb-2 text-xs text-muted-foreground">
                {t("admin.content.editor.dupResults", { n: String(dupeResults.length) })}
              </p>
              {dupeResults.map((m, i) => (
                <div key={i} className="flex items-start gap-3 py-2.5">
                  <Badge variant="outline" className="mt-0.5 shrink-0 tabular-nums">
                    {Math.round(m.score * 100)}%
                  </Badge>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm line-clamp-2">{m.draftStem}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      ↳ {m.packTitle} — <span className="line-clamp-1">{m.matchStem}</span>
                    </p>
                  </div>
                </div>
              ))}
            </div>
              )}
            </TabsContent>
          </Tabs>
        </DialogContent>
      </Dialog>

      {/* Delete dialog — managed mode only (raw mode has no delete button) */}
      {!isRawMode && (
      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("admin.content.delete")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("admin.content.deleteConfirm", {
                title: obj?.title ?? t("admin.content.untitled"),
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={deleteContent}
              disabled={deleting}
              className={buttonVariants({ variant: "destructive" })}
            >
              {t("admin.content.deleteButton", { title: obj?.title ?? t("admin.content.untitled") })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      )}

      {/* Publish dialog — review the change, choose notify vs silent, publish */}
      <Dialog open={publishOpen} onOpenChange={setPublishOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("admin.content.publishDialogTitle")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            {/* Read-only change summary — the same diff the worker will apply */}
            <div className="rounded-xl border border-border bg-muted/20 p-3">
              <div className="flex items-center gap-2 text-sm font-medium">
                <FilePenLine className="size-4 shrink-0 text-primary" />
                {publishPreviewLoading
                  ? t("admin.content.previewLoading")
                  : publishPreview
                    ? publishPreview.firstPublish
                      ? t("admin.content.previewFirst")
                      : publishPreview.changedCount === 0
                        ? t("admin.content.previewNoChanges")
                        : t("admin.content.previewChanged", { count: publishPreview.changedCount })
                    : t("admin.content.previewUnavailable")}
              </div>
              {!!publishPreview?.questions.length && (
                <ul className="mt-2 space-y-1">
                  {publishPreview.questions.map((question) => (
                    <li key={question.qid} className="flex items-start gap-2 text-xs text-muted-foreground">
                      <span className="mt-1.5 size-1 shrink-0 rounded-full bg-warning" />
                      <span className="min-w-0 flex-1 truncate" dir="auto" title={question.stem}>{question.stem}</span>
                      <span className="shrink-0 font-mono text-2xs">{question.qid}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {t("admin.content.publishDialogTargetPath")}
              </label>
              <Input
                value={publishTargetPath}
                onChange={(e) => setPublishTargetPath(e.target.value)}
                placeholder={suggestedPath}
                className="font-mono text-xs"
              />
              <p className="mt-1 text-xs text-muted-foreground">
                {t("admin.content.publishDialogAutoPath")} <code className="break-all">{suggestedPath}</code>
              </p>
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {t("admin.content.publishModeLabel")}
              </label>
              <SegmentedControl
                fullWidth
                label={t("admin.content.publishModeLabel")}
                value={publishSilent ? "silent" : "notify"}
                onChange={(value) => { haptic("selection"); setPublishSilent(value === "silent"); }}
                options={[
                  { value: "notify", label: t("admin.content.publishModeNotify"), icon: Bell },
                  { value: "silent", label: t("admin.content.publishModeSilent"), icon: BellOff },
                ]}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {publishSilent ? t("admin.content.publishSilentHint") : t("admin.content.publishNotifyHint")}
              </p>
            </div>

            {!!returnTicketId && (
              <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-border bg-muted/20 px-3 py-2.5 transition-colors hover:border-primary/40">
                <Checkbox
                  checked={resolveReport}
                  onCheckedChange={(value) => { haptic("selection"); setResolveReport(value === true); }}
                  className="mt-0.5"
                />
                <span className="min-w-0">
                  <span className="block text-sm font-medium">{t("admin.content.resolveReport")}</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">{t("admin.content.resolveReportHint")}</span>
                </span>
              </label>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPublishOpen(false)}>
              {t("common.cancel")}
            </Button>
            {showPreview && (
              <Button variant="outline" onClick={() => { haptic("selection"); setPublishOpen(false); setPreviewOpen(true); }}>
                <Eye className="size-3.5 me-1.5" />
                {t("admin.preview.button")}
              </Button>
            )}
            <Button
              onClick={() => {
                setPublishOpen(false);
                void doPublish(publishTargetPath.trim() || undefined, false, publishSilent);
              }}
            >
              {publishSilent
                ? <BellOff className="size-3.5 me-1.5" />
                : <Bell className="size-3.5 me-1.5" />}
              {publishSilent ? t("admin.content.publishSilently") : t("admin.content.publishNotify")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Student preview of the current (possibly unsaved) draft. */}
      <StudentPreviewDialog
        open={previewOpen}
        onOpenChange={setPreviewOpen}
        body={isRawMode ? body : JSON.stringify(parsed)}
        itemId={isRawMode ? null : id}
        title={obj?.title}
        engine={draftType}
        lang={obj?.language}
        packPath={previewPackPath}
      />

      {/* Per-question answer distribution joined to the live answer key. */}
      <ContentQuestionStatsDialog
        open={qstatsOpen}
        onOpenChange={setQstatsOpen}
        obj={isRawMode ? null : obj}
        parsed={parsed}
        onFixQuestion={focusQuestion}
      />

      {/* Live-divergence dialog — the live student file changed since the
          last publish, so the draft must not overwrite it blindly. */}
      {!isRawMode && obj && (
        <PublishDivergedDialog
          open={diverged !== null}
          onOpenChange={(o) => { if (!o) setDiverged(null); }}
          packTitle={obj.title || id || ""}
          detail={diverged?.detail ?? ""}
          busy={divergedBusy}
          onUseLive={() => void handleDivergedUseLive()}
          onForcePublish={() => void handleDivergedForce()}
        />
      )}

      {/* Unsaved-changes-on-back confirmation — replaces the old
          `confirm()` so the prompt is a proper modal that supports
          backdrop-dismiss, Esc-to-cancel, and tab-trapped focus. */}
      <AlertDialog open={unsavedBackOpen} onOpenChange={setUnsavedBackOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("admin.content.editor.unsavedTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("admin.content.editor.unsavedConfirm")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setUnsavedBackOpen(false);
                // Mark as not-dirty so the beforeunload guard doesn't
                // re-prompt on the way out.
                markDirty(false);
                goBackToStudio();
              }}
              className={buttonVariants({ variant: "destructive" })}
            >
              {t("admin.content.editor.unsavedDiscard")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Convert dialog — same lossless converters as the studio list, fed
          with the live editor body; always creates a NEW pack. */}
      {!isRawMode && obj && convertOpen && (
        <ConvertDialog
          open={convertOpen}
          onOpenChange={setConvertOpen}
          node={null}
          directBody={body}
          directType={obj.content_type as ContentType}
          directTitle={obj.title ?? undefined}
          directLanguage={obj.language ?? "en"}
          onConverted={(newId) => router.push(`/admin/content?id=${encodeURIComponent(newId)}`)}
        />
      )}
    </div>
  );
}

// ── Helpers ────────────────────────────────────────────────────────────────

/** R2 key of an article's sidecar metadata file
 *  ("content-files/library/a/b.md" → "content-files/library/a/b.meta.json"). */
function sidecarKeyForR2Key(r2Key: string): string {
  const slash = r2Key.lastIndexOf("/");
  const dir = slash >= 0 ? r2Key.slice(0, slash + 1) : "";
  const base = slash >= 0 ? r2Key.slice(slash + 1) : r2Key;
  const dot = base.lastIndexOf(".");
  return `${dir}${dot > 0 ? base.slice(0, dot) : base}.meta.json`;
}

function isFormSupported(contentType: ContentType, parsed: any): boolean {
  if (contentType === "library") return true;
  if (!parsed || typeof parsed !== "object") return false;
  return (
    Array.isArray(parsed.questions) ||
    Array.isArray(parsed.passages) ||
    Array.isArray(parsed.emqs) ||
    Array.isArray(parsed.cards) ||
    Array.isArray(parsed.decks) ||
    Array.isArray(parsed.stations) ||
    Array.isArray(parsed.videos) ||
    Array.isArray(parsed.prompts) ||
    Array.isArray(parsed.subdecks) ||
    (parsed.front != null && parsed.back != null)
  );
}

/** Best-effort contentType inference for raw R2 keys (used in raw editor mode).
 *  Returns null for library articles (.md, .html, .pdf, .epub) — those can't be
 *  validated standalone; returning a truthy type here made the validator
 *  JSON.parse markdown and report bogus syntax errors. */
function inferContentTypeFromR2Key(key: string, body: string): ContentType | null {
  if (key.endsWith(".md") || key.endsWith(".html") || key.endsWith(".pdf") || key.endsWith(".epub")) return null;
  if (!key.endsWith(".json")) return null;
  try {
    const j = JSON.parse(body);
    if (typeof j.type === "string" && j.type.trim()) return j.type.trim() as ContentType;
    const jHasMcq =
      (Array.isArray(j.questions) && j.questions.length > 0) ||
      (Array.isArray(j.passages) && j.passages.length > 0) ||
      (Array.isArray(j.emqs) && j.emqs.length > 0);
    const jHasWritten = Array.isArray(j.prompts) && j.prompts.length > 0;
    if (jHasMcq && jHasWritten) return "mixed";
    if (Array.isArray(j.questions)) return "quiz";
    if (Array.isArray(j.passages)) return "bank";
    if (Array.isArray(j.emqs)) return "quiz";
    if (Array.isArray(j.prompts)) return "written";
    if (Array.isArray(j.cards) || Array.isArray(j.decks) || Array.isArray(j.subdecks)) return "flashcard";
    if (Array.isArray(j.stations)) return "osce";
    if (Array.isArray(j.videos)) return "video";
  } catch {}
  return null;
}

function FormEditorSwitch({
  contentType,
  parsed,
  onChange,
  readOnly,
  r2KeyBase,
  rawR2Key,
  focusId,
  twoColumn = true,
}: {
  contentType: ContentType;
  parsed: any;
  onChange: (next: any) => void;
  readOnly?: boolean;
  r2KeyBase?: string;
  rawR2Key?: string;
  focusId?: string | null;
  twoColumn?: boolean;
}) {
  const { t } = useI18n();
  // Mixed packs (MCQ questions/passages + written prompts) get the dedicated
  // MixedEditor — checked before the prompts/questions branches below, which
  // would otherwise show only half the pack.
  const hasMcq =
    (Array.isArray(parsed?.questions) && parsed.questions.length > 0) ||
    (Array.isArray(parsed?.passages) && parsed.passages.length > 0) ||
    (Array.isArray(parsed?.emqs) && parsed.emqs.length > 0);
  const hasWritten = Array.isArray(parsed?.prompts) && parsed.prompts.length > 0;
  if (hasMcq && hasWritten) {
    return <MixedEditor value={parsed} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
  }
  if (Array.isArray(parsed?.stations)) {
    return <OsceEditor value={parsed} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} />;
  }
  if (Array.isArray(parsed?.videos)) {
    return <VideoEditor value={parsed} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} />;
  }
  if (Array.isArray(parsed?.cards) || Array.isArray(parsed?.decks) || Array.isArray(parsed?.subdecks) || parsed?.front != null) {
    return <FlashcardEditor value={parsed} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} />;
  }
  if (Array.isArray(parsed?.passages)) {
    // Distinguish bank vs quiz-by-passages: bank passages have `content`,
    // quiz passages have `stem`. We pass to BankEditor which handles both.
    return <BankEditor value={parsed} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
  }
  if (Array.isArray(parsed?.prompts)) {
    return <WrittenEditor value={parsed} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
  }
  if (Array.isArray(parsed?.questions)) {
    // Bank files may have a flat questions[] array without passages.
    // If the content type is explicitly "bank", use BankEditor;
    // otherwise use QuizEditor for regular quiz packs.
    if (contentType === "bank") {
      return <BankEditor value={parsed} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
    }
    return <QuizEditor value={parsed} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
  }
  if (Array.isArray(parsed?.emqs)) {
    // EMQ-only pack (no flat questions): same bank/quiz split as above.
    if (contentType === "bank") {
      return <BankEditor value={parsed} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
    }
    return <QuizEditor value={parsed} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
  }
  // A pack whose body predates its engine's shape (legacy `{"title"}` seeds,
  // or a freshly created pack before its first save) still gets its own
  // structured editor instead of the raw-JSON dead end: fall forward by
  // contentType, normalizing the empty collection the editor expects.
  if (contentType === "exam" || contentType === "quiz") {
    return <QuizEditor value={{ ...parsed, questions: parsed?.questions ?? [] }} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
  }
  if (contentType === "bank") {
    return <BankEditor value={{ ...parsed, passages: parsed?.passages ?? [] }} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
  }
  if (contentType === "written") {
    return <WrittenEditor value={{ ...parsed, prompts: parsed?.prompts ?? [] }} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
  }
  if (contentType === "mixed") {
    return <MixedEditor value={{ ...parsed, questions: parsed?.questions ?? [], prompts: parsed?.prompts ?? [] }} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />;
  }
  if (contentType === "flashcard") {
    return <FlashcardEditor value={{ ...parsed, cards: parsed?.cards ?? [] }} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} />;
  }
  if (contentType === "osce") {
    return <OsceEditor value={{ ...parsed, stations: parsed?.stations ?? [] }} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} />;
  }
  if (contentType === "video") {
    return <VideoEditor value={{ ...parsed, videos: parsed?.videos ?? [] }} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} />;
  }
  return (
    <div className="flex flex-col items-center justify-center h-full text-center p-6">
      <FormInput className="size-8 text-muted-foreground mb-2" />
      <p className="text-sm font-medium">{t("admin.content.noStructuredForm")}</p>
      <p className="text-xs text-muted-foreground mt-1 max-w-sm">
        {t("admin.content.switchToCode")}
      </p>
    </div>
  );
}
