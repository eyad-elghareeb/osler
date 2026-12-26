"use client";

/**
 * UWorld-style supporting exhibits rendered in the standard Osler quiz view.
 * Exhibits can be HTML/Markdown tables, documents, audio, video, images or an
 * iframe; several exhibits on one question appear behind a tab strip.
 */

import * as React from "react";
import { FileText, Table2, Image as ImageIcon, Video, Music2, Globe2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import type { Exhibit } from "@/lib/osler/types";
import { AUTHORED_FRAME_SANDBOX } from "@/lib/osler/frame-sandbox";
import { safeAuthoredUrl } from "@/lib/osler/safe-url";
import { MarkdownContent } from "./markdown-content";
import { ContentImageFigure } from "./shared";

const ICONS = {
  image: ImageIcon,
  html: FileText,
  table: Table2,
  document: FileText,
  audio: Music2,
  video: Video,
  iframe: Globe2,
};

export function ExhibitPanel({
  exhibits,
  category,
  path,
  className,
}: {
  exhibits?: Exhibit[];
  category: string;
  path: string;
  className?: string;
}) {
  const { t } = useI18n();
  const [active, setActive] = React.useState(0);
  React.useEffect(() => setActive(0), [exhibits]);
  if (!exhibits?.length) return null;

  const ex = exhibits[Math.min(active, exhibits.length - 1)];
  const Icon = ICONS[ex.type] ?? FileText;
  // Authored data, navigable sink: a stored javascript:/data:text/html
  // src (written before the validator's rule) renders as nothing here.
  const src = safeAuthoredUrl(ex.src) ?? "";
  const resolve = (img: unknown) => (Array.isArray(img) ? img : img != null ? [img] : []);

  return (
    <section className={cn("rounded-xl border border-border bg-card overflow-hidden mt-4", className)} aria-label={t("qbank.exhibit.title")}>
      {exhibits.length > 1 && (
        <div className="flex gap-1 overflow-x-auto border-b border-border bg-muted/40 px-2 osler-scroll-x">
          {exhibits.map((item, i) => (
            <button
              key={item.id}
              type="button"
              onClick={() => { haptic("selection"); setActive(i); }}
              className={cn(
                "flex shrink-0 items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2",
                i === active ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {React.createElement(ICONS[item.type] ?? FileText, { className: "size-3.5" })}
              {item.title || t("qbank.exhibit.number", { n: i + 1 })}
            </button>
          ))}
        </div>
      )}
      <div className="flex items-center gap-2 px-4 py-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        <Icon className="size-4" />
        {ex.title || t("qbank.exhibit.title")}
      </div>
      <div className="px-4 pb-4 osler-prose">
        {ex.type === "iframe" && src ? (
          <iframe
            src={src}
            title={ex.title || t("qbank.exhibit.title")}
            sandbox={AUTHORED_FRAME_SANDBOX}
            referrerPolicy="no-referrer"
            className="h-80 w-full rounded-lg border border-border"
          />
        ) : ex.type === "video" && src ? (
          <video controls src={src} className="max-h-[420px] w-full rounded-lg" />
        ) : ex.type === "audio" && src ? (
          <audio controls src={src} className="w-full" />
        ) : ex.type === "image" && src ? (
          <ContentImageFigure
            img={{ src }}
            category={category}
            path={path}
            className="mx-auto max-h-[420px] w-auto rounded-lg border border-border"
          />
        ) : (
          <>
            {ex.content && <MarkdownContent markdown={ex.content} category={category} packPath={path} highlights={[]} target="exhibit" />}
            {resolve(ex.images).map((img: any, i: number) => (
              <ContentImageFigure
                key={`${ex.id}-${i}`}
                img={typeof img === "string" ? { src: img } : img}
                category={category}
                path={path}
                className="mx-auto max-h-[420px] w-auto rounded-lg border border-border"
              />
            ))}
            {ex.type === "document" && src && (
              <a href={src} target="_blank" rel="noreferrer" className="text-primary underline">
                {t("qbank.exhibit.openDocument")}
              </a>
            )}
          </>
        )}
      </div>
    </section>
  );
}
