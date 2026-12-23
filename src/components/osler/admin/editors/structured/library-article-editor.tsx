"use client";

import * as React from "react";
import { AlignLeft } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import {
  StructuredEditorProps,
  MilkdownEditor,
  ArticleMetaForm,
  cleanMetaDraft,
  metaDraftFrom,
  type ArticleMetaDraft,
} from "./shared";

/**
 * Structured content editors — full React port of
 * tauri-admin/frontend/views/content-editor.js.
 *
 * Text articles only (markdown / HTML). Binary artifacts (EPUB/PDF) are
 * owned by ArtifactEditor: the book file stays in storage, the reader
 * streams from a blob URL, and only the sidecar metadata is editable — so
 * this editor never sees archive bytes and can never freeze on them.
 */

export function splitFrontmatter(md: string): { fields: Record<string, unknown>; body: string } {
  const lines = md.split("\n");
  if (lines[0]?.trim() !== "---") return { fields: {}, body: md };
  let end = 1;
  while (end < lines.length && lines[end]?.trim() !== "---") end++;
  if (end >= lines.length) return { fields: {}, body: md };
  const fields: Record<string, unknown> = {};
  let lastKey = "";
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    const kv = line.match(/^(\w+):\s*(.*)$/);
    if (kv) {
      lastKey = kv[1];
      fields[lastKey] = kv[2].trim();
    } else if (lastKey && /^\s+-\s+/.test(line)) {
      if (!Array.isArray(fields[lastKey])) fields[lastKey] = [];
      (fields[lastKey] as unknown[]).push(line.replace(/^\s+-\s+/, "").trim());
    }
  }
  return { fields, body: lines.slice(end + 1).join("\n").trim() };
}

export function LibraryArticleEditor({ value, onChange, readOnly, r2KeyBase, rawR2Key, meta }: StructuredEditorProps) {
  const { t } = useI18n();

  // Detect content type from value
  const rawValue = typeof value === "string" ? value : (value?.body ?? "");
  const detectedType = typeof value === "object" && value?.contentType
    ? value.contentType
    : rawValue.startsWith("<") && !rawValue.startsWith("---")
    ? "html"
    : "md";

  const [contentType, setContentType] = React.useState<"md" | "html">(detectedType === "html" ? "html" : "md");

  // Store content type in the value object so content-editor.tsx can read it
  const currentBody = typeof value === "string" ? rawValue : (value?.body ?? "");

  // Markdown articles keep their metadata OUT of the editable surface: the
  // frontmatter block is parsed off and shown as form fields instead, merged
  // with the sidecar `.meta.json` (sidecar wins per-field).
  const fmSplit = React.useMemo(() => splitFrontmatter(rawValue), [rawValue]);
  const [metaDraft, setMetaDraft] = React.useState<ArticleMetaDraft>(() =>
    metaDraftFrom(splitFrontmatter(rawValue).fields, meta),
  );
  // Re-seed when the parent loads a different article's sidecar (the identity
  // of `meta` changes on every load; keystrokes never change it).
  React.useEffect(() => {
    setMetaDraft(metaDraftFrom(fmSplit.fields, meta));
  }, [meta]);

  function emit(nextBody: string) {
    onChange({ body: nextBody, contentType: "md", meta: cleanMetaDraft(metaDraft) });
  }

  /** Patch one metadata field and re-emit with the current displayed body. */
  function patchMeta(patch: Partial<ArticleMetaDraft>) {
    const next = { ...metaDraft, ...patch };
    setMetaDraft(next);
    onChange({ body: fmSplit.body, contentType: "md", meta: cleanMetaDraft(next) });
  }

  function update(next: string, ct: "md" | "html") {
    if (ct === "md") {
      emit(next);
      return;
    }
    if (typeof value === "string") {
      onChange({ body: next, contentType: ct });
    } else {
      onChange({ ...value, body: next, contentType: ct });
    }
  }

  const words = contentType === "md" && fmSplit.body.trim()
    ? fmSplit.body.trim().split(/\s+/).length : 0;
  const chars = fmSplit.body.length;
  const lines = fmSplit.body.split("\n").length;

  return (
    <div className="space-y-2 h-full flex flex-col">
      {/* Content type selector */}
      <div className="flex items-center gap-2 text-xs">
        <span className="text-muted-foreground font-medium uppercase tracking-wider">{t("admin.content.editor.articleType")}:</span>
        {(["md", "html"] as const).map((ct) => (
          <button
            key={ct}
            type="button"
            onClick={() => {
              haptic("selection");
              setContentType(ct);
              if (ct === "md" && typeof value === "object" && value?.body) {
                update(value.body, "md");
              } else if (ct === "html") {
                // The starter document declares the language and direction the
                // reader applies, so an Arabic article does not open left-to-right.
                const dir = metaDraft.lang === "ar" ? "rtl" : "ltr";
                update(
                  currentBody
                    || `<!DOCTYPE html>\n<html lang="${metaDraft.lang}" dir="${dir}">\n<head><title>Article</title></head>\n<body>\n\n</body>\n</html>`,
                  "html"
                );
              }
            }}
            disabled={readOnly}
            className={cn(
              "px-2.5 py-1 rounded-md text-xs font-medium transition-colors border",
              contentType === ct
                ? "bg-primary/10 text-primary-bright border-primary/30"
                : "text-muted-foreground border-border hover:text-foreground hover:bg-muted/60"
            )}
          >
            {ct === "md" ? ".md" : ".html"}
          </button>
        ))}
      </div>

      {/* Metadata panel — markdown articles only. Edits persist through the
          same Save flow as the body, into the `.meta.json` sidecar. */}
      {contentType === "md" && (
        <ArticleMetaForm
          draft={metaDraft}
          onPatch={patchMeta}
          readOnly={readOnly}
          defaultOpen={metaDraft.title === "" || !rawValue.includes("title:")}
        />
      )}

      {contentType === "html" ? (
        <div className="flex-1 flex flex-col">
          <div className="flex items-center gap-2 text-xs text-muted-foreground mb-1">
            <span>{chars} chars</span>
            <span>·</span>
            <span>{lines} lines</span>
          </div>
          <textarea aria-label={t("admin.content.editor.htmlLabel")}
            value={currentBody}
            onChange={(e) => update(e.target.value, "html")}
            readOnly={readOnly}
            className="flex-1 w-full min-h-[400px] p-4 font-mono text-sm bg-background border border-border rounded-xl resize-none focus:outline-none"
            placeholder="<!DOCTYPE html>\n<html>\n<head><title>Article</title></head>\n<body>\n\n</body>\n</html>"
            spellCheck={false}
          />
        </div>
      ) : (
        <>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <AlignLeft className="size-3.5" />
            <span>{t("admin.content.editor.wordCount", { n: words })}</span>
            <span>·</span>
            <span>{t("admin.content.editor.charCount", { n: chars })}</span>
            <span>·</span>
            <span>{t("admin.content.editor.lineCount", { n: lines })}</span>
          </div>
          <MilkdownEditor
            value={fmSplit.body}
            onChange={(next) => update(next, "md")}
            readOnly={readOnly}
            r2KeyBase={r2KeyBase}
            rawR2Key={rawR2Key}
            placeholder={t("editor.placeholder.article")}
            className="flex-1 min-h-0"
            // Article editor is a long-form writing context — enable mermaid
            // diagrams and the persistent top formatting bar.
            enableMermaid
            enableEmbeds
            enableTopBar
            showCounters
          />
        </>
      )}
    </div>
  );
}
