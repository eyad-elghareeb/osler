"use client";

/**
 * Blocks panel — the one-click house-standard §5 split.
 *
 * Lives inside `ChaptersEditor` so the block list and any hand-authored
 * chapters are edited in one place. The rule it enforces: >20 items ⇒
 * sequential `Block N` chapters; ≤20 ⇒ no chapters at all.
 */

import * as React from "react";
import { Layers, Scissors, Undo2 } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import {
  BLOCK_SIZE,
  countPoolItems,
  blockPreview,
  isBlockChapters,
  withBlockChapters,
  withoutBlockChapters,
} from "./blocks";

/** Sizes offered in the picker. 20 is the house default and pre-selected. */
const SIZES = [10, BLOCK_SIZE, 50] as const;

export function BlocksPanel({
  pack,
  onChange,
  readOnly,
}: {
  pack: any;
  onChange: (next: any) => void;
  readOnly?: boolean;
}) {
  const { t } = useI18n();
  const { toast } = useToast();
  const [size, setSize] = React.useState<number>(BLOCK_SIZE);

  const total = React.useMemo(() => countPoolItems(pack), [pack]);
  const chapters = Array.isArray(pack?.chapters) ? pack.chapters : [];
  const { count, last } = React.useMemo(() => blockPreview(pack, size), [pack, size]);
  // Running the split on an already-split pack is a no-op, so the button stays
  // available and simply reports "already blocked" instead of a silent no-op.
  const alreadySplit = count === chapters.length && isBlockChapters(chapters);
  const canSplit = total > size && !alreadySplit;

  function apply() {
    const result = withBlockChapters(pack, size);
    if (!result.chapters.length || result.pack === pack) {
      toast({ title: t("admin.structured.blocksNotNeeded", { size: String(size) }) });
      return;
    }
    onChange(result.pack);
    haptic("success");
    toast({ title: t("admin.structured.blocksApplied", { count: String(result.chapters.length) }) });
  }

  function remove() {
    const result = withoutBlockChapters(pack);
    if (!result.removed) return;
    onChange(result.pack);
    haptic("light");
    toast({ title: t("admin.structured.blocksRemoved") });
  }

  const status = isBlockChapters(chapters)
    ? (last === 1
        ? t("admin.structured.blocksPreview", { count: String(count), last: String(last) })
        : t("admin.structured.blocksPreviewPlural", { count: String(count), last: String(last) }))
    : chapters.length > 0
      ? t("admin.structured.blocksCustom", { count: String(chapters.length) })
      : t("admin.structured.blocksNone");

  return (
    <div
      className={cn(
        "rounded-xl border bg-primary-soft/40 p-3 space-y-2.5",
        // The panel is the one place in the editor where a *derivative*
        // action (restructure the whole pack) sits above the per-item list.
        // A primary-tinted edge makes it findable without competing with the
        // Block rows below it.
        "border-primary/20 shadow-e1",
        !canSplit && !isBlockChapters(chapters) && "opacity-80",
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-primary">
          <Layers className="size-3.5" />
          {t("admin.structured.blocks")}
        </span>
        <span className="text-[11px] text-muted-foreground">{status}</span>
        {!readOnly && (
          <div className="ms-auto flex items-center gap-1.5">
            <Select value={String(size)} onValueChange={(v) => setSize(Number(v))}>
              <SelectTrigger size="sm" className="h-7 w-[7.5rem] text-xs" aria-label={t("admin.structured.blocksSize")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SIZES.map((n) => (
                  <SelectItem key={n} value={String(n)} className="text-xs">
                    {n}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {isBlockChapters(chapters) ? (
              <Button size="xs" variant="ghost" onClick={remove}>
                <Undo2 className="size-3 me-1" />
                {t("admin.structured.blocksRemove")}
              </Button>
            ) : (
              <Button size="xs" variant="outline" onClick={apply} disabled={!canSplit}>
                <Scissors className="size-3 me-1" />
                {t("admin.structured.blocksApply", { size: String(size) })}
              </Button>
            )}
          </div>
        )}
      </div>

      <p className="text-[11px] leading-relaxed text-muted-foreground">
        {chapters.length > 0 && !isBlockChapters(chapters)
          ? t("admin.structured.blocksFromChapters")
          : t("admin.structured.blocksHint")}
      </p>

      {!readOnly && total > 0 && total <= size && (
        <p className="text-[11px] text-muted-foreground/80">
          {t("admin.structured.blocksNotNeeded", { size: String(size) })}
        </p>
      )}
    </div>
  );
}
