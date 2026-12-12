"use client";

/**
 * Category + folder, instead of a raw R2 prefix.
 *
 * The Verify and Copy dialogs used to ask for a `content-files/<category>/…`
 * prefix. That put three ideas in one text box that an instance admin has no
 * reason to hold: what object storage is called, that a folder is a "prefix",
 * and that categories are directory segments. Two of the three failure modes
 * were typos in exactly those parts — and the resulting message ("Prefix must
 * start with content-files/") is unanswerable without knowing the convention.
 *
 * A category dropdown plus a plain folder path removes all three: the category
 * cannot be mistyped, the `content-files/` prefix is constructed rather than
 * asked for, and the field reads as the thing the operator is actually thinking
 * about ("which folder?").
 *
 * The dialogs stay prefilled from the folder on screen, so the common case is
 * still one click.
 */

import * as React from "react";
import { FolderOpen } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { CONTENT_CATEGORIES, buildPrefix, parseContentPrefix, type ContentCategory } from "./folder-prefix";

/** Category -> the i18n key for its display name. */
const CATEGORY_LABEL_KEY: Record<ContentCategory, string> = {
  library: "admin.studio.categoryLibrary",
  pdf: "admin.studio.categoryPdf",
  qbank: "admin.studio.categoryQbank",
  flashcard: "admin.studio.categoryFlashcard",
  osce: "admin.studio.categoryOsce",
  videos: "admin.studio.categoryVideos",
};

/** Split a full prefix into the fields, for prefilling. Returns null when the
 *  prefix is not something this control can represent (a bare category root,
 *  an unrecognised category) so the caller can leave the fields untouched. */
export function splitPrefix(prefix: string | undefined): { category: ContentCategory; folder: string } | null {
  if (!prefix) return null;
  const parsed = parseContentPrefix(prefix);
  if (!parsed.ok) return null;
  return { category: parsed.value.category, folder: parsed.value.folder };
}

/**
 * Field state for a category + folder pair.
 *
 * `prefix` is the normalized `content-files/…` value the API takes, or null
 * while the typed folder is not yet valid. `error` is an i18n key, or null.
 */
export function useFolderFields(initial?: { category: ContentCategory; folder: string }) {
  const [category, setCategory] = React.useState<ContentCategory>(initial?.category ?? "qbank");
  const [folder, setFolder] = React.useState(initial?.folder ?? "");
  // A single validation verdict, derived: the caller never has to keep a
  // hand-rolled copy of the rules in step with the parser.
  const parsed = parseContentPrefix(buildPrefix(category, folder));
  const trimmed = folder.trim().replace(/^\/+|\/+$/g, "");
  const error =
    folder.includes("..") || folder.includes("\\")
      ? "admin.studio.folder.error.invalid"
      : !parsed.ok
        ? `admin.studio.folder.error.${parsed.error}`
        : null;
  return {
    category,
    folder,
    setCategory,
    setFolder,
    prefix: parsed.ok ? parsed.value.prefix : null,
    /** True once there is enough to act on. A bare category root is allowed for
     *  Verify (a whole-category count is useful) but not for Copy. */
    error,
    isValid: !error,
  };
}

export function CategoryFolderFields({
  category,
  folder,
  onCategoryChange,
  onFolderChange,
  error,
  disabled,
  idPrefix = "folder",
}: {
  category: ContentCategory;
  folder: string;
  onCategoryChange: (c: ContentCategory) => void;
  onFolderChange: (v: string) => void;
  error?: string | null;
  disabled?: boolean;
  idPrefix?: string;
}) {
  const { t } = useI18n();
  return (
    <div className="grid gap-3 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)]">
      <div className="space-y-1.5">
        <Label
          htmlFor={`${idPrefix}-category`}
          className="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
        >
          {t("admin.studio.folder.category")}
        </Label>
        <Select
          value={category}
          onValueChange={(v) => onCategoryChange(v as ContentCategory)}
          disabled={disabled}
        >
          <SelectTrigger id={`${idPrefix}-category`} aria-label={t("admin.studio.folder.category")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {CONTENT_CATEGORIES.map((c) => (
              <SelectItem key={c} value={c}>
                {t(CATEGORY_LABEL_KEY[c] as never)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-1.5">
        <Label
          htmlFor={`${idPrefix}-name`}
          className="text-xs font-semibold uppercase tracking-wider text-muted-foreground"
        >
          {t("admin.studio.folder.name")}
        </Label>
        <div className="relative">
          <FolderOpen
            className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            id={`${idPrefix}-name`}
            value={folder}
            onChange={(e) => onFolderChange(e.target.value)}
            placeholder={t("admin.studio.folder.placeholder")}
            spellCheck={false}
            autoComplete="off"
            disabled={disabled}
            aria-invalid={!!error}
            className="ps-8 font-[var(--font-code)] text-xs"
          />
        </div>
        {error && <p className="text-xs text-destructive">{t(error as never)}</p>}
      </div>
    </div>
  );
}
