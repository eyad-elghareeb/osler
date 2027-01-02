"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ClipboardList, CheckCircle2, XCircle, UploadCloud, FolderOpen, Loader2, ArrowUpDown, Pencil, Eye } from "lucide-react";
import { m as Motion } from "framer-motion";
import { Button, buttonVariants } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import {
  Sheet, SheetContent, SheetHeader, SheetTitle,
} from "@/components/ui/sheet";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useI18n } from "@/components/osler/i18n-provider";
import { dateLocale, type StringKey } from "@/lib/osler/i18n";
import { haptic } from "@/lib/osler/native";
import { isTextInput } from "@/lib/osler/shortcuts";
import { useShortcutBindings } from "@/hooks/use-shortcuts";
import { OptInBlock, useAutoPrime } from "@/components/osler/admin/opt-in-data";
import { LoadFailedState } from "@/components/osler/admin/load-failed-state";
import { matchSingleChordBinding } from "@/components/osler/qbank/shared";
import { EmptyState, LoadingState, SectionHeading } from "@/components/osler/ui-primitives";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import { adminApi, type ContentObject } from "@/components/osler/admin/admin-api";
import { formatSize } from "@/components/osler/admin/content-tree-pane";
import {
  ReviewPreview,
  type StagedFile,
  type StagedGroup,
  type ReviewPreviewTarget,
} from "@/components/osler/admin/review-preview";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { StudentPreviewDialog } from "@/components/osler/admin/student-preview-dialog";

/** Category folders surfaced in the review queue's staged-uploads section.
 *  Mirrors the Content hub's unified browser so both views agree on the
 *  student-facing keyspaces. */
const REVIEW_CATEGORIES = ["library", "pdf", "qbank", "flashcard", "osce", "videos"];

type BatchKind = "approve" | "reject" | "publish" | "discard";

/** Live progress of a batch operation. Batches run sequentially so `done`
 *  reflects real completions (each step is a Worker round-trip that writes
 *  R2 + D1); `currentId`/`currentDir` mark the in-flight row for its
 *  per-item spinner. */
interface BatchProgress {
  kind: BatchKind;
  done: number;
  total: number;
  currentId?: string;
  currentDir?: string;
  /** Parallel batches keep several rows in flight; spinners check membership. */
  currentIds?: string[];
}

const PROGRESS_LABEL: Record<BatchKind, StringKey> = {
  approve: "admin.review.progress.approve",
  reject: "admin.review.progress.reject",
  publish: "admin.review.progress.publish",
  discard: "admin.review.progress.discard",
};

export function ReviewQueue() {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const router = useRouter();

  // Pending content_object submissions (draft → pending → approve/reject).
  const [items, setItems] = useState<ContentObject[]>([]);
  const [loading, setLoading] = useState(false);
  // Deferred: the pending queue + the staging scan (a pendingQueue query
  // plus one R2 listing per category) wait for an explicit click.
  const [primed, setPrimed] = useState(false);
  const [failed, setFailed] = useState(false);
  const [stagedFailed, setStagedFailed] = useState(false);
  // First-paint gate for the entrance stagger below: once set, list mutations
  // render without replaying the cascade.
  const paintedRef = useRef(false);
  useEffect(() => {
    if (items.length > 0) paintedRef.current = true;
  }, [items.length]);

  // Staged uploads (content-staging/ keyspace) — the bulk-upload workflow
  // that never creates a content_object row, so it has to be listed directly
  // from R2 instead of going through the pending content query.
  const [staged, setStaged] = useState<StagedFile[]>([]);
  const [stagedLoading, setStagedLoading] = useState(false);

  // Selection state for bulk actions.
  const [selectedPending, setSelectedPending] = useState<Set<string>>(new Set());
  const [selectedStaged, setSelectedStaged] = useState<Set<string>>(new Set());
  // Batch operation progress — drives both the progress banner and every
  // button's disabled state (derived `busy`).
  const [progress, setProgress] = useState<BatchProgress | null>(null);
  const busy = progress !== null;

  // Preview panel target.
  const [preview, setPreview] = useState<ReviewPreviewTarget | null>(null);
  // Student-preview target — a pending submission rendered in the real
  // QuizView before the admin decides to approve it.
  const [studentPreview, setStudentPreview] = useState<ContentObject | null>(null);

  // Oldest first by default — stale submissions are the priority. Each
  // approval is an independent Worker round-trip, so batches run three at
  // a time instead of one-by-one (a 100-item queue took 100 serial
  // round-trips before).
  const [sortNewest, setSortNewest] = useState(false);
  const sortedItems = useMemo(() => {
    const ts = (o: ContentObject) => o.submitted_at ?? o.updated_at ?? 0;
    return [...items].sort((a, b) => (sortNewest ? ts(b) - ts(a) : ts(a) - ts(b)));
  }, [items, sortNewest]);

  // Shared bulk-reject reason dialog.
  const [rejectTargets, setRejectTargets] = useState<string[] | null>(null);
  // Approve-all confirmation: approving publishes to students, and this
  // button sits beside Approve selected — one misclick used to publish
  // the whole pending queue with no dialog, while reject-all and the
  // staged publish/discard pair already confirm. Selected approvals
  // stay direct: ticking rows is the deliberate act there.
  const [approveAllConfirm, setApproveAllConfirm] = useState(false);
  const [rejectReason, setRejectReason] = useState("");

  // Staged publish/discard confirmation — both are consequential (one ships
  // files to every student, the other permanently deletes them), so neither
  // fires straight off a button anymore. Reject already had this; publish
  // and discard didn't.
  const [stagedConfirm, setStagedConfirm] = useState<{ kind: "publish" | "discard"; dirs: string[]; files: number } | null>(null);
  // Phone presentation of the preview (see openPreview).
  const [mobilePreview, setMobilePreview] = useState<ReviewPreviewTarget | null>(null);
  // Counted at click time (event handler, not render) so the dialog never
  // re-derives it during render.
  function confirmStaged(kind: "publish" | "discard", dirs: string[]) {
    haptic("selection");
    let files = 0;
    for (const g of groupsForDirs(dirs)) files += g.keys.length;
    setStagedConfirm({ kind, dirs, files });
  }

  // Keyboard triage (admin.reviewNext/Prev/Approve/Reject/Open) — the
  // highest-volume keyboard loop in admin was mouse-only. j/k moves a focus
  // through the sorted queue (and previews it), Enter opens the diff,
  // a approves and x rejects the selection (or the focused row when nothing
  // is selected). Resolved against the user's bindings like every scope.
  const bindings = useShortcutBindings();
  const [focusIdx, setFocusIdx] = useState(0);
  useEffect(() => {
    setFocusIdx((i) => Math.min(i, Math.max(0, sortedItems.length - 1)));
  }, [sortedItems.length]);
  useEffect(() => {
    if (sortedItems.length === 0) return;
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isTextInput(e.target)) return;
      if (busy || rejectTargets || stagedConfirm || approveAllConfirm) return;
      const actionId = matchSingleChordBinding(e, bindings, "admin");
      if (!actionId) return;
      const focusItem = sortedItems[Math.min(focusIdx, sortedItems.length - 1)];
      const targets = selectedPending.size > 0 ? [...selectedPending] : focusItem ? [focusItem.id] : [];
      switch (actionId) {
        case "admin.reviewNext": {
          e.preventDefault();
          haptic("selection");
          const next = Math.min(focusIdx + 1, sortedItems.length - 1);
          setFocusIdx(next);
          const item = sortedItems[next];
          if (item) openPreview({ kind: "pending", item });
          break;
        }
        case "admin.reviewPrev": {
          e.preventDefault();
          haptic("selection");
          const next = Math.max(focusIdx - 1, 0);
          setFocusIdx(next);
          const item = sortedItems[next];
          if (item) openPreview({ kind: "pending", item });
          break;
        }
        case "admin.reviewOpen": {
          if (!focusItem) return;
          e.preventDefault();
          haptic("selection");
          router.push(`/admin/review?id=${encodeURIComponent(focusItem.id)}`);
          break;
        }
        case "admin.reviewApprove": {
          if (targets.length === 0) return;
          e.preventDefault();
          void approveMany(targets);
          break;
        }
        case "admin.reviewReject": {
          if (targets.length === 0) return;
          e.preventDefault();
          haptic("selection");
          setRejectTargets(targets);
          break;
        }
        default:
          return;
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [sortedItems, focusIdx, selectedPending, busy, rejectTargets, stagedConfirm, approveAllConfirm, bindings, router, approveMany]);

  const load = useCallback(() => {
    setLoading(true);
    adminApi.pendingQueue()
      .then((r) => { setItems(r.items); setFailed(false); })
      .catch(() => { toast({ title: t("admin.toast.failedLoadQueue"), variant: "destructive" }); setFailed(true); })
      .finally(() => setLoading(false));
  }, [toast, t]);

  const loadStaged = useCallback(() => {
    setStagedLoading(true);
    Promise.allSettled(
      REVIEW_CATEGORIES.map((folder) => adminApi.listR2Keys(folder, undefined, "content-staging")),
    )
      .then((results) => {
        const anyFailed = results.some((r) => r.status === "rejected");
        if (anyFailed) {
          // Even one failed category can hide staged uploads from that folder.
          // Keep the fulfilled results visible but surface retry.
          setStagedFailed(true);
          toast({ title: t("admin.toast.failedLoadQueue"), variant: "destructive" });
        } else {
          setStagedFailed(false);
        }
        setStaged(
          results.flatMap((r) => (r.status === "fulfilled" ? r.value.items ?? [] : [])),
        );
      })
      .catch(() => toast({ title: t("admin.toast.failedLoadQueue"), variant: "destructive" }))
      .finally(() => setStagedLoading(false));
  }, [toast, t]);

  useEffect(() => {
    if (!primed) return;
    load();
  }, [load, primed]);
  useEffect(() => {
    if (!primed) return;
    loadStaged();
  }, [loadStaged, primed]);

  // Group staged keys by their parent folder (category-relative), so each
  // folder can be reviewed + published/discarded as one unit.
  const stagedGroups = useMemo<StagedGroup[]>(() => {
    const map = new Map<string, StagedGroup>();
    for (const f of staged) {
      const rel = f.key.replace(/^content-staging\//, "");
      const parts = rel.split("/");
      const dir = parts.slice(0, -1).join("/");
      const group = map.get(dir) ?? { dir, keys: [], totalBytes: 0 };
      group.keys.push(f);
      group.totalBytes += f.size ?? 0;
      map.set(dir, group);
    }
    return [...map.values()].sort((a, b) => a.dir.localeCompare(b.dir));
  }, [staged]);

  // Drop stale selections when the underlying lists shrink.
  useEffect(() => {
    const ids = new Set(items.map((i) => i.id));
    setSelectedPending((prev) => (prev.size === 0 ? prev : new Set([...prev].filter((id) => ids.has(id)))));
  }, [items]);

  useEffect(() => {
    const dirs = new Set(stagedGroups.map((g) => g.dir));
    setSelectedStaged((prev) => (prev.size === 0 ? prev : new Set([...prev].filter((d) => dirs.has(d)))));
  }, [stagedGroups]);

  // ── Bulk actions ────────────────────────────────────────────────────────

  async function approveMany(ids: string[]) {
    if (ids.length === 0) return;
    haptic("light");
    setProgress({ kind: "approve", done: 0, total: ids.length, currentId: ids[0], currentIds: [ids[0]] });
    const ok: string[] = [];
    const failed: string[] = [];
    let cursor = 0;
    let done = 0;
    const inFlight = new Set<string>();
    const bump = () =>
      setProgress({ kind: "approve", done, total: ids.length, currentId: [...inFlight][0], currentIds: [...inFlight] });
    const byId = new Map(items.map((it) => [it.id, it]));
    await Promise.all(
      Array.from({ length: Math.min(3, ids.length) }, async () => {
        while (cursor < ids.length) {
          const id = ids[cursor++];
          inFlight.add(id);
          bump();
          try {
            // Re-approvals keep the item's previous student-facing location
            // instead of relocating it to <objectId>.<ext> at the category root.
            const prev = byId.get(id);
            const pubKey = prev?.published_r2_key ?? undefined;
            const targetPath = pubKey
              ? pubKey.replace(/^content-files\//, "").split("/").slice(1).join("/")
              : undefined;
            await adminApi.approveContent(id, targetPath || undefined);
            ok.push(id);
          } catch {
            failed.push(id);
          }
          inFlight.delete(id);
          done += 1;
          bump();
        }
      }),
    );
    if (ok.length > 0) {
      const okSet = new Set(ok);
      setItems((prev) => prev.filter((i) => !okSet.has(i.id)));
      setSelectedPending((prev) => new Set([...prev].filter((id) => !okSet.has(id))));
      setPreview((p) => (p?.kind === "pending" && okSet.has(p.item.id) ? null : p));
      toast({ title: t("admin.toast.approvedSelected", { n: String(ok.length) }) });
    }
    // Name what failed. A bare count left the reviewer re-running the batch
    // blind, still selected, with no idea which items to look at.
    if (failed.length > 0) {
      toast({
        title: t("admin.toast.approveFailed"),
        description: failed.map((id) => byId.get(id)?.title ?? id).join(" · "),
        variant: "destructive",
      });
    }
    if (ok.length > 0 && failed.length === 0) haptic("success");
    setProgress(null);
  }

  async function rejectMany(ids: string[], reason: string) {
    if (ids.length === 0) return;
    haptic("light");
    setProgress({ kind: "reject", done: 0, total: ids.length, currentId: ids[0], currentIds: [ids[0]] });
    const ok: string[] = [];
    const failed: string[] = [];
    let cursor = 0;
    let done = 0;
    const inFlight = new Set<string>();
    const bump = () =>
      setProgress({ kind: "reject", done, total: ids.length, currentId: [...inFlight][0], currentIds: [...inFlight] });
    const byId = new Map(items.map((it) => [it.id, it]));
    await Promise.all(
      Array.from({ length: Math.min(3, ids.length) }, async () => {
        while (cursor < ids.length) {
          const id = ids[cursor++];
          inFlight.add(id);
          bump();
          try {
            await adminApi.rejectContent(id, reason);
            ok.push(id);
          } catch {
            failed.push(id);
          }
          inFlight.delete(id);
          done += 1;
          bump();
        }
      }),
    );
    if (ok.length > 0) {
      const okSet = new Set(ok);
      setItems((prev) => prev.filter((i) => !okSet.has(i.id)));
      setSelectedPending((prev) => new Set([...prev].filter((id) => !okSet.has(id))));
      setPreview((p) => (p?.kind === "pending" && okSet.has(p.item.id) ? null : p));
      toast({ title: t("admin.toast.rejectedSelected", { n: String(ok.length) }) });
    }
    if (failed.length > 0) {
      toast({
        title: t("admin.toast.rejectFailed"),
        description: failed.map((id) => byId.get(id)?.title ?? id).join(" · "),
        variant: "destructive",
      });
    }
    if (ok.length > 0 && failed.length === 0) haptic("warning");
    setRejectTargets(null);
    setRejectReason("");
    setProgress(null);
  }

  function groupsForDirs(dirs: string[]): StagedGroup[] {
    const set = new Set(dirs);
    return stagedGroups.filter((g) => set.has(g.dir));
  }

  // The worker bounds each run (free-plan subrequest cap) and reports the
  // remainder — loop each group until complete, otherwise large folders
  // publish/discard partially while being marked as done.
  async function publishMany(dirs: string[]) {
    const groups = groupsForDirs(dirs);
    if (groups.length === 0 || groups.every((g) => g.keys.length === 0)) return;
    haptic("light");
    setProgress({ kind: "publish", done: 0, total: groups.length, currentDir: groups[0].dir });
    let published = 0;
    let truncated = 0;
    const publishedCategories = new Set<string>();
    const okDirs = new Set<string>();
    for (let i = 0; i < groups.length; i++) {
      const keys = groups[i].keys.map((k) => k.key);
      let groupPublished = 0;
      let groupRemaining = 0;
      let groupFailed = 0;
      if (keys.length > 0) {
        try {
          // The worker processes only the HEAD of the sent list per run — send
          // just the still-pending keys each time, or already-moved keys eat
          // the whole budget and the rest of the group never publishes.
          let pending = [...new Set(keys)];
          const toDst = (staged: string) => staged.startsWith("content-staging/")
            ? `content-files/${staged.slice("content-staging/".length)}`
            : staged;
          for (let run = 0; pending.length > 0; run++) {
            const before = pending.length;
            const slice = pending.slice(0, 14);
            const dstToStaged = new Map(slice.map((k) => [toDst(k), k]));
            const res = await adminApi.publishStaged(slice, { deferManifest: true });
            for (const dst of res.published) publishedCategories.add(dst.replace(/^content-files\//, "").split("/")[0]);
            groupPublished += res.published.length;
            groupFailed += Array.isArray(res.failedKeys) ? res.failedKeys.length : (res.failed ?? 0);
            groupRemaining = pending.length;
            const finished = new Set<string>();
            for (const dst of res.published) {
              const staged = dstToStaged.get(dst);
              if (staged) finished.add(staged);
            }
            for (const k of res.failedKeys ?? []) finished.add(k);
            for (const k of res.skippedKeys ?? []) finished.add(k);
            pending = pending.filter((k) => !finished.has(k));
            groupRemaining = pending.length;
            if (pending.length === 0) break;
            if (pending.length >= before) break;
          }
          // accumulated in finally below
          // Refused keys stay selected and surface via the failure toast below;
          // only budget-truncated groups deselect with a "partly published"
          // message. A group is green only when nothing failed and nothing
          // remains staged.
          if (groupFailed === 0 && groupRemaining > 0) {
            truncated += 1;
          } else if (groupFailed === 0 && groupPublished > 0) {
            okDirs.add(groups[i].dir);
          }
        } catch {} finally { published += groupPublished; }
      }
      setProgress({ kind: "publish", done: i + 1, total: groups.length, currentDir: groups[i + 1]?.dir });
    }
    if (published > 0) {
      for (const cat of publishedCategories) {
        try {
          let guard = 0;
          for (;;) {
            const regen = await adminApi.regenerateManifest(cat);
            const status = (regen as { details?: Record<string, { status?: string }> })?.details?.[cat]?.status;
            if (status !== "partial" || ++guard >= 24) break;
          }
        } catch { /* stale manifest surfaces on next publish */ }
      }
      toast({ title: t("admin.toast.publishedStaged", { n: String(published) }) });
    }
    if (truncated > 0) {
      toast({
        title: t("admin.studio.publishStagedTruncatedGroups", { n: String(truncated) }),
        description: t("admin.studio.publishStagedTruncatedGroupsDesc"),
        variant: "destructive",
      });
    }
    if (okDirs.size < groups.length - truncated) {
      toast({ title: t("admin.toast.publishStagedFailed", { error: String(groups.length - truncated - okDirs.size) }), variant: "destructive" });
    }
    setSelectedStaged((prev) => {
      const keep = new Set(prev);
      okDirs.forEach((d) => keep.delete(d));
      return keep;
    });
    setPreview((p) => (p?.kind === "stagedGroup" && okDirs.has(p.group.dir) ? null : p));
    loadStaged();
    setProgress(null);
  }

  async function discardMany(dirs: string[]) {
    const groups = groupsForDirs(dirs);
    if (groups.length === 0 || groups.every((g) => g.keys.length === 0)) return;
    haptic("warning");
    setProgress({ kind: "discard", done: 0, total: groups.length, currentDir: groups[0].dir });
    let deleted = 0;
    const okDirs = new Set<string>();
    for (let i = 0; i < groups.length; i++) {
      const keys = groups[i].keys.map((k) => k.key);
      let groupDeleted = 0;
      if (keys.length > 0) {
        try {
          // Deletes are head-of-list too — send only what is still pending.
          let pending = [...new Set(keys)];
          for (let run = 0; pending.length > 0; run++) {
            const res = await adminApi.discardStaged(pending.slice(0, 40));
            const n = Math.min(res.deleted, pending.length);
            groupDeleted += n;
            pending = pending.slice(n);
            if (pending.length === 0 || res.deleted === 0) break;
          }
          if (pending.length === 0 && groupDeleted > 0) okDirs.add(groups[i].dir);
        } catch {} finally { deleted += groupDeleted; }
      }
      setProgress({ kind: "discard", done: i + 1, total: groups.length, currentDir: groups[i + 1]?.dir });
    }
    if (deleted > 0) toast({ title: t("admin.toast.discardedStaged", { n: String(deleted) }) });
    if (okDirs.size < groups.length) {
      toast({ title: t("admin.toast.discardStagedFailed", { error: String(groups.length - okDirs.size) }), variant: "destructive" });
    }
    setSelectedStaged((prev) => {
      const keep = new Set(prev);
      okDirs.forEach((d) => keep.delete(d));
      return keep;
    });
    setPreview((p) => (p?.kind === "stagedGroup" && okDirs.has(p.group.dir) ? null : p));
    loadStaged();
    setProgress(null);
  }

  // ── Selection helpers ───────────────────────────────────────────────────

  const allPendingSelected = items.length > 0 && items.every((i) => selectedPending.has(i.id));
  const allStagedSelected = stagedGroups.length > 0 && stagedGroups.every((g) => selectedStaged.has(g.dir));

  function togglePending(id: string) {
    setSelectedPending((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id); else n.add(id);
      return n;
    });
  }

  function toggleStaged(dir: string) {
    setSelectedStaged((prev) => {
      const n = new Set(prev);
      if (n.has(dir)) n.delete(dir); else n.add(dir);
      return n;
    });
  }

  function toggleAllPending(checked: boolean | "indeterminate") {
    setSelectedPending(checked ? new Set(items.map((i) => i.id)) : new Set());
  }

  function toggleAllStaged(checked: boolean | "indeterminate") {
    setSelectedStaged(checked ? new Set(stagedGroups.map((g) => g.dir)) : new Set());
  }

  function previewGroup(group: StagedGroup) {
    setPreview({ kind: "stagedGroup", group, fileKey: group.keys[0]?.key ?? "" });
  }

  /** Below lg the preview column sits under a list that can be a hundred rows
   *  tall, so a tap scrolled the reviewer past everything to see it. On
   *  phones it becomes a dismissible sheet instead. */
  function openPreview(target: ReviewPreviewTarget) {
    haptic("selection");
    if (typeof window !== "undefined" && window.innerWidth >= 1024) setPreview(target);
    else setMobilePreview(target);
  }

  // Deferred gate — after every hook so hook order never changes between
  // the prompt and the queue renders.
  useAutoPrime(() => setPrimed(true));
  if (!primed || failed) {
    return (
      <OptInBlock
        icon={ClipboardList}
        title={t("admin.review.title")}
        busy={loading || stagedLoading}
        failed={primed}
        onAction={() => {
          if (!primed) { setPrimed(true); return; }
          void load();
          loadStaged();
        }}
      />
    );
  }

  // Stale-while-revalidate: the full spinner shows until BOTH first
  // payloads land. Gating on the pending list alone flashes the half-built
  // queue (staged section spinner) for one frame before the empty state
  // when both lists come back empty. Reloads (staged publish/discard
  // refresh the staged list, actions patch items locally) keep the
  // committed rows mounted instead of blanking the whole queue on every
  // fetch — the gate only bites while both lists are still empty.
  if ((loading || stagedLoading) && items.length === 0 && stagedGroups.length === 0) {
    return <LoadingState label={t("common.loading")} />;
  }

  // A failed load is not an all-clear. `failed` was set by the pending-queue
  // loader and never read, so an unreachable Worker rendered "Nothing to
  // review: all clear." on the queue that decides whether content ships.
  if (failed && items.length === 0 && stagedGroups.length === 0) {
    return <LoadFailedState onRetry={load} />;
  }

  const empty = items.length === 0 && !stagedLoading && stagedGroups.length === 0;
  if (empty) {
    return (
      <EmptyState
        icon={ClipboardList}
        title={t("admin.review.empty")}
        description={t("admin.review.emptyDesc")}
      />
    );
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
      <div className="min-w-0 space-y-5">
        {/* Batch progress — sequential batches report real per-item
            completion, so the bar advances as each Worker write lands. */}
        {progress && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-xl border border-primary/30 bg-primary/5 p-3.5 flex items-center gap-3"
          >
            <Loader2 className="size-4 animate-spin text-primary shrink-0" />
            <div className="flex-1 min-w-0">
              <div className="text-xs font-medium">{t(PROGRESS_LABEL[progress.kind])}</div>
              <div className="mt-1.5 h-1.5 w-full rounded-full bg-muted overflow-hidden">
                <div
                  className="h-full rounded-full bg-primary transition-[color,background-color,border-color,box-shadow,transform] duration-200"
                  style={{ width: `${(progress.done / Math.max(1, progress.total)) * 100}%` }}
                />
              </div>
            </div>
            <span className="text-xs text-muted-foreground font-mono tabular-nums shrink-0">
              {progress.done}/{progress.total}
            </span>
          </div>
        )}

        {/* Pending content_object submissions */}
        {items.length > 0 && (
          <section className="space-y-3">
            <SectionHeading icon={ClipboardList}>{t("admin.review.pendingTitle")}</SectionHeading>

            <div className="flex flex-wrap items-center gap-2">
              <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                <Checkbox
                  checked={allPendingSelected}
                  onCheckedChange={toggleAllPending}
                  aria-label={t("admin.review.selectAll")}
                />
                {t("admin.review.selectAll")}
              </label>
              <span className="text-xs text-muted-foreground">
                {t("admin.review.selectedCount", { n: String(selectedPending.size) })}
              </span>
              <Button
                size="sm"
                variant="ghost"
                className="min-h-11 text-xs text-muted-foreground sm:min-h-8"
                aria-pressed={sortNewest}
                onClick={() => { haptic("selection"); setSortNewest((v) => !v); }}
                title={sortNewest ? t("admin.review.sortNewest") : t("admin.review.sortOldest")}
              >
                <ArrowUpDown className="me-1.5 size-3" />
                {sortNewest ? t("admin.review.sortNewest") : t("admin.review.sortOldest")}
              </Button>
              <div className="ms-auto flex flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  className="bg-success-soft text-success border border-success/30 hover:bg-success-soft/70 active:bg-success-soft"
                  disabled={busy || selectedPending.size === 0}
                  onClick={() => approveMany([...selectedPending])}
                >
                  <CheckCircle2 className="me-1.5 size-3.5" />
                  {t("admin.review.approveSelected")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  className="text-destructive border-destructive/30 hover:bg-destructive-soft hover:text-destructive active:bg-destructive-soft/80"
                  disabled={busy || selectedPending.size === 0}
                  onClick={() => setRejectTargets([...selectedPending])}
                >
                  <XCircle className="me-1.5 size-3.5" />
                  {t("admin.review.rejectSelected")}
                </Button>
                <span className="mx-1 h-4 w-px bg-border" aria-hidden />
                <Button
                  size="sm"
                  className="bg-success-soft text-success border border-success/30 hover:bg-success-soft/70 active:bg-success-soft"
                  disabled={busy || items.length === 0}
                  onClick={() => { haptic("selection"); setApproveAllConfirm(true); }}
                >
                  <CheckCircle2 className="me-1.5 size-3.5" />
                  {t("admin.review.approveAll")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  className="text-destructive border-destructive/30 hover:bg-destructive-soft hover:text-destructive active:bg-destructive-soft/80"
                  disabled={busy || items.length === 0}
                  onClick={() => setRejectTargets(items.map((i) => i.id))}
                >
                  <XCircle className="me-1.5 size-3.5" />
                  {t("admin.review.rejectAll")}
                </Button>
              </div>
            </div>

            {sortedItems.map((item, i) => {
              const active = preview?.kind === "pending" && preview.item.id === item.id;
              // Keyboard focus ring — the j/k triage cursor, distinct from
              // `active` (the mouse-driven preview selection).
              const focused = i === Math.min(focusIdx, sortedItems.length - 1);
              // Stagger only the first paint: replaying the cascade on every
              // list change (approve/remove re-renders) is motion noise, and
              // on long queues it visibly ripples on each action.
              const firstPaint = !paintedRef.current;
              // Age badge — stale submissions surface their wait so reviewers
              // triage the oldest first (list already defaults oldest-first).
              const submittedTs = item.submitted_at ?? item.updated_at ?? 0;
              const waitDays = submittedTs > 0 ? Math.floor((Date.now() - submittedTs) / 86400000) : 0;
              const inFlight =
                (progress?.kind === "approve" || progress?.kind === "reject") &&
                (progress.currentIds?.includes(item.id) ?? progress.currentId === item.id);
              return (
                <Motion.div
                  key={item.id}
                  initial={firstPaint ? { opacity: 0, y: 8 } : false}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ ...MOTION_TRANSITION.quick, delay: firstPaint ? Math.min(i * 0.04, 0.24) : 0 }}
                  className={cn(
                    "rounded-xl border bg-card p-4 flex flex-col items-start gap-3 transition-colors sm:flex-row",
                    active ? "border-primary/40 ring-1 ring-primary/20" : "border-border",
                    focused && "outline outline-2 outline-offset-2 outline-primary/40",
                  )}
                >
                  <Checkbox
                    className="mt-0.5"
                    checked={selectedPending.has(item.id)}
                    onCheckedChange={() => togglePending(item.id)}
                    aria-label={t("admin.review.selectOne", { title: item.title ?? item.id })}
                  />

                  {/* Meta — click to preview */}
                  <button
                    type="button"
                    onClick={() => openPreview({ kind: "pending", item })}
                    className="min-w-0 flex-1 text-start"
                    aria-label={t("admin.review.previewItem", { title: item.title ?? item.id })}
                  >
                    <div className="break-words text-sm font-semibold" title={item.title ?? undefined}>
                      {item.title ?? <span className="italic text-muted-foreground">{t("admin.review.untitled")}</span>}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <span className="rounded-xs bg-muted px-1.5 py-0.5 font-mono">{item.content_type}</span>
                      {item.creator_username && (
                        <span>{t("admin.review.submittedBy", { name: `@${item.creator_username}` })}</span>
                      )}
                      {item.submitted_at && (
                        <span>{t("admin.review.submittedAt", { date: new Date(item.submitted_at).toLocaleDateString(dateLocale(lang)) })}</span>
                      )}
                      {waitDays >= 1 && (
                        <span className={cn(
                          "rounded-full border px-1.5 py-px text-2xs font-medium tabular-nums",
                          waitDays >= 7
                            ? "border-warning/30 bg-warning-soft text-warning"
                            : "border-border bg-muted text-muted-foreground",
                        )}>
                          {t("admin.review.waitingDays", { n: String(waitDays) })}
                        </span>
                      )}
                    </div>
                  </button>

                  {/* Actions */}
                  <div className="flex w-full basis-full flex-wrap items-center justify-start gap-1.5 sm:w-auto sm:shrink-0 sm:basis-auto sm:justify-end">
                    <Button variant="outline" size="sm" onClick={() => router.push(`/admin/content?id=${encodeURIComponent(item.id)}`)}>
                      <Pencil className="me-1.5 size-3.5" />
                      {t("admin.review.openEditor")}
                    </Button>
                    <Button variant="outline" size="sm" onClick={() => router.push(`/admin/review?id=${encodeURIComponent(item.id)}`)}>
                      {t("admin.review.diff")}
                    </Button>
                    {["quiz", "bank", "written", "mixed"].includes(item.content_type) && (
                      <Button variant="outline" size="sm" onClick={() => { haptic("selection"); setStudentPreview(item); }}
                        title={t("admin.preview.button")} aria-label={t("admin.preview.button")}>
                        <Eye className="me-1.5 size-3.5" />
                        {t("admin.preview.button")}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      className="bg-success-soft text-success border border-success/30 hover:bg-success-soft/70 active:bg-success-soft"
                      disabled={busy}
                      onClick={() => approveMany([item.id])}
                    >
                      {inFlight && progress?.kind === "approve" ? (
                        <Loader2 className="me-1.5 size-3.5 animate-spin" />
                      ) : (
                        <CheckCircle2 className="me-1.5 size-3.5" />
                      )}
                      {t("admin.review.approve")}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="text-destructive border-destructive/30 hover:bg-destructive-soft hover:text-destructive active:bg-destructive-soft/80"
                      disabled={busy}
                      onClick={() => setRejectTargets([item.id])}
                    >
                      {inFlight && progress?.kind === "reject" ? (
                        <Loader2 className="me-1.5 size-3.5 animate-spin" />
                      ) : (
                        <XCircle className="me-1.5 size-3.5" />
                      )}
                      {t("admin.review.reject")}
                    </Button>
                  </div>
                </Motion.div>
              );
            })}
          </section>
        )}

        {/* Staged uploads (content-staging/ workflow). Hidden entirely when
            nothing is staged: the section used to occupy half the page with
            an "empty" explainer on every instance that stages nothing, which
            read as work outstanding. It appears the moment a file is
            uploaded into content-staging/. */}
        {(stagedLoading || stagedGroups.length > 0 || stagedFailed) && (
        <section className="space-y-3">
          <SectionHeading icon={UploadCloud}>{t("admin.review.stagedTitle")}</SectionHeading>
          {stagedFailed && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/30 bg-destructive-soft p-3">
              <p className="text-xs text-destructive">{t("admin.review.stagedLoadFailed")}</p>
              <Button variant="outline" size="sm" onClick={() => { haptic("light"); loadStaged(); }}>
                {t("common.retry")}
              </Button>
            </div>
          )}
          {/* First paint gates on the page-level spinner above; afterwards the
              committed groups stay mounted under refreshes instead of flashing
              a spinner on every background reload. */}
          {stagedLoading && stagedGroups.length === 0 ? (
            <LoadingState size="sm" />
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                  <Checkbox
                    checked={allStagedSelected}
                    onCheckedChange={toggleAllStaged}
                    aria-label={t("admin.review.selectAll")}
                  />
                  {t("admin.review.selectAll")}
                </label>
                <span className="text-xs text-muted-foreground">
                  {t("admin.review.selectedCount", { n: String(selectedStaged.size) })}
                </span>
                <div className="ms-auto flex flex-wrap items-center gap-1.5">
                  <Button
                    size="sm"
                    className="bg-success-soft text-success border border-success/30 hover:bg-success-soft/70 active:bg-success-soft"
                    disabled={busy || selectedStaged.size === 0}
                    onClick={() => confirmStaged("publish", [...selectedStaged])}
                  >
                    <CheckCircle2 className="me-1.5 size-3.5" />
                    {t("admin.review.publishSelected")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="text-destructive border-destructive/30 hover:bg-destructive-soft hover:text-destructive active:bg-destructive-soft/80"
                    disabled={busy || selectedStaged.size === 0}
                    onClick={() => confirmStaged("discard", [...selectedStaged])}
                  >
                    <XCircle className="me-1.5 size-3.5" />
                    {t("admin.review.discardSelected")}
                  </Button>
                  <span className="mx-1 h-4 w-px bg-border" aria-hidden />
                  <Button
                    size="sm"
                    className="bg-success-soft text-success border border-success/30 hover:bg-success-soft/70 active:bg-success-soft"
                    disabled={busy || stagedGroups.length === 0}
                    onClick={() => confirmStaged("publish", stagedGroups.map((g) => g.dir))}
                  >
                    <CheckCircle2 className="me-1.5 size-3.5" />
                    {t("admin.review.publishAll")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="text-destructive border-destructive/30 hover:bg-destructive-soft hover:text-destructive active:bg-destructive-soft/80"
                    disabled={busy || stagedGroups.length === 0}
                    onClick={() => confirmStaged("discard", stagedGroups.map((g) => g.dir))}
                  >
                    <XCircle className="me-1.5 size-3.5" />
                    {t("admin.review.discardAll")}
                  </Button>
                </div>
              </div>

              {stagedGroups.map((group, i) => {
                const active = preview?.kind === "stagedGroup" && preview.group.dir === group.dir;
                return (
                  <Motion.div
                    key={group.dir}
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ ...MOTION_TRANSITION.quick, delay: Math.min(i * 0.04, 0.24) }}
                    className={cn(
                      "rounded-xl border bg-card p-4 flex flex-col items-start gap-3 transition-colors sm:flex-row",
                      active ? "border-primary/40 ring-1 ring-primary/20" : "border-border",
                    )}
                  >
                    <Checkbox
                      className="mt-0.5"
                      checked={selectedStaged.has(group.dir)}
                      onCheckedChange={() => toggleStaged(group.dir)}
                      aria-label={`${t("admin.review.selectAll")} ${group.dir}`}
                    />

                    {/* Meta — click to preview */}
                    <button
                      type="button"
                      onClick={() => previewGroup(group)}
                      className="min-w-0 flex-1 text-start"
                    >
                      <div className="flex items-center gap-2">
                        <FolderOpen className="size-4 text-muted-foreground shrink-0" />
                        <span className="min-w-0 break-all font-mono text-sm font-semibold" title={group.dir || undefined}>
                          {group.dir || t("admin.review.stagedRoot")}
                        </span>
                      </div>
                      <div className="mt-1 text-xs text-muted-foreground">
                        {group.keys.length > 0 && (
                          <span className="flex flex-wrap gap-1.5">
                            {group.keys.slice(0, 4).map((f) => (
                              <span key={f.key} className="rounded-xs bg-muted px-1.5 py-0.5 font-mono">
                                {f.key.split("/").pop()}
                              </span>
                            ))}
                            {group.keys.length > 4 && <span>+{group.keys.length - 4}</span>}
                          </span>
                        )}
                      </div>
                      <div className="mt-1 text-xs text-muted-foreground">
                        {t("admin.review.stagedFilesCount", { n: String(group.keys.length), size: formatSize(group.totalBytes) })}
                      </div>
                    </button>

                    <div className="flex w-full basis-full flex-wrap items-center justify-start gap-1.5 sm:w-auto sm:shrink-0 sm:basis-auto sm:justify-end">
                      <Button
                        size="sm"
                        className="bg-success-soft text-success border border-success/30 hover:bg-success-soft/70 active:bg-success-soft"
                        disabled={busy}
                        onClick={() => confirmStaged("publish", [group.dir])}
                      >
                        {progress?.kind === "publish" && progress.currentDir === group.dir ? (
                          <Loader2 className="me-1.5 size-3.5 animate-spin" />
                        ) : (
                          <CheckCircle2 className="me-1.5 size-3.5" />
                        )}
                        {t("admin.review.publish")}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        className="text-destructive border-destructive/30 hover:bg-destructive-soft hover:text-destructive active:bg-destructive-soft/80"
                        disabled={busy}
                        onClick={() => confirmStaged("discard", [group.dir])}
                      >
                        {progress?.kind === "discard" && progress.currentDir === group.dir ? (
                          <Loader2 className="me-1.5 size-3.5 animate-spin" />
                        ) : (
                          <XCircle className="me-1.5 size-3.5" />
                        )}
                        {t("admin.review.discard")}
                      </Button>
                    </div>
                  </Motion.div>
                );
              })}
            </div>
          )}
        </section>
        )}
      </div>

      {/* Preview panel — inline beside the queue from lg up; below that the
          same component renders inside a sheet (see mobilePreview). */}
      <div className="hidden lg:block min-w-0">
        <div className="lg:sticky lg:top-6">
          <ReviewPreview
            target={preview}
            onSelectFile={(group, key) => setPreview({ kind: "stagedGroup", group, fileKey: key })}
          />
        </div>
      </div>

      <Sheet open={mobilePreview !== null} onOpenChange={(o) => { if (!o) setMobilePreview(null); }}>
        <SheetContent side="bottom" className="h-[85vh] max-h-[92dvh] p-0 flex flex-col">
          <SheetHeader className="sr-only">
            <SheetTitle>{t("admin.review.preview")}</SheetTitle>
          </SheetHeader>
          <div className="min-h-0 flex-1 overflow-y-auto osler-scroll-y safe-pb">
            <ReviewPreview
              target={mobilePreview}
              onSelectFile={(group, key) => setMobilePreview({ kind: "stagedGroup", group, fileKey: key })}
            />
          </div>
        </SheetContent>
      </Sheet>

      {/* Student view of the pending submission, before approval. */}
      <StudentPreviewDialog
        open={studentPreview !== null}
        onOpenChange={(o) => { if (!o) setStudentPreview(null); }}
        itemId={studentPreview?.id ?? null}
        title={studentPreview?.title}
        engine={studentPreview?.content_type}
        lang={studentPreview?.language}
        packPath={studentPreview?.target_path}
      />

      {/* Approve-all confirmation — publishing the whole queue is the
          consequential bulk act here, so it confirms like reject-all. */}
      <AlertDialog open={approveAllConfirm} onOpenChange={(o) => { if (!o && !busy) setApproveAllConfirm(false); }}>
        <AlertDialogContent className="p-4 sm:p-6">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("admin.review.confirmApproveAllTitle", { n: String(items.length) })}</AlertDialogTitle>
            <AlertDialogDescription>{t("admin.review.confirmApproveAllBody")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy || items.length === 0}
              onClick={() => { setApproveAllConfirm(false); void approveMany(items.map((i) => i.id)); }}
            >
              {t("admin.review.approveAll")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {/* Bulk reject reason dialog */}
      <AlertDialog open={rejectTargets !== null} onOpenChange={(o) => { if (!o) setRejectTargets(null); }}>
        <AlertDialogContent className="p-4 sm:p-6">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("admin.review.confirmBulkReject", { n: String(rejectTargets?.length ?? 0) })}
            </AlertDialogTitle>
            <AlertDialogDescription>{t("admin.review.reason")}</AlertDialogDescription>
          </AlertDialogHeader>
          <Label htmlFor="reject-reason" className="sr-only">
            {t("admin.review.reason")}
          </Label>
          <Textarea
            id="reject-reason"
            aria-label={t("admin.review.reason")}
            placeholder={t("admin.review.reasonPlaceholder")}
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            className="mt-2 min-h-[80px]"
          />
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => rejectTargets && rejectMany(rejectTargets, rejectReason)}
              disabled={busy}
              className={buttonVariants({ variant: "destructive" })}
            >
              {t("admin.review.confirmReject")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {/* Staged publish/discard confirmation dialog */}
      <AlertDialog open={stagedConfirm !== null} onOpenChange={(o) => { if (!o && !busy) setStagedConfirm(null); }}>
        <AlertDialogContent className="p-4 sm:p-6">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {stagedConfirm?.kind === "discard"
                ? t("admin.review.confirmStagedDiscardTitle")
                : t("admin.review.confirmStagedPublishTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {stagedConfirm?.kind === "discard"
                ? t("admin.review.confirmStagedDiscardBody", { files: String(stagedConfirm?.files ?? 0), folders: String(stagedConfirm?.dirs.length ?? 0) })
                : t("admin.review.confirmStagedPublishBody", { files: String(stagedConfirm?.files ?? 0), folders: String(stagedConfirm?.dirs.length ?? 0) })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (!stagedConfirm) return;
                const { kind, dirs } = stagedConfirm;
                setStagedConfirm(null);
                if (kind === "publish") void publishMany(dirs);
                else void discardMany(dirs);
              }}
              disabled={busy}
              className={stagedConfirm?.kind === "discard" ? buttonVariants({ variant: "destructive" }) : undefined}
            >
              {stagedConfirm?.kind === "discard" ? t("admin.review.confirmDiscardAction") : t("admin.review.confirmPublishAction")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

