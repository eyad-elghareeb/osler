/**
 * Facts about content bodies that do not need the editor to answer.
 *
 * Pure functions and constants lifted out of content-editor.tsx so the shell
 * and the type switch can share them without either owning the other. No state,
 * no JSX, nothing that could behave differently for having moved.
 */

import type { ContentType } from "@/components/osler/admin/admin-api";

/** True for artifact keys whose bytes must travel as data URIs, never text. */
export function isBinaryArtifactKey(key: string): boolean {
  const lower = key.toLowerCase();
  return lower.endsWith(".pdf") || lower.endsWith(".epub");
}

/** Draft bodies larger than this never materialize for preview - the one-time
 *  base64 decode alone would freeze the tab. Metadata stays editable. */
export const DRAFT_PREVIEW_MAX_BYTES = 40_000_000;

/** Explicit Replace uploads larger than this are refused before reading. */
export const ARTIFACT_REPLACE_MAX_BYTES = 100 * 1024 * 1024;

export const STATUS_COLOR: Record<string, string> = {
  draft: "text-muted-foreground",
  pending: "text-warning",
  published: "text-success",
  rejected: "text-destructive",
};

export function sidecarKeyForR2Key(r2Key: string): string {
  const slash = r2Key.lastIndexOf("/");
  const dir = slash >= 0 ? r2Key.slice(0, slash + 1) : "";
  const base = slash >= 0 ? r2Key.slice(slash + 1) : r2Key;
  const dot = base.lastIndexOf(".");
  return `${dir}${dot > 0 ? base.slice(0, dot) : base}.meta.json`;
}

export function isFormSupported(contentType: ContentType, parsed: any): boolean {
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
 *  Returns null for library articles (.md, .html, .pdf, .epub) - those can't be
 *  validated standalone; returning a truthy type here made the validator
 *  JSON.parse markdown and report bogus syntax errors. */
export function inferContentTypeFromR2Key(key: string, body: string): ContentType | null {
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
