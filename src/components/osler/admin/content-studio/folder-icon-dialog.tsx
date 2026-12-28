"use client";

/**
 * Folder Icon picker — the one place an admin chooses the glyph a content
 * folder carries.
 *
 * The set is curated (see `@/lib/osler/folder-icons`): no uploads, no colour
 * picker, no per-folder SVG. A folder icon is a navigation landmark, and the
 * vocabulary has to stay small enough that "cardiology is the heart" holds
 * across an instance. An icon the set lacks is a change to the set, not a
 * sticker on one folder.
 *
 * The same vocabulary is what the MCP's `list_folder_icons` hands an agent,
 * so a choice made here and a choice made by an agent are the same kind of
 * value: a name from this list.
 */

import * as React from "react";
import { Folder, Search, X } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import {
  FOLDER_ICONS,
  FOLDER_ICON_COMPONENTS,
  FOLDER_ICON_GROUPS,
  type FolderIconGroup,
} from "@/lib/osler/folder-icons";

export interface FolderIconDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The folder being edited, for the dialog subtitle ("qbank/cardiology"). */
  folderPath: string;
  /** The folder's current icon name, if any. */
  current: string | null;
  /** Chosen name, or null for "no icon". */
  onSelect: (name: string | null) => void;
  /** True while the choice is being saved. */
  busy?: boolean;
}

export function FolderIconDialog({
  open,
  onOpenChange,
  folderPath,
  current,
  onSelect,
  busy,
}: FolderIconDialogProps) {
  const { t } = useI18n();
  const [query, setQuery] = React.useState("");

  // The query is a one-visit filter; reopening should show the whole set.
  React.useEffect(() => {
    if (open) setQuery("");
  }, [open]);

  const q = query.trim().toLowerCase();
  const label = (name: string) => t(`admin.studio.folderIcon.${name}` as any);
  const matches = (name: string) => !q || label(name).toLowerCase().includes(q) || name.includes(q);

  const choose = (name: string | null) => {
    haptic("selection");
    onSelect(name);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg gap-0 overflow-hidden p-0">
        <div className="border-b border-border px-4 py-3">
          <DialogTitle className="flex items-center gap-2 text-sm font-semibold">
            <Folder className="size-4 text-muted-foreground" />
            {t("admin.studio.folderIcon.title")}
          </DialogTitle>
          <p className="mt-1 truncate font-mono text-2xs text-muted-foreground" title={folderPath}>
            {folderPath || t("admin.studio.folderIcon.root")}
          </p>
        </div>

        <div className="flex items-center gap-2 border-b border-border px-4 py-2">
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
          <Input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("admin.studio.folderIcon.search")}
            aria-label={t("admin.studio.folderIcon.search")}
            className="h-8 border-0 bg-transparent px-0 text-xs shadow-none focus-visible:ring-0"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label={t("admin.studio.folderIcon.clearSearch")}
              className="rounded-xs p-0.5 text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>

        <div className="max-h-[min(60dvh,26rem)] overflow-y-auto osler-scroll px-4 py-3">
          <button
            type="button"
            onClick={() => choose(null)}
            disabled={busy}
            className={cn(
              "mb-3 flex w-full items-center gap-2.5 rounded-lg border px-3 py-2 text-start text-xs transition-colors",
              current === null
                ? "border-primary/50 bg-primary/5 text-foreground"
                : "border-border text-muted-foreground hover:border-primary/30 hover:text-foreground",
            )}
          >
            <Folder className="size-4 shrink-0" />
            {t("admin.studio.folderIcon.none")}
          </button>

          {FOLDER_ICON_GROUPS.map((group) => {
            const icons = FOLDER_ICONS.filter((icon) => icon.group === (group.id as FolderIconGroup) && matches(icon.name));
            if (icons.length === 0) return null;
            return (
              <section key={group.id} className="mb-4 last:mb-0">
                <h3 className="mb-1.5 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {t(group.labelKey as any)}
                </h3>
                <div className="grid grid-cols-7 gap-1 sm:grid-cols-8">
                  {icons.map((icon) => {
                    const Glyph = FOLDER_ICON_COMPONENTS[icon.name];
                    const selected = current === icon.name;
                    return (
                      <button
                        key={icon.name}
                        type="button"
                        onClick={() => choose(icon.name)}
                        disabled={busy}
                        title={label(icon.name)}
                        aria-label={label(icon.name)}
                        aria-pressed={selected}
                        className={cn(
                          "flex aspect-square items-center justify-center rounded-lg border transition-colors",
                          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                          selected
                            ? "border-primary/60 bg-primary/10 text-primary"
                            : "border-transparent text-foreground/80 hover:border-border hover:bg-muted/60 hover:text-foreground",
                        )}
                      >
                        {Glyph ? <Glyph className="size-4" /> : null}
                      </button>
                    );
                  })}
                </div>
              </section>
            );
          })}

          {FOLDER_ICONS.every((icon) => !matches(icon.name)) && (
            <p className="py-6 text-center text-xs text-muted-foreground">
              {t("admin.studio.folderIcon.noMatch")}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
