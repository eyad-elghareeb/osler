"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, CheckCircle2, XCircle } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { LoadingState } from "@/components/osler/ui-primitives";
import { LoadFailedState } from "@/components/osler/admin/load-failed-state";
import { adminApi, errText, type ContentObject } from "@/components/osler/admin/admin-api";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";

function tryFormat(raw: string | null): string {
  if (!raw) return "";
  try { return JSON.stringify(JSON.parse(raw), null, 2); } catch { return raw; }
}

/** Very simple line-diff: returns array of { line, type: 'same'|'added'|'removed' } */
function lineDiff(left: string, right: string) {
  const lLines = left.split("\n");
  const rLines = right.split("\n");
  const maxLen = Math.max(lLines.length, rLines.length);
  const result: { left: string; right: string; changed: boolean }[] = [];
  for (let i = 0; i < maxLen; i++) {
    const l = lLines[i] ?? "";
    const r = rLines[i] ?? "";
    result.push({ left: l, right: r, changed: l !== r });
  }
  return result;
}

interface ContentDiffProps {
  id: string;
}

export function ContentDiff({ id }: ContentDiffProps) {
  const { t } = useI18n();
  const { toast } = useToast();
  const router = useRouter();
  const [obj, setObj] = useState<ContentObject | null>(null);
  const [diff, setDiff] = useState<{ pending: string | null; published: string | null } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    Promise.all([adminApi.getContent(id), adminApi.getDiff(id)])
      .then(([content, d]) => { setObj(content); setDiff(d); })
      .catch((e: any) => {
        setError(e?.message ?? null);
        toast({ title: t("admin.toast.failedLoadDiff"), variant: "destructive" });
      })
      .finally(() => setLoading(false));
  }, [id, t, toast]);

  useEffect(() => { load(); }, [load]);

  async function approve() {
    haptic("success");
    setBusy(true);
    try {
      // Preserve the pack's existing student-facing location on re-approval,
      // exactly as the batch review queue does — otherwise a moved/legacy pack
      // gets republished to a derived slug at the category root.
      const pubKey = obj?.published_r2_key;
      const targetPath = pubKey
        ? pubKey.replace(/^content-files\//, "").split("/").slice(1).join("/") || undefined
        : undefined;
      await adminApi.approveContent(id, targetPath);
      toast({ title: t("admin.review.approve") });
      router.push("/admin/review");
    } catch (err) {
      toast({ title: t("admin.toast.approveFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setBusy(false);
    }
  }

  async function reject() {
    haptic("warning");
    setBusy(true);
    try {
      await adminApi.rejectContent(id, reason);
      toast({ title: t("admin.review.reject") });
      router.push("/admin/review");
    } catch (err) {
      toast({ title: t("admin.toast.rejectFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setBusy(false);
      setRejectOpen(false);
    }
  }

  if (loading) return <LoadingState label={t("common.loading")} />;
  if (!obj || !diff) {
    return (
      <div className="osler-page">
        <div className="osler-page__inner--wide">
          <LoadFailedState onRetry={load} backHref="/admin/review" detail={error} />
        </div>
      </div>
    );
  }

  const pendingFormatted   = tryFormat(diff.pending);
  const publishedFormatted = tryFormat(diff.published);
  const rows = lineDiff(publishedFormatted, pendingFormatted);

  return (
    <div className="flex h-full flex-col">
      {/* Top bar. Inset is the shell header's job — a safe-pt here
          double-pads under the WCO env alias and crushes this fixed-height
          bar's content row. */}
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border bg-card/60 px-3 sm:px-4 backdrop-blur-md">
        <Button
          variant="ghost"
          size="iconSm"
          onClick={() => {
            // Deep links (email, ticket shortcut) may have no admin history —
            // back() would eject out of the admin entirely. Fall back to the
            // review queue when there's nowhere to go back to.
            if (typeof window !== "undefined" && window.history.length > 1) router.back();
            else router.push("/admin/review");
          }}
          aria-label={t("common.back")}
          title={t("common.back")}
        >
          <ArrowLeft className="size-4 rtl-flip-x" />
        </Button>
        <div className="flex-1 min-w-0">
          <span className="block break-words text-sm font-semibold" title={obj.title ?? undefined}>{obj.title ?? t("admin.content.untitled")}</span>
          {obj.creator_username && (
            <span className="text-xs text-muted-foreground">
              {t("admin.review.submittedBy", { name: `@${obj.creator_username}` })}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <Button
            size="sm"
            className="border border-success/30 bg-success-soft text-success hover:bg-success-soft/70 active:bg-success-soft/95"
            onClick={approve}
            disabled={busy}
            aria-label={t("admin.review.approve")}
            title={t("admin.review.approve")}
          >
            <CheckCircle2 className="size-3.5 sm:me-1.5" />
            <span className="hidden sm:inline">{t("admin.review.approve")}</span>
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="border-destructive/30 text-destructive hover:bg-destructive-soft active:bg-destructive-soft/80 hover:text-destructive"
            onClick={() => setRejectOpen(true)}
            disabled={busy}
            aria-label={t("admin.review.reject")}
            title={t("admin.review.reject")}
          >
            <XCircle className="size-3.5 sm:me-1.5" />
            <span className="hidden sm:inline">{t("admin.review.reject")}</span>
          </Button>
        </div>
      </div>

      {/* Diff pane */}
      <div className="flex flex-1 overflow-hidden flex-col md:flex-row divide-y md:divide-y-0 md:divide-x divide-border">
        {/* Left — published */}
        <div className="flex-1 flex flex-col overflow-hidden min-h-[200px] md:min-h-0">
          <div className="px-4 py-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground bg-muted/30 border-b border-border">
            {diff.published ? t("admin.review.diff.published") : t("admin.review.diff.nopublished")}
          </div>
          <div className="flex-1 overflow-auto osler-scroll-y">
            <DiffColumn lines={rows.map((r) => ({ line: r.left, changed: r.changed }))} side="left" />
          </div>
        </div>

        {/* Right — pending */}
        <div className="flex-1 flex flex-col overflow-hidden min-h-[200px] md:min-h-0">
          <div className="px-4 py-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground bg-muted/30 border-b border-border">
            {t("admin.review.diff.pending")}
          </div>
          <div className="flex-1 overflow-auto osler-scroll-y">
            <DiffColumn lines={rows.map((r) => ({ line: r.right, changed: r.changed }))} side="right" />
          </div>
        </div>
      </div>

      {/* Reject dialog */}
      <AlertDialog open={rejectOpen} onOpenChange={(o) => { if (!o) setRejectOpen(false); }}>
        <AlertDialogContent className="p-4 sm:p-6">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("admin.review.confirmReject")}</AlertDialogTitle>
            <AlertDialogDescription>{t("admin.review.reason")}</AlertDialogDescription>
          </AlertDialogHeader>
          <Textarea aria-label={t("admin.review.reasonPlaceholder")}
            id="reject-reason"
            placeholder={t("admin.review.reasonPlaceholder")}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className="mt-2 min-h-[80px]"
          />
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={reject}
              disabled={busy}
              className={buttonVariants({ variant: "destructive" })}
            >
              {t("admin.review.confirmReject")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function DiffColumn({ lines, side }: { lines: { line: string; changed: boolean }[]; side: "left" | "right" }) {
  return (
    <div className="font-mono text-[12px] leading-5 p-4 h-full" role="list" aria-label={side}>
      {lines.map((l, i) => (
        <div
          key={i}
          role="listitem"
          aria-label={l.changed ? (side === "left" ? "removed" : "added") : undefined}
          className={cn(
            "px-1 flex gap-1.5",
            l.changed && side === "left"  && "bg-destructive/15 text-destructive",
            l.changed && side === "right" && "bg-success/15 text-success",
          )}
        >
          {/* Text marker as well as color: status is not conveyed by hue alone. */}
          <span aria-hidden className="w-3 shrink-0 select-none opacity-70">
            {l.changed ? (side === "left" ? "−" : "+") : ""}
          </span>
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">{l.line || " "}</span>
        </div>
      ))}
    </div>
  );
}
