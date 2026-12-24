/**
 * The publish dialog: what will change, where it goes, and whether students
 * are told.
 *
 * The dialog owns none of the publish state - it renders the preview the caller
 * computed and calls back with the chosen path and mode, so publishing stays
 * one code path in the editor.
 */
"use client";

import * as React from "react";
import { Bell, BellOff, Eye, FilePenLine } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SegmentedControl } from "@/components/osler/ui-primitives";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import type { PublishPreview } from "@/lib/osler/publish-preview";

export function PublishDialog({
  open,
  onOpenChange,
  preview,
  previewLoading,
  targetPath,
  onTargetPathChange,
  suggestedPath,
  silent,
  onSilentChange,
  showResolveReport,
  resolveReport,
  onResolveReportChange,
  showPreview,
  onOpenPreview,
  onPublish,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  preview: PublishPreview | null;
  previewLoading: boolean;
  targetPath: string;
  onTargetPathChange: (value: string) => void;
  suggestedPath: string;
  silent: boolean;
  onSilentChange: (silent: boolean) => void;
  showResolveReport: boolean;
  resolveReport: boolean;
  onResolveReportChange: (value: boolean) => void;
  showPreview: boolean;
  onOpenPreview: () => void;
  onPublish: (targetPath: string | undefined, silent: boolean) => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg p-4 sm:p-6">
        <DialogContent className="sm:max-w-lg p-4 sm:p-6">
          <DialogHeader>
            <DialogTitle>{t("admin.content.publishDialogTitle")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            {/* Read-only change summary — the same diff the worker will apply */}
            <div className="rounded-xl border border-border bg-muted/20 p-3">
              <div className="flex items-center gap-2 text-sm font-medium">
                <FilePenLine className="size-4 shrink-0 text-primary" />
                {previewLoading
                  ? t("admin.content.previewLoading")
                  : preview
                    ? preview.firstPublish
                      ? t("admin.content.previewFirst")
                      : preview.changedCount === 0
                        ? t("admin.content.previewNoChanges")
                        : t("admin.content.previewChanged", { count: preview.changedCount })
                    : t("admin.content.previewUnavailable")}
              </div>
              {!!preview?.questions.length && (
                <ul className="mt-2 space-y-1">
                  {preview.questions.map((question) => (
                    <li key={question.qid} className="flex items-start gap-2 text-xs text-muted-foreground">
                      <span className="mt-1.5 size-1 shrink-0 rounded-full bg-warning" />
                      <span className="min-w-0 flex-1 truncate" dir="auto" title={question.stem}>{question.stem}</span>
                      {/* The site-wide number, labelled; the pack-local id
                          only when the content has no number yet. */}
                      <span className="shrink-0 font-mono text-2xs">
                        {question.siteQid ? t("admin.content.qidLabel", { n: question.siteQid }) : `#${question.qid}`}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {t("admin.content.publishDialogTargetPath")}
              </label>
              <Input aria-label={t("admin.content.publishDialogTargetPath")}
                value={targetPath}
                onChange={(e) => onTargetPathChange(e.target.value)}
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
                value={silent ? "silent" : "notify"}
                onChange={(value) => { haptic("selection"); onSilentChange(value === "silent"); }}
                options={[
                  { value: "notify", label: t("admin.content.publishModeNotify"), icon: Bell },
                  { value: "silent", label: t("admin.content.publishModeSilent"), icon: BellOff },
                ]}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {silent ? t("admin.content.publishSilentHint") : t("admin.content.publishNotifyHint")}
              </p>
            </div>

            {showResolveReport && (
              <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-border bg-muted/20 px-3 py-2.5 transition-colors hover:border-primary/40">
                <Checkbox aria-label={t("admin.content.resolveReport")}
                  checked={resolveReport}
                  onCheckedChange={(value) => { haptic("selection"); onResolveReportChange(value === true); }}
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
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            {showPreview && (
              <Button variant="outline" onClick={() => { haptic("selection"); onOpenPreview(); }}>
                <Eye className="size-3.5 me-1.5" />
                {t("admin.preview.button")}
              </Button>
            )}
            <Button
              onClick={() => {
                onOpenChange(false);
                void onPublish(targetPath.trim() || undefined, silent);
              }}
            >
              {silent
                ? <BellOff className="size-3.5 me-1.5" />
                : <Bell className="size-3.5 me-1.5" />}
              {silent ? t("admin.content.publishSilently") : t("admin.content.publishNotify")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </DialogContent>
    </Dialog>
  );
}
