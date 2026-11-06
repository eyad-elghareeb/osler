"use client";

/**
 * Study tracker — the Osler link picker. Reuses the global search index
 * (`@/lib/osler/search`) so every attachable article / pack / deck /
 * station / video is the same row the command palette shows. External URLs
 * attach through an input row. Selecting a result maps its payload to a
 * `TrackerLink` (kind + uid) so deep links stay first-party.
 */

import * as React from "react";
import { BookOpen, ExternalLink as ExternalIcon, GraduationCap, Layers, Link2, PlayCircle, Search, Stethoscope } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { LoadingState } from "@/components/osler/ui-primitives";
import { haptic } from "@/lib/osler/native";
import { loadConfig, type CurriculumCourse, type CurriculumLecture } from "@/lib/osler/config";
import { loadSearchIndex, searchAll, groupResults, SEARCH_GROUP_LABEL_KEY, type SearchKind, type SearchResult } from "@/lib/osler/search";
import { curriculumLinkToTracker, type TrackerLink } from "@/lib/osler/tracker";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

const PICKABLE: SearchKind[] = ["article", "qbank", "flashcard", "osce", "video"];

/** payload → TrackerLink (uid only; card unload renames carried by title). */
function resultToLink(result: SearchResult): TrackerLink | null {
  const p = result.payload;
  switch (p.type) {
    case "pack": {
      const kind = p.engine === "flashcard" ? "flashcard" : p.engine === "osce" ? "osce" : "qbank";
      return { kind, uid: p.uid, title: result.title };
    }
    case "video":
      return { kind: "video", uid: p.id, title: result.title };
    case "article":
      return { kind: "library", uid: p.file, title: result.title };
    default:
      return null;
  }
}

export interface LinkPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAttach: (link: TrackerLink) => void;
  /** Present = admin lectures can be attached as a link bundle (the whole
   *  lecture's links land on the item in one tap). */
  onAttachMany?: (links: TrackerLink[]) => void;
}

export function LinkPicker({ open, onOpenChange, onAttach, onAttachMany }: LinkPickerProps) {
  const { t } = useI18n();
  const [query, setQuery] = React.useState("");
  const [index, setIndex] = React.useState<SearchResult[] | null>(null);
  const [lectures, setLectures] = React.useState<Array<{ course: CurriculumCourse; lecture: CurriculumLecture }> | null>(null);

  React.useEffect(() => {
    if (!open || index) return;
    let alive = true;
    loadSearchIndex().then((all) => { if (alive) setIndex(all); });
    return () => { alive = false; };
  }, [open, index]);

  React.useEffect(() => {
    if (!open || !onAttachMany || lectures) return;
    let alive = true;
    void loadConfig().then((cfg) => {
      if (!alive) return;
      const rows: Array<{ course: CurriculumCourse; lecture: CurriculumLecture }> = [];
      for (const course of cfg.curriculum.courses) {
        for (const lecture of course.lectures) {
          if ((lecture.links?.length ?? 0) > 0) rows.push({ course, lecture });
        }
      }
      setLectures(rows);
    });
    return () => { alive = false; };
  }, [open, onAttachMany, lectures]);

  React.useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  const q = query.trim().toLowerCase();
  const lectureRows = React.useMemo(
    () =>
      lectures
        ? lectures.filter(({ course, lecture }) =>
            !q || lecture.name.toLowerCase().includes(q) || course.name.toLowerCase().includes(q))
        : [],
    [lectures, q],
  );

  const results = React.useMemo(() => {
    if (!index) return null;
    const filtered = index.filter((r) => PICKABLE.includes(r.kind));
    return query.trim() ? searchAll(filtered, query) : filtered.slice(0, 40);
  }, [index, query]);

  const grouped = React.useMemo(() => (results ? groupResults(results).filter((g) => PICKABLE.includes(g.kind)) : []), [results]);

  const attach = (link: TrackerLink) => {
    haptic("success");
    onAttach(link);
    onOpenChange(false);
  };

  const attachLecture = (course: CurriculumCourse, lecture: CurriculumLecture) => {
    if (!onAttachMany) return;
    haptic("success");
    onAttachMany((lecture.links ?? []).map(curriculumLinkToTracker));
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Link2 className="size-4 text-primary" />
            {t("studyTracker.picker.title")}
          </DialogTitle>
          <DialogDescription>{t("studyTracker.picker.desc")}</DialogDescription>
        </DialogHeader>

        <div className="relative">
          <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("studyTracker.picker.searchPlaceholder")}
            className="ps-9"
            autoFocus
            aria-label={t("studyTracker.picker.searchPlaceholder")}
          />
        </div>

        {!index && <LoadingState size="sm" label={t("studyTracker.picker.loading")} />}

        {index && lectureRows.length > 0 && (
          <section className="mb-2">
            <h4 className="mb-1 px-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              {t("studyTracker.picker.lecturesGroup")}
            </h4>
            <ul>
              {lectureRows.slice(0, 12).map(({ course, lecture }) => (
                <li key={`${course.id}-${lecture.id}`}>
                  <button
                    type="button"
                    onClick={() => attachLecture(course, lecture)}
                    className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-start transition-colors hover:bg-accent focus-visible:bg-accent"
                  >
                    <GraduationCap className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">{lecture.name}</span>
                    <span className="hidden truncate text-xs text-muted-foreground sm:block">{course.name}</span>
                    <span className="shrink-0 rounded-full bg-muted px-1.5 py-px text-[11px] text-muted-foreground">
                      {t("studyTracker.picker.lectureHint", { count: lecture.links?.length ?? 0 })}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {index && (
          <div className="max-h-[46dvh] overflow-y-auto overscroll-contain">
            {grouped.length === 0 && (
              <p className="py-8 text-center text-sm text-muted-foreground">{t("studyTracker.picker.noResults")}</p>
            )}
            {grouped.map((group) => (
              <section key={group.kind} className="mb-2">
                <h4 className="mb-1 px-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  {t(SEARCH_GROUP_LABEL_KEY[group.kind])}
                </h4>
                <ul>
                  {group.items.slice(0, 25).map((r) => {
                    const link = resultToLink(r);
                    if (!link) return null;
                    const Icon = PICK_ICON[link.kind];
                    return (
                      <li key={r.id}>
                        <button
                          type="button"
                          onClick={() => attach(link)}
                          className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-start transition-colors hover:bg-accent focus-visible:bg-accent"
                        >
                          <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                          <span className="min-w-0 flex-1 truncate text-sm font-medium">{r.title}</span>
                          {r.meta && <span className="hidden truncate text-xs text-muted-foreground sm:block">{r.meta}</span>}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** An always-present row for attaching a plain URL. */
export function ExternalLinkRow({ onAttach }: { onAttach: (link: TrackerLink) => void }) {
  const { t } = useI18n();
  const [url, setUrl] = React.useState("");
  const submit = () => {
    const clean = url.trim();
    if (!/^https?:\/\/\S+/.test(clean)) return;
    onAttach({ kind: "external", url: clean, title: hostnameOf(clean) });
    setUrl("");
  };
  return (
    <form
      onSubmit={(e) => { e.preventDefault(); submit(); }}
      className="flex items-center gap-2"
    >
      <ExternalIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <Input
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        placeholder={t("studyTracker.picker.externalPlaceholder")}
        className="h-8 text-xs"
        aria-label={t("studyTracker.picker.externalPlaceholder")}
      />
      <button
        type="submit"
        disabled={!url.trim()}
        className="shrink-0 rounded-md border border-border px-2 py-1 text-xs font-medium transition-colors hover:border-primary/40 disabled:opacity-40"
      >
        {t("studyTracker.picker.attach")}
      </button>
    </form>
  );
}

const PICK_ICON: Record<Exclude<TrackerLink["kind"], "external">, React.ComponentType<{ className?: string }>> = {
  qbank: Stethoscope,
  flashcard: Layers,
  osce: Stethoscope,
  video: PlayCircle,
  library: BookOpen,
};

function hostnameOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; }
}
