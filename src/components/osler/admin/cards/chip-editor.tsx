"use client";

import * as React from "react";
import { ArrowDown, ArrowUp, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/components/osler/i18n-provider";
import type { CardChip } from "@/lib/osler/cards";
import { freshId } from "@/components/osler/admin/editors/item-clipboard";

interface ChipEditorProps {
  chips: CardChip[];
  onChange: (chips: CardChip[]) => void;
}

/**
 * The pill row under the headline.
 *
 * Chips are ordered (they read left to right), so each one can be moved -
 * with buttons, because the row is the keyboard and screen-reader path.
 */
export function ChipEditor({ chips, onChange }: ChipEditorProps) {
  const { t } = useI18n();
  const [draft, setDraft] = React.useState("");

  const update = (id: string, patch: Partial<CardChip>) =>
    onChange(chips.map((chip) => (chip.id === id ? { ...chip, ...patch } : chip)));

  const remove = (id: string) => onChange(chips.filter((chip) => chip.id !== id));

  const move = (index: number, delta: number) => {
    const next = [...chips];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);
  };

  const add = () => {
    const label = draft.trim();
    if (!label) return;
    onChange([...chips, { id: freshId("chip"), label }]);
    setDraft("");
  };

  return (
    <div className="space-y-2">
      {chips.map((chip, index) => (
        <div key={chip.id} className="flex items-center gap-1.5">
          {chip.accent && (
            <span
              className="size-4 shrink-0 rounded-full border border-border"
              style={{ backgroundColor: chip.accent }}
              aria-hidden
            />
          )}
          <Input
            value={chip.label}
            onChange={(event) => update(chip.id, { label: event.target.value })}
            aria-label={t("admin.cards.chips.label")}
            className="h-8 text-sm"
          />
          <Button
            type="button"
            variant="ghost"
            size="iconSm"
            onClick={() => move(index, -1)}
            disabled={index === 0}
            aria-label={t("admin.cards.chips.moveUp")}
          >
            <ArrowUp className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="iconSm"
            onClick={() => move(index, 1)}
            disabled={index === chips.length - 1}
            aria-label={t("admin.cards.chips.moveDown")}
          >
            <ArrowDown className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="iconSm"
            onClick={() => remove(chip.id)}
            aria-label={t("admin.cards.chips.remove")}
          >
            <X className="size-3.5" />
          </Button>
        </div>
      ))}

      <div className="flex items-center gap-1.5">
        <Input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              add();
            }
          }}
          placeholder={t("admin.cards.chips.placeholder")}
          aria-label={t("admin.cards.chips.add")}
          className="h-8 text-sm"
        />
        <Button type="button" variant="outline" size="iconSm" onClick={add} aria-label={t("admin.cards.chips.add")}>
          <Plus className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}
