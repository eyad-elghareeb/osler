"use client";

/**
 * Review weight, set by an admin for a folder and for the exams inside it.
 *
 * Two levels, one rule: the exam's own number wins, an exam with none inherits
 * the folder's, and neither set is off. The control shows that rule rather than
 * asking an admin to remember it - the folder row carries the picker, and every
 * exam row shows either its own number or "inherits 40", so the order is
 * predictable without applying anything first.
 *
 * Presets, not a text box: off, then the four rates measured in the December
 * content analysis (15, 40, 72, 80), each labelled by how often a subject comes
 * up and shown with its number. A hand-typed value stays available and is
 * clamped to 0-100, because the presets are a default path and not a cage.
 *
 * Nothing here writes on its own: the caller supplies `onSaveFolder` and
 * `onSaveExam`, and nothing is saved until an admin presses one of them.
 */

import * as React from "react";
import { useI18n } from "@/components/osler/i18n-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  REVIEW_WEIGHT_PRESETS,
  clampReviewWeight,
  planFolderWeight,
  resolveReviewWeight,
  type WeightablePack,
} from "@/lib/osler/review-weights";

export interface ReviewWeightControlProps {
  /** Folder path from the category root, with trailing slash. */
  folderPath: string;
  folderWeight?: number;
  packs: readonly WeightablePack[];
  canEdit: boolean;
  /** Persist the folder's own weight (0 = off, which removes the file's key). */
  onSaveFolder: (weight: number) => Promise<void> | void;
  /** Persist one exam's own weight (0 = inherit the folder again). */
  onSaveExam: (uid: string, weight: number) => Promise<void> | void;
}

export function ReviewWeightControl({
  folderPath,
  folderWeight,
  packs,
  canEdit,
  onSaveFolder,
  onSaveExam,
}: ReviewWeightControlProps) {
  const { t } = useI18n();
  const [busy, setBusy] = React.useState<string | null>(null);
  const [custom, setCustom] = React.useState("");
  const [note, setNote] = React.useState<string | null>(null);

  const current = clampReviewWeight(folderWeight);
  const plan = React.useMemo(
    () => planFolderWeight({ folder: folderPath, packs: [...packs], currentWeights: [], mixed: false }, current),
    [folderPath, packs, current],
  );

  const run = async (key: string, work: () => Promise<void> | void) => {
    setBusy(key);
    setNote(null);
    try {
      await work();
      setNote(t("admin.content.weights.saved"));
    } catch (e) {
      setNote(String((e as Error)?.message ?? e).slice(0, 160));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-3">
      <div className="space-y-1">
        <p className="text-sm font-medium">{t("admin.content.weights.title")}</p>
        <p className="text-xs text-muted-foreground">{t("admin.content.weights.hint")}</p>
      </div>

      <p className="text-xs text-muted-foreground">
        {typeof folderWeight === "number"
          ? t("admin.content.weights.current").replace("{weight}", String(current))
          : t("admin.content.weights.none")}
      </p>

      <div className="flex flex-wrap items-center gap-1.5">
        {REVIEW_WEIGHT_PRESETS.map((preset) => {
          const selected = current === preset.weight;
          return (
            <button
              key={preset.id}
              type="button"
              disabled={!canEdit || busy !== null}
              aria-pressed={selected}
              onClick={() => run(`preset:${preset.id}`, () => onSaveFolder(preset.weight))}
              className={cn(
                "rounded-md border px-2 py-1 text-xs transition-colors",
                selected ? "border-primary bg-primary/10 text-foreground" : "border-border text-muted-foreground hover:bg-muted",
                (!canEdit || busy !== null) && "opacity-60",
              )}
            >
              {t(preset.labelKey as Parameters<typeof t>[0])}
              <span className="ms-1.5 font-mono tabular-nums">{preset.weight}</span>
            </button>
          );
        })}
      </div>

      <div className="flex items-center gap-2">
        <Input
          type="number"
          min={0}
          max={100}
          step={1}
          inputMode="numeric"
          value={custom}
          disabled={!canEdit || busy !== null}
          onChange={(e) => setCustom(e.target.value)}
          placeholder={t("admin.content.weights.customPlaceholder")}
          aria-label={t("admin.content.weights.custom")}
          className="h-7 w-20 text-xs"
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!canEdit || busy !== null || custom.trim() === ""}
          onClick={() => run("custom", () => onSaveFolder(clampReviewWeight(custom)))}
        >
          {t("admin.content.weights.apply")}
        </Button>
        {plan.length > 0 && (
          <span className="text-xs text-muted-foreground">
            {t("admin.content.weights.willChange").replace("{count}", String(plan.length))}
          </span>
        )}
      </div>

      <div className="space-y-1">
        {packs.map((pack) => {
          const own = clampReviewWeight(pack.reviewWeight);
          const effective = resolveReviewWeight(own, current);
          return (
            <div key={pack.uid} className="flex items-center justify-between gap-2 text-xs">
              <span className="truncate">{pack.title}</span>
              <span className="flex shrink-0 items-center gap-1.5">
                <span className="font-mono tabular-nums">{effective > 0 ? effective : "—"}</span>
                {own === 0 && current > 0 && (
                  <span className="rounded-xs bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                    {t("admin.content.weights.inherits").replace("{weight}", String(current))}
                  </span>
                )}
                {own > 0 && (
                  <button
                    type="button"
                    disabled={!canEdit || busy !== null}
                    onClick={() => run(`clear:${pack.uid}`, () => onSaveExam(pack.uid, 0))}
                    className="rounded-xs px-1 text-2xs text-muted-foreground underline hover:text-foreground"
                  >
                    {t("admin.content.weights.clear")}
                  </button>
                )}
              </span>
            </div>
          );
        })}
      </div>

      {note && <p className="text-xs text-muted-foreground">{note}</p>}
    </div>
  );
}
