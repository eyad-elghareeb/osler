"use client";

import * as React from "react";
import { AlertTriangle, FilePlus, FolderOpen, X } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { formatSize } from "./types";
import {
  buildUploadTree,
  type DuplicateDecision,
  type ResolvedUploadEntry,
  type UploadTreeNode,
} from "./upload-plan";

export interface FolderUploadPreviewItem extends ResolvedUploadEntry {
  name: string;
  size: number;
  hidden?: boolean;
  invalidJson?: boolean;
}

interface FolderUploadPreviewProps {
  items: FolderUploadPreviewItem[];
  disabled?: boolean;
  onPathChange: (id: string, path: string) => void;
  onIncludeChange: (id: string, include: boolean) => void;
  onDecisionChange: (id: string, decision: DuplicateDecision) => void;
  onRemove: (id: string) => void;
  onApplyDecisionToAll: (decision: DuplicateDecision) => void;
}

export function FolderUploadPreview({
  items,
  disabled,
  onPathChange,
  onIncludeChange,
  onDecisionChange,
  onRemove,
  onApplyDecisionToAll,
}: FolderUploadPreviewProps) {
  const { t } = useI18n();
  const tree = React.useMemo(() => buildUploadTree(items), [items]);
  const byId = React.useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
  const unresolved = items.filter((item) => item.blocked === "duplicate-undecided").length;
  const invalid = items.filter((item) => item.blocked === "invalid-path").length;
  const saving = items.filter((item) => item.save).length;

  const renderNode = (node: UploadTreeNode, depth: number): React.ReactNode => (
    <div key={node.path || "root"} className="min-w-0">
      {node.path && (
        <div
          className="flex min-w-0 items-center gap-1.5 py-1 text-xs font-medium text-muted-foreground"
          style={{ paddingInlineStart: `${depth * 14}px` }}
        >
          <FolderOpen className="size-3.5 shrink-0" />
          <span className="truncate" dir="ltr">{node.name}</span>
        </div>
      )}
      {node.entryIds.map((id) => {
        const item = byId.get(id);
        if (!item) return null;
        return (
          <div
            key={id}
            className={cn(
              "mb-1 min-w-0 rounded-md border border-border bg-card/60 px-2 py-1.5",
              !item.include && "opacity-55",
              item.blocked && "border-warning/50",
            )}
            style={{ marginInlineStart: `${depth * 14}px` }}
          >
            <div className="flex min-w-0 items-center gap-2">
              <input
                type="checkbox"
                checked={item.include}
                disabled={disabled}
                onChange={(event) => onIncludeChange(id, event.target.checked)}
                aria-label={t("admin.content.upload.preview.include", { name: item.name })}
                className="size-4 shrink-0 accent-primary"
              />
              <FilePlus className="size-3.5 shrink-0 text-muted-foreground" />
              <Input
                value={item.path}
                disabled={disabled || !item.include}
                onChange={(event) => onPathChange(id, event.target.value)}
                aria-label={t("admin.content.upload.preview.path", { name: item.name })}
                dir="ltr"
                className="h-8 min-w-0 flex-1 font-mono text-xs"
              />
              <span className="hidden shrink-0 text-2xs tabular-nums text-muted-foreground sm:inline">
                {formatSize(item.size)}
              </span>
              <Button
                size="iconSm"
                variant="ghost"
                disabled={disabled}
                onClick={() => onRemove(id)}
                className="shrink-0 text-muted-foreground hover:text-destructive"
                aria-label={t("common.remove")}
                title={t("common.remove")}
              >
                <X className="size-3.5" />
              </Button>
            </div>
            {item.duplicate && item.include && (
              <div className="mt-1.5 flex flex-wrap items-center gap-2 ps-6">
                <span className="inline-flex items-center gap-1 text-2xs font-medium text-warning">
                  <AlertTriangle className="size-3.5" />
                  {t(`admin.content.upload.preview.duplicate.${item.duplicate}` as never)}
                </span>
                <Select
                  value={item.decision ?? ""}
                  disabled={disabled}
                  onValueChange={(value) => onDecisionChange(id, value as DuplicateDecision)}
                >
                  <SelectTrigger
                    className="h-8 w-44 text-xs"
                    aria-label={t("admin.content.upload.preview.decision", { name: item.name })}
                  >
                    <SelectValue placeholder={t("admin.content.upload.preview.choose")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="replace">{t("admin.content.upload.preview.replace")}</SelectItem>
                    <SelectItem value="skip">{t("admin.content.upload.preview.skip")}</SelectItem>
                    <SelectItem value="keep-both">{t("admin.content.upload.preview.keepBoth")}</SelectItem>
                  </SelectContent>
                </Select>
                {item.decision === "keep-both" && item.finalPath && (
                  <span className="min-w-0 truncate font-mono text-2xs text-muted-foreground" dir="ltr">
                    {item.finalPath}
                  </span>
                )}
              </div>
            )}
            {(item.hidden || item.invalidJson) && (
              <p className="mt-1 ps-6 text-2xs text-warning">
                {t(item.invalidJson ? "admin.content.upload.preview.invalidJson" : "admin.content.upload.preview.hidden")}
              </p>
            )}
            {item.blocked === "invalid-path" && (
              <p className="mt-1 ps-6 text-2xs text-destructive">
                {t("admin.content.upload.preview.invalidPath")}
              </p>
            )}
            {item.blocked === "final-path-collision" && (
              <p className="mt-1 ps-6 text-2xs text-destructive">
                {t("admin.content.upload.preview.collision")}
              </p>
            )}
          </div>
        );
      })}
      {node.folders.map((folder) => renderNode(folder, depth + 1))}
    </div>
  );

  return (
    <section aria-label={t("admin.content.upload.preview.title")} className="min-w-0 space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
          {t("admin.content.upload.preview.title")}
        </p>
        <p className="text-2xs text-muted-foreground">
          {t("admin.content.upload.preview.summary", { n: saving, total: items.length })}
        </p>
      </div>
      {unresolved > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-2xs text-muted-foreground">{t("admin.content.upload.preview.applyAll")}</span>
          {(["replace", "skip", "keep-both"] as DuplicateDecision[]).map((decision) => (
            <Button key={decision} size="sm" variant="outline" disabled={disabled} onClick={() => onApplyDecisionToAll(decision)}>
              {t(decision === "keep-both" ? "admin.content.upload.preview.keepBoth" : `admin.content.upload.preview.${decision}` as never)}
            </Button>
          ))}
        </div>
      )}
      {(unresolved > 0 || invalid > 0) && (
        <p className="rounded-md border border-warning/40 bg-warning-soft px-2 py-1.5 text-xs text-foreground">
          {unresolved > 0
            ? t("admin.content.upload.preview.unresolved", { n: unresolved })
            : t("admin.content.upload.preview.invalidCount", { n: invalid })}
        </p>
      )}
      <div className="max-h-64 min-w-0 overflow-x-hidden overflow-y-auto rounded-lg border border-border bg-background/50 p-2 osler-scroll-y">
        {renderNode(tree, 0)}
      </div>
    </section>
  );
}
