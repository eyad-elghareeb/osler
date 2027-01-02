"use client";

/**
 * Study tracker — the Osler link picker. Two modes over the same attach
 * action: Search reuses the global search index (`@/lib/osler/search`) so
 * every attachable article / pack / deck / station / video is the same row
 * the command palette shows, and Browse walks the real content manifests so
 * cards attach "like the app is organized" — category chip in, folder tree
 * out, leaf rows attach. External URLs attach through an input row either
 * way. Selecting any payload maps to a `TrackerLink` (kind + uid) so deep
 * links stay first-party. Admin curriculum lectures attach their whole link
 * bundle from the top of either mode.
 */

import * as React from "react";
import {
  BookOpen,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ExternalLink as ExternalIcon,
  Folder,
  FolderOpen,
  GraduationCap,
  Layers,
  Link2,
  PlayCircle,
  Search,
  Stethoscope,
} from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { LoadingState, SegmentedControl } from "@/components/osler/ui-primitives";
import { haptic } from "@/lib/osler/native";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import { AnimatePresence, m as Motion } from "framer-motion";
import { loadConfig, type CurriculumCourse, type CurriculumLecture } from "@/lib/osler/config";
import { loadCategoryTrees } from "@/lib/osler/content";
import { loadArticleTree } from "@/lib/osler/articles";
import { loadSearchIndex, searchAll, groupResults, localiseResultTitle, localiseResultMeta, SEARCH_GROUP_LABEL_KEY, type SearchKind, type SearchResult } from "@/lib/osler/search";
import { curriculumLinkToTracker, type TrackerLink } from "@plugins/study-tracker/src/lib";
import type { ContentTreeNode } from "@/lib/osler/types";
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

/** Attachable categories — one chip each in Browse mode. Quiz-style engines
*  share the qbank folder's manifest, so they collapse into one chip. */
type BrowseCategory = "qbank" | "flashcard" | "osce" | "video" | "library";
const CATEGORIES: BrowseCategory[] = ["qbank", "flashcard", "osce", "video", "library"];

/** The TrackerLink kind a manifest leaf or article file attaches as. */
function leafLinkType(type: string): BrowseCategory {
  switch (type) {
    case "flashcard": return "flashcard";
    case "osce": return "osce";
    case "video": return "video";
    case "library": return "library";
    default: return "qbank"; // quiz | bank | written | mixed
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
  const { t, rtl } = useI18n();
  const [mode, setMode] = React.useState<"search" | "browse">("browse");
  const [query, setQuery] = React.useState("");
  const [index, setIndex] = React.useState<SearchResult[] | null>(null);
  const [tree, setTree] = React.useState<ContentTreeNode[] | null>(null);
  const [category, setCategory] = React.useState<BrowseCategory | "all">("all");
  const [openFolders, setOpenFolders] = React.useState<Set<string>>(new Set());
  const [lectures, setLectures] = React.useState<Array<{ course: CurriculumCourse; lecture: CurriculumLecture }> | null>(null);

  React.useEffect(() => {
    if (!open || index) return;
    let alive = true;
    loadSearchIndex().then((all) => { if (alive) setIndex(all); });
    return () => { alive = false; };
  }, [open, index]);

  // Browse walks the LIVE manifests (the same trees the Learn hub renders),
  // so what the picker shows is exactly how content is organized in the app.
  React.useEffect(() => {
    if (!open || tree) return;
    let alive = true;
    void loadContentTree().then((roots) => {
      if (alive) {
        setTree(roots);
        // Start one level open so the shape is visible without drilling.
        setOpenFolders(new Set(roots.slice(0, 4).map((n) => n.uid)));
      }
    });
    return () => { alive = false; };
  }, [open, tree]);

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
    if (!open) { setQuery(""); setMode("browse"); setCategory("all"); }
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

  /** One group per attachable category; "all" mode stacks them as folders. */
  const browseGroups = React.useMemo(() => {
    const base: Array<{ key: BrowseCategory; roots: ContentTreeNode[]; count: number }> = CATEGORIES.map((c) => ({ key: c, roots: [], count: 0 }));
    if (!tree) return base;
    for (const root of tree) {
      const target = base.find((g) => subtreeCategory(root, g.key)) ?? base.find((g) => leafLinkType(root.type) === g.key);
      if (target) target.roots.push(root);
    }
    for (const g of base) g.count = g.roots.reduce((sum, r) => sum + countLeaves(r), 0);
    return base;
  }, [tree]);

  const toggleFolder = (uid: string) => {
    haptic("selection");
    setOpenFolders((prev) => {
      const next = new Set(prev);
      if (next.has(uid)) next.delete(uid);
      else next.add(uid);
      return next;
    });
  };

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
      <DialogContent className="max-w-xl max-h-[86dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Link2 className="size-4 text-primary" />
            {t("studyTracker.picker.title")}
          </DialogTitle>
          <DialogDescription>{t("studyTracker.picker.desc")}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          <SegmentedControl
            label={t("studyTracker.picker.mode")}
            value={mode}
            onChange={(v) => {
              haptic("selection");
              setMode(v as typeof mode);
            }}
            options={[
              { value: "browse", label: t("studyTracker.picker.modeBrowse") },
              { value: "search", label: t("studyTracker.picker.modeSearch") },
            ]}
            fullWidth
            className="h-8 sm:h-8 sm:w-fit"
          />

          {index && lectureRows.length > 0 && (
            <section>
            <h4 className="mb-1 px-1 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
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
                    <span className="shrink-0 rounded-full bg-muted px-1.5 py-px text-2xs text-muted-foreground">
                      {t("studyTracker.picker.lectureHint", { count: lecture.links?.length ?? 0 })}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

          <AnimatePresence mode="wait" initial={false}>
            <Motion.div
              key={mode}
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={MOTION_TRANSITION.quick}
            >
              {mode === "search" ? (
                <SearchSection query={query} onQueryChange={setQuery} ready={!!index} grouped={grouped} onAttach={attach} />
              ) : (
                <BrowseSection
                  ready={!!tree}
                  groups={browseGroups}
                  category={category}
                  onCategory={setCategory}
                  openFolders={openFolders}
                  onToggle={toggleFolder}
                  onLeaf={attach}
                  rtl={rtl}
                />
              )}
            </Motion.div>
          </AnimatePresence>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Search mode: the index list (filtered by the query), grouped by kind. */
function SearchSection({
  query,
  onQueryChange,
  ready,
  grouped,
  onAttach,
}: {
  query: string;
  onQueryChange: (v: string) => void;
  ready: boolean;
  grouped: ReturnType<typeof groupResults>;
  onAttach: (link: TrackerLink) => void;
}) {
  const { t, lang } = useI18n();
  return (
    <div className="flex min-h-0 flex-col gap-2">
      <div className="relative">
        <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <Input
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder={t("studyTracker.picker.searchPlaceholder")}
          className="ps-9"
          autoFocus
          aria-label={t("studyTracker.picker.searchPlaceholder")}
        />
      </div>
      {!ready && <LoadingState size="sm" label={t("studyTracker.picker.loading")} />}
      {ready && (
        <div className="max-h-[46dvh] overflow-y-auto overscroll-contain">
          {grouped.length === 0 && (
            <p className="py-8 text-center text-sm text-muted-foreground">{t("studyTracker.picker.noResults")}</p>
          )}
          {grouped.map((group) => (
            <section key={group.kind} className="mb-2">
              <h4 className="mb-1 px-1 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                {t(SEARCH_GROUP_LABEL_KEY[group.kind])}
              </h4>
              <ul>
                {group.items.slice(0, 25).map((r) => {
                  const link = resultToLink(r);
                  if (!link) return null;
                  const Icon = PICK_ICON[link.kind];
                  const meta = localiseResultMeta(r, t, lang);
                  return (
                    <li key={r.id}>
                      <button
                        type="button"
                        onClick={() => onAttach(link)}
                        className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-start transition-colors hover:bg-accent focus-visible:bg-accent"
                      >
                        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                        <span className="min-w-0 flex-1 truncate text-sm font-medium">{localiseResultTitle(r, t, lang)}</span>
                        {meta && <span className="hidden truncate text-xs text-muted-foreground sm:block">{meta}</span>}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

/** Browse mode: each content type is its own folder level; chips jump straight
 *  into a single type's tree. */
function BrowseSection({
  ready,
  groups,
  category,
  onCategory,
  openFolders,
  onToggle,
  onLeaf,
  rtl,
}: {
  ready: boolean;
  groups: Array<{ key: BrowseCategory; roots: ContentTreeNode[]; count: number }>;
  category: BrowseCategory | "all";
  onCategory: (c: BrowseCategory | "all") => void;
  openFolders: Set<string>;
  onToggle: (uid: string) => void;
  onLeaf: (link: TrackerLink) => void;
  rtl: boolean;
}) {
  const { t } = useI18n();
  const shown = category === "all" ? groups.filter((g) => g.count > 0) : groups.filter((g) => g.key === category);
  const single = category === "all" ? null : shown[0];
  const nodeProps = { openFolders, onToggle, onLeaf, rtl } as const;
  return (
    <div className="flex min-h-0 flex-col gap-2">
      {!ready && <LoadingState size="sm" label={t("studyTracker.picker.loading")} />}
      {ready && (
        <>
          <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1" role="group" aria-label={t("studyTracker.picker.categories")}>
            <CategoryChip active={category === "all"} onClick={() => onCategory("all")} label={t("studyTracker.picker.cat.all")} />
            {CATEGORIES.map((c) => (
              <CategoryChip key={c} active={category === c} onClick={() => onCategory(c)} label={t(`engine.${c === "qbank" ? "quiz" : c}` as const)} />
            ))}
          </div>
          <div className="max-h-[46dvh] overflow-y-auto overscroll-contain">
            {shown.every((g) => g.count === 0) && (
              <p className="py-8 text-center text-sm text-muted-foreground">{t("studyTracker.picker.noResults")}</p>
            )}
            <ul>
              {shown.map((g) =>
                single ? (
                  g.roots.map((node) => (
                    <BrowseNode key={node.uid} node={node} depth={0} {...nodeProps} />
                  ))
                ) : (
                  <CategoryRootNode key={g.key} g={g} label={t(`engine.${g.key === "qbank" ? "quiz" : g.key}` as const)} {...nodeProps} />
                ),
              )}
            </ul>
          </div>
        </>
      )}
    </div>
  );
}

/** The synthetic per-type folder that cleans up Browse's first level. */
function CategoryRootNode({
  g,
  label,
  openFolders,
  onToggle,
  onLeaf,
  rtl,
}: {
  g: { key: BrowseCategory; roots: ContentTreeNode[]; count: number };
  label: string;
  openFolders: Set<string>;
  onToggle: (uid: string) => void;
  onLeaf: (link: TrackerLink) => void;
  rtl: boolean;
}) {
  const ownerId = `cat:${g.key}`;
  const open = openFolders.has(ownerId);
  const Chevron = open ? ChevronDown : rtl ? ChevronLeft : ChevronRight;
  const Icon = CATEGORY_ICON[g.key];
  return (
    <li>
      <button
        type="button"
        onClick={() => onToggle(ownerId)}
        aria-expanded={open}
        aria-controls={open ? `tracker-link-${ownerId.replace(/[^a-zA-Z0-9_-]/g, "-")}` : undefined}
        className="flex w-full items-center gap-2.5 rounded-lg py-2 ps-2 text-start transition-colors hover:bg-accent focus-visible:bg-accent"
      >
        <Chevron className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{label}</span>
        <span className="shrink-0 rounded-full bg-muted px-1.5 py-px text-2xs tabular-nums text-muted-foreground">{g.count}</span>
      </button>
      {open && (
        <ul id={`tracker-link-${ownerId.replace(/[^a-zA-Z0-9_-]/g, "-")}`}>
          {g.roots.map((node) => (
            <BrowseNode key={node.uid} node={node} depth={0} openFolders={openFolders} onToggle={onToggle} onLeaf={onLeaf} rtl={rtl} />
          ))}
        </ul>
      )}
    </li>
  );
}

const CATEGORY_ICON: Record<BrowseCategory, React.ComponentType<{ className?: string }>> = {
  qbank: Stethoscope,
  flashcard: Layers,
  osce: Stethoscope,
  video: PlayCircle,
  library: BookOpen,
};

function CategoryChip({ active, onClick, label }: { active: boolean; onClick: () => void; label: string }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`shrink-0 rounded-full px-3 py-1 text-xs font-medium transition-colors ${
        active ? "bg-primary text-primary-foreground" : "bg-muted/60 text-muted-foreground hover:text-foreground"
      }`}
    >
      {label}
    </button>
  );
}

/** One tree row: folder rows expand inline; leaf rows attach. Library leaves
 *  expand into one row per article file — a folder may hold several. */
function BrowseNode({
  node,
  depth,
  openFolders,
  onToggle,
  onLeaf,
  rtl,
}: {
  node: ContentTreeNode;
  depth: number;
  openFolders: Set<string>;
  onToggle: (uid: string) => void;
  onLeaf: (link: TrackerLink) => void;
  rtl: boolean;
}) {
  const { t } = useI18n();
  const isLeaf = node.items.length === 0 && (node.files?.length ?? 0) > 0;
  const open = openFolders.has(node.uid);
  const pad = { paddingInlineStart: 10 + Math.min(depth, 5) * 16 };

  if (isLeaf) {
    const rows: Array<{ key: string; title: string; link: TrackerLink; meta?: string }> =
      node.type === "library"
        ? (node.files ?? [])
            .filter((f) => /\.(md|html|pdf|epub)$/i.test(f))
            .map((file) => ({
              key: file,
              title: fileTitle(file),
              link: { kind: "library", uid: `${node.path}${file}`, title: fileTitle(file) },
            }))
        : [{
            key: node.uid,
            title: node.title,
            link: { kind: leafLinkType(node.type), uid: node.uid, title: node.title } as TrackerLink,
            meta: leafMeta(node),
          }];
    return (
      <li>
        {rows.map(({ key, title, link, meta }) => {
          const Icon = PICK_ICON[link.kind];
          return (
            <button
              key={key}
              type="button"
              onClick={() => onLeaf(link)}
              style={pad}
              className="flex w-full items-center gap-3 rounded-lg py-2 ps-2 pe-2 text-start transition-colors hover:bg-accent focus-visible:bg-accent"
            >
              <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 flex-1 truncate text-sm font-medium">{title}</span>
              {meta && <span className="hidden shrink-0 text-xs text-muted-foreground sm:block">{meta}</span>}
            </button>
          );
        })}
      </li>
    );
  }

  const Chevron = open ? ChevronDown : rtl ? ChevronLeft : ChevronRight;
  return (
    <li>
      <button
        type="button"
        onClick={() => onToggle(node.uid)}
        aria-expanded={open}
        aria-controls={open ? `tracker-link-${node.uid.replace(/[^a-zA-Z0-9_-]/g, "-")}` : undefined}
        style={pad}
        className="flex w-full items-center gap-2.5 rounded-lg py-2 text-start transition-colors hover:bg-accent focus-visible:bg-accent"
      >
        <Chevron className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        {open
          ? <FolderOpen className="size-4 shrink-0 text-primary" aria-hidden />
          : <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{node.title}</span>
        <span className="shrink-0 rounded-full bg-muted px-1.5 py-px text-2xs tabular-nums text-muted-foreground">
          {node.packCount ?? countLeaves(node)}
        </span>
      </button>
      {open && (
        <ul id={`tracker-link-${node.uid.replace(/[^a-zA-Z0-9_-]/g, "-")}`}>
          {node.items.map((child) => (
            <BrowseNode key={child.uid} node={child} depth={depth + 1} openFolders={openFolders} onToggle={onToggle} onLeaf={onLeaf} rtl={rtl} />
          ))}
        </ul>
      )}
    </li>
  );
}

/** Does any leaf of this subtree attach as the given category? */
function subtreeCategory(node: ContentTreeNode, category: BrowseCategory): boolean {
  if (node.items.length === 0 && (node.files?.length ?? 0) > 0) return leafLinkType(node.type) === category;
  return node.items.some((child) => subtreeCategory(child, category));
}

function countLeaves(node: ContentTreeNode): number {
  if (node.items.length === 0 && (node.files?.length ?? 0) > 0) return node.type === "library" ? (node.files ?? []).length : 1;
  return node.items.reduce((sum, child) => sum + countLeaves(child), 0);
}

function leafMeta(node: ContentTreeNode): string | undefined {
  const n = node.questionCount ?? node.itemCount;
  return n ? String(n) : undefined;
}

/** `inas-yousry-Neuro-Retina.md` → "Inas Yousry Neuro Retina" style label. */
function fileTitle(file: string): string {
  return file
    .replace(/\.[a-z0-9]+$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

/** All enabled engines' manifest roots, pooled into one tree. Quiz/bank/
 *  written share the qbank folder manifest — root-level dedupe by uid folds
 *  the identical copies, library adds its article tree. */
async function loadContentTree(): Promise<ContentTreeNode[]> {
  const [{ trees }, articleTree] = await Promise.all([
    loadCategoryTrees(),
    loadArticleTree(),
  ]);
  const byUid = new Map<string, ContentTreeNode>();
  for (const roots of Object.values(trees)) {
    for (const root of roots) if (!byUid.has(root.uid)) byUid.set(root.uid, root);
  }
  for (const root of articleTree) if (!byUid.has(root.uid)) byUid.set(root.uid, root);
  return [...byUid.values()];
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
