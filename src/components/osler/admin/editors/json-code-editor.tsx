"use client";

import * as React from "react";
import { CheckCircle2, XCircle, AlignLeft } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

// ── JSON code editor ───────────────────────────────────────────────────────
//
// A lightweight code-style textarea with inline JSON validation and one-click
// formatting. Avoids pulling in a heavyweight editor like Monaco — this is
// plenty for editing content JSON in the admin panel.
//
// Validation is debounced for large bodies: JSON.parse on every keystroke of
// a 1MB file stalls the main thread, so big values re-validate ~300ms after
// typing pauses instead.

/** Bodies above this size get debounced validation. */
const LARGE_BODY = 150_000;

interface JsonCodeEditorProps {
  value: string;
  onChange: (next: string) => void;
  readOnly?: boolean;
  className?: string;
  placeholder?: string;
}

export function JsonCodeEditor({
  value,
  onChange,
  readOnly,
  className,
  placeholder = "{}",
}: JsonCodeEditorProps) {
  const { t } = useI18n();
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!value.trim()) {
      setError(null);
      return;
    }
    const run = () => {
      try {
        JSON.parse(value);
        setError((prev) => (prev === null ? prev : null));
      } catch (err) {
        const msg = String(err).replace(/^SyntaxError:\s*/, "");
        setError((prev) => (prev === msg ? prev : msg));
      }
    };
    if (value.length <= LARGE_BODY) {
      run();
      return;
    }
    const id = setTimeout(run, 300);
    return () => clearTimeout(id);
  }, [value]);

  function format() {
    try {
      const parsed = JSON.parse(value);
      onChange(JSON.stringify(parsed, null, 2));
    } catch (err) {
      // Surface the error in the status bar
      setError(String(err).replace(/^SyntaxError:\s*/, ""));
    }
  }

  const lines = React.useMemo(() => value.split("\n").length, [value]);
  const chars = value.length;

  return (
    <div className={cn("flex h-full flex-col", className)}>
      {/* Toolbar */}
      <div className="shrink-0 flex items-center gap-2 px-3 py-1.5 border-b border-border bg-muted/30">
        <AlignLeft className="size-3.5 text-muted-foreground" />
        <span className="text-2xs text-muted-foreground font-mono">
          {t("admin.json.lines", { n: String(lines) })} · {t("admin.json.chars", { n: String(chars) })}
        </span>
        <div className="ms-auto flex items-center gap-2">
          {error ? (
            <span className="flex items-center gap-1 text-2xs text-destructive">
              <XCircle className="size-3.5" />
              <span className="truncate max-w-xs">{error}</span>
            </span>
          ) : (
            <span className="flex items-center gap-1 text-2xs text-success">
              <CheckCircle2 className="size-3.5" />
              {t("admin.content.editor.valid")}
            </span>
          )}
          {!readOnly && (
            <Button size="sm" variant="ghost" onClick={format} className="h-7 text-xs">
              {t("admin.content.editor.formatJson")}
            </Button>
          )}
        </div>
      </div>

      {/* Textarea */}
      <textarea aria-label={placeholder ?? t("admin.content.editor.jsonLabel")}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        readOnly={readOnly}
        spellCheck={false}
        placeholder={placeholder}
        className={cn(
          "admin-code-textarea flex-1 w-full p-3 outline-none",
          error && "border-s-2 border-s-destructive",
        )}
      />
    </div>
  );
}
