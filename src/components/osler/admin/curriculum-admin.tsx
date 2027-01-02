"use client";

/**
 * Admin → Curriculum. Editing for the dedicated curriculum document
 * (`_osler.curriculum.json` in R2): folders and lectures (name / subject /
 * date), pre-seeded to-dos and quick links to Osler content.
 *
 * Reads and writes go to /v1/admin/curriculum — the plan lives outside the
 * site-config envelope, so saving never touches site identity, engines or
 * themes, and the Worker returns the stamped doc the Studio shows as the
 * source of truth. Students receive the plan through `GET /v1/curriculum`
 * (and the `/v1/config` overlay for loadConfig consumers).
 */

import * as React from "react";
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  ChevronDown,
  ChevronsDownUp,
  ChevronsUpDown,
  Folder,
  FolderPlus,
  GraduationCap,
  Loader2,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { OslerCard } from "@/components/osler/ui-primitives";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { randomId } from "@/lib/osler/random";
import {
  adminApi,
  errText,
} from "@/components/osler/admin/admin-api";
import { AdminApiError } from "@/components/osler/admin/admin-api/transport";
import type {
  CurriculumConfig, CurriculumLecture, CurriculumLink, CurriculumNode, CurriculumTodo,
} from "@/lib/osler/config";
import { coursesToTree, flattenCurriculum } from "@/lib/osler/config";
import { DEFAULT_SUBJECTS } from "@plugins/study-tracker/src/lib/defaults";
import type { TrackerLink } from "@plugins/study-tracker/src/lib/types";
import { LinkChip } from "@plugins/study-tracker/src/kanban-card";
import { ExternalLinkRow, LinkPicker } from "@plugins/study-tracker/src/link-picker";

/* ── Type utils ────────────────────────────────────────────────────────── */

/** TrackerLink → CurriculumLink (the LinkPicker speaks the tracker shape). */
function trackerLinkToCurriculum(link: Parameters<Parameters<typeof LinkPicker>[0]["onAttach"]>[0]): CurriculumLink {
  return link.kind === "external"
    ? { kind: "external", url: link.url, title: link.title || undefined }
    : { kind: link.kind, uid: link.uid, title: link.title || undefined };
}

/** LinkChip + inline removal affordance (LinkChip itself is read-only). */
function EditableLinkChip({ link, onRemove }: { link: TrackerLink; onRemove: () => void }) {
  const { t } = useI18n();
  return (
    <span className="inline-flex items-center gap-0.5">
      <LinkChip link={link} />
      <Button type="button" variant="ghost" size="iconSm" onClick={onRemove} aria-label={t("admin.curriculum.removeLink")}>
        <X className="size-3" />
      </Button>
    </span>
  );
}

/* ── Lecture dialog ────────────────────────────────────────────────────── */

interface LectureDraft {
  id: string;
  name: string;
  subject: string;
  date: string;
  todos: CurriculumTodo[];
  links: CurriculumLink[];
}

function draftOf(lecture: CurriculumLecture): LectureDraft {
  return {
    id: lecture.id,
    name: lecture.name,
    subject: lecture.subject ?? "",
    date: lecture.date ?? "",
    todos: (lecture.todos ?? []).map((td) => ({ ...td })),
    links: (lecture.links ?? []).map((l) => ({ ...l })),
  };
}

function draftToLecture(d: LectureDraft): CurriculumLecture {
  return {
    id: d.id,
    name: d.name.trim(),
    ...(d.subject.trim() ? { subject: d.subject.trim() } : {}),
    ...(d.date ? { date: d.date } : {}),
    ...(d.todos.length ? { todos: d.todos } : {}),
    ...(d.links.length ? { links: d.links } : {}),
  };
}

interface LectureDialogProps {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  /** null = create; otherwise edit this lecture in place. */
  initial: CurriculumLecture | null;
  subjectNames: string[];
  onSave: (lecture: CurriculumLecture) => void;
}

function LectureDialog({ open, onOpenChange, initial, subjectNames, onSave }: LectureDialogProps) {
  const { t } = useI18n();
  const [draft, setDraft] = React.useState<LectureDraft>(() => draftOf(initial ?? { id: "", name: "" }));
  const [picking, setPicking] = React.useState(false);
  const [newTodo, setNewTodo] = React.useState("");

  React.useEffect(() => {
    if (open) {
      setDraft(draftOf(initial ?? { id: "", name: "" }));
      setNewTodo("");
    }
  }, [open, initial]);

  const save = () => {
    if (!draft.name.trim()) return;
    const id = draft.id || `lec-${randomId()}`;
    onSave(draftToLecture({ ...draft, id }));
    haptic("success");
    onOpenChange(false);
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-xl max-h-[86dvh] overflow-y-auto p-4 sm:p-6">
          <DialogHeader>
            <DialogTitle>
              {initial ? t("admin.curriculum.editLecture") : t("admin.curriculum.addLecture")}
            </DialogTitle>
            <DialogDescription>{t("admin.curriculum.lectureDesc")}</DialogDescription>
          </DialogHeader>

          <div className="grid gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="cur-lec-name">{t("admin.curriculum.lectureName")}</Label>
              <Input
                id="cur-lec-name"
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                placeholder={t("admin.curriculum.lectureNameHint")}
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label htmlFor="cur-lec-subject">{t("admin.curriculum.subject")}</Label>
                <Input
                  id="cur-lec-subject"
                  value={draft.subject}
                  onChange={(e) => setDraft({ ...draft, subject: e.target.value })}
                  list="cur-subject-presets"
                  placeholder={t("admin.curriculum.subjectHint")}
                />
                <datalist id="cur-subject-presets">
                  {subjectNames.map((s) => <option key={s} value={s} />)}
                </datalist>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="cur-lec-date">{t("admin.curriculum.dueDate")}</Label>
                <Input
                  id="cur-lec-date"
                  type="date"
                  value={draft.date}
                  onChange={(e) => setDraft({ ...draft, date: e.target.value })}
                />
              </div>
            </div>

            <div className="grid gap-1.5">
              <Label>{t("admin.curriculum.links")}</Label>
              {draft.links.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {draft.links.map((l, i) => (
                    <EditableLinkChip
                      key={`${l.kind}-${l.uid ?? l.url ?? i}`}
                      link={{ kind: l.kind, ...(l.kind === "external" ? { url: l.url ?? "" } : { uid: l.uid ?? "" }), title: l.title ?? "" }}
                      onRemove={() => setDraft({ ...draft, links: draft.links.filter((_, j) => j !== i) })}
                    />
                  ))}
                </div>
              )}
              <div className="flex gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => { haptic("selection"); setPicking(true); }}>
                  <Plus className="size-3.5" />{t("admin.curriculum.attachOsler")}
                </Button>
                <ExternalLinkRow
                  onAttach={(link) => setDraft({ ...draft, links: [...draft.links, trackerLinkToCurriculum(link)] })}
                />
              </div>
            </div>

            <div className="grid gap-1.5">
              <Label>{t("admin.curriculum.todos")}</Label>
              {draft.todos.length > 0 && (
                <div className="grid gap-1.5">
                  {draft.todos.map((td, i) => (
                    <div key={`${i}`} className="flex items-center gap-2">
                      <BackgroundTodoRow>
                        <Input
                          value={td.text}
                          onChange={(e) =>
                            setDraft({ ...draft, todos: draft.todos.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)) })
                          }
                          className="h-8 text-sm"
                          aria-label={t("admin.curriculum.todoText")}
                        />
                        {td.link && (
                          <EditableLinkChip
                            link={{ kind: td.link.kind, ...(td.link.kind === "external" ? { url: td.link.url ?? "" } : { uid: td.link.uid ?? "" }), title: td.link.title ?? "" }}
                            onRemove={() => setDraft({ ...draft, todos: draft.todos.map((x, j) => (j === i ? { ...x, link: undefined } : x)) })}
                          />
                        )}
                        <Button
                          type="button" variant="ghost" size="iconSm" tabIndex={-1}
                          onClick={() => setDraft({ ...draft, todos: draft.todos.filter((_, j) => j !== i) })}
                          aria-label={t("admin.curriculum.removeTodo")}
                        >
                          <X className="size-3.5" />
                        </Button>
                      </BackgroundTodoRow>
                    </div>
                  ))}
                </div>
              )}
              <div className="flex gap-2">
                <Input aria-label={t("admin.curriculum.todoPlaceholder")}
                  value={newTodo}
                  onChange={(e) => setNewTodo(e.target.value)}
                  placeholder={t("admin.curriculum.todoPlaceholder")}
                  className="h-8 flex-1"
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && newTodo.trim()) {
                      e.preventDefault();
                      setDraft({ ...draft, todos: [...draft.todos, { text: newTodo.trim() }] });
                      setNewTodo("");
                    }
                  }}
                />
                <Button
                  type="button" variant="outline" size="sm" disabled={!newTodo.trim()}
                  onClick={() => { setDraft({ ...draft, todos: [...draft.todos, { text: newTodo.trim() }] }); setNewTodo(""); }}
                >
                  <Plus className="size-3.5" />{t("admin.curriculum.addTodo")}
                </Button>
              </div>
            </div>
          </div>

          <div className="flex justify-end gap-2 border-t border-border pt-3">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button type="button" disabled={!draft.name.trim()} onClick={save}>
              {t("common.save")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <LinkPicker
        open={picking}
        onOpenChange={setPicking}
        onAttach={(link) => setDraft((d) => ({ ...d, links: [...d.links, trackerLinkToCurriculum(link)] }))}
      />
    </>
  );
}

/** Shallow wrapper so to-do rows read as list entries, not bare inputs. */
function BackgroundTodoRow({ children }: { children: React.ReactNode }) {
  return <div className="flex w-full items-center gap-2 rounded-lg bg-muted/40 p-1.5">{children}</div>;
}

/* ── Page ──────────────────────────────────────────────────────────────── */

/** Insert `node` under `parentId` (or at the root). Ids are unique, so a
 *  single walk finds the right list at any depth. */
function appendCurriculum(nodes: CurriculumNode[], parentId: string | null, node: CurriculumNode): CurriculumNode[] {
  if (parentId === null) return [...nodes, node];
  return nodes.map((n) =>
    n.type === "folder" && n.id === parentId
      ? { ...n, children: [...n.children, node] }
      : n.type === "folder"
        ? { ...n, children: appendCurriculum(n.children, parentId, node) }
        : n,
  );
}

/** Patch one node by id, wherever it sits in the tree. */
function patchCurriculum(nodes: CurriculumNode[], id: string, patch: (n: CurriculumNode) => CurriculumNode): CurriculumNode[] {
  return nodes.map((n) => {
    if (n.id === id) return patch(n);
    return n.type === "folder" ? { ...n, children: patchCurriculum(n.children, id, patch) } : n;
  });
}

/** Remove a node by id. A deleted folder's children move up into its slot
 *  so no lecture payload is ever orphaned. */
function removeCurriculum(nodes: CurriculumNode[], id: string): CurriculumNode[] {
  const hit = nodes.findIndex((n) => n.id === id);
  if (hit !== -1) {
    const removed = nodes[hit];
    return [
      ...nodes.slice(0, hit),
      ...(removed.type === "folder" ? removed.children : []),
      ...nodes.slice(hit + 1),
    ];
  }
  return nodes.map((n) => (n.type === "folder" ? { ...n, children: removeCurriculum(n.children, id) } : n));
}

function moveCurriculum(nodes: CurriculumNode[], id: string, dir: -1 | 1): CurriculumNode[] {
  const idx = nodes.findIndex((n) => n.id === id);
  if (idx !== -1) {
    const to = Math.min(Math.max(idx + dir, 0), nodes.length - 1);
    if (to === idx) return nodes;
    const next = [...nodes];
    [next[idx], next[to]] = [next[to], next[idx]];
    return next;
  }
  return nodes.map((n) => (n.type === "folder" ? { ...n, children: moveCurriculum(n.children, id, dir) } : n));
}

/** All lecture ids under a folder (for the delete dialog's counter). */
function countLecturesUnder(nodes: CurriculumNode[]): number {
  return nodes.reduce((n, x) => n + (x.type === "folder" ? countLecturesUnder(x.children) : 1), 0);
}

/** Ids of every folder in the tree — "expand all" needs them all. */
function allFolderIds(nodes: CurriculumNode[]): string[] {
  const out: string[] = [];
  const walk = (list: CurriculumNode[]) => {
    for (const n of list) {
      if (n.type === "folder") {
        out.push(n.id);
        walk(n.children);
      }
    }
  };
  walk(nodes);
  return out;
}

/**
 * Keep only the nodes whose name matches, plus the folders that lead to a
 * match. A curriculum of a few hundred lectures is not browsable by
 * scrolling — the filter is what makes one editable.
 */
function filterCurriculum(nodes: CurriculumNode[], query: string): CurriculumNode[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return nodes;
  const keep = (list: CurriculumNode[]): CurriculumNode[] =>
    list.flatMap((n): CurriculumNode[] => {
      if (n.type === "lecture") return n.name.toLowerCase().includes(needle) ? [n] : [];
      const children = keep(n.children);
      return n.name.toLowerCase().includes(needle) || children.length ? [{ ...n, children }] : [];
    });
  return keep(nodes);
}

const openedLabel = (
  open: boolean,
  t: (key: import("@/lib/osler/i18n").StringKey) => string,
) => (open ? t("admin.curriculum.collapseFolder") : t("admin.curriculum.expandFolder"));

function fmtDate(iso: string): string {
  try {
    return new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" }).format(new Date(`${iso}T00:00`));
  } catch {
    return iso;
  }
}

export function CurriculumAdmin() {
  const { t } = useI18n();
  const { toast } = useToast();
  const [tree, setTree] = React.useState<CurriculumNode[] | null>(null);
  const [expanded, setExpanded] = React.useState<Set<string>>(new Set());
  const [query, setQuery] = React.useState("");
  const [dirty, setDirty] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  /** null = closed; { id: "" } = creating under `insertInto`. */
  const [lectureEdit, setLectureEdit] = React.useState<{ draft: CurriculumLecture; insertInto: string | null } | null>(null);
  const [deleteNode, setDeleteNode] = React.useState<CurriculumNode | null>(null);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const doc = await adminApi.getCurriculum();
      const cur = { tree: doc.tree, courses: doc.courses } as Partial<CurriculumConfig>;
      const legacy = Array.isArray(cur.courses) ? cur.courses : [];
      const nodes = Array.isArray(cur.tree) ? cur.tree : coursesToTree(legacy);
      setTree(nodes);
      setExpanded(new Set(nodes.filter((n): n is Extract<CurriculumNode, { type: "folder" }> => n.type === "folder").map((n) => n.id)));
      setDirty(false);
    } catch (err) {
      setError(err instanceof AdminApiError ? errText(err) : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => { void load(); }, [load]);

  const save = async () => {
    if (!tree) return;
    setSaving(true);
    try {
      await adminApi.putCurriculum({ tree });
      setDirty(false);
      haptic("success");
      toast({ title: t("admin.curriculum.savedToast") });
    } catch (err) {
      toast({ title: t("admin.curriculum.saveFailedToast"), description: errText(err), variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const mutate = (next: CurriculumNode[]) => {
    setTree(next);
    setDirty(true);
  };

  const toggleFolder = (id: string) => {
    haptic("selection");
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const subjectNames = React.useMemo<string[]>(() => {
    const set = new Set(DEFAULT_SUBJECTS.map((s) => s.label));
    flattenCurriculum({ tree: tree ?? [] }).forEach(({ lecture }) => {
      if (lecture.subject?.trim()) set.add(lecture.subject.trim());
    });
    return [...set];
  }, [tree]);

  const lectureCount = React.useMemo(
    () => flattenCurriculum({ tree: tree ?? [] }).length,
    [tree],
  );

  /** The tree the editor draws — the full tree, or only what the filter
   *  matches. The filter never mutates the document: it is a view over it. */
  const visibleTree = React.useMemo(() => filterCurriculum(tree ?? [], query), [tree, query]);
  const visibleCount = React.useMemo(() => countLecturesUnder(visibleTree), [visibleTree]);

  const addRootFolder = () => {
    haptic("selection");
    mutate(appendCurriculum(tree ?? [], null, {
      type: "folder",
      id: `folder-${randomId()}`,
      name: t("admin.curriculum.newFolderName"),
      children: [],
    }));
  };

  const addRootLecture = () => {
    haptic("selection");
    setLectureEdit({ draft: { id: "", name: "" }, insertInto: null });
  };

  const expandAll = () => {
    haptic("selection");
    setExpanded(new Set(allFolderIds(tree ?? [])));
  };

  const collapseAll = () => {
    haptic("selection");
    setExpanded(new Set());
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16 text-muted-foreground">
        <Loader2 className="size-5 animate-spin" aria-hidden />
      </div>
    );
  }

  if (error || !tree) {
    return (
      <div className="grid gap-2 py-10 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <Button variant="outline" size="sm" onClick={() => void load()} className="mx-auto w-fit">
          <RefreshCw className="size-3.5" />{t("common.retry")}
        </Button>
      </div>
    );
  }

  const saveLecture = (lecture: CurriculumLecture) => {
    if (!lectureEdit) return;
    const { insertInto, draft } = lectureEdit;
    const exists = draft.id !== "";
    if (exists) {
      mutate(patchCurriculum(tree, draft.id, (n) => ({ ...n, ...lecture })));
    } else {
      mutate(appendCurriculum(tree, insertInto, { type: "lecture", ...lecture }));
    }
  };

  return (
    <div className="grid gap-4">
      {/* Command bar — sticky on desktop so Save stays in reach in a long
          curriculum; on a phone it wraps into rows instead of pinning a
          tall bar over the content. */}
      <OslerCard padding="compact" className="flex flex-wrap items-center gap-2 sm:sticky sm:top-0 sm:z-20 sm:bg-card/95 sm:backdrop-blur-md">
        <GraduationCap className="size-4 shrink-0 text-primary" aria-hidden />
        <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
          {query
            ? t("admin.curriculum.lectureCountFiltered", { n: visibleCount, total: lectureCount })
            : t("admin.curriculum.lectureCount", { n: lectureCount })}
        </span>
        <p className="hidden text-xs text-muted-foreground lg:block">{t("admin.curriculum.pipelineDesc")}</p>
        <div className="relative order-3 min-w-[180px] flex-1 basis-full sm:order-none sm:basis-auto">
          <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("admin.curriculum.filterPlaceholder")}
            className="h-9 ps-9"
            aria-label={t("admin.curriculum.filterPlaceholder")}
          />
        </div>
        {query && (
          <Button variant="ghost" size="iconSm" className="size-10 sm:size-7" onClick={() => setQuery("")} aria-label={t("admin.curriculum.clearFilter")}>
            <X className="size-3.5" />
          </Button>
        )}
        <div className="flex w-full flex-wrap items-center gap-1.5 sm:w-auto sm:shrink-0 sm:gap-1">
          <Button variant="ghost" size="iconSm" className="size-10 sm:size-7" onClick={() => void load()} aria-label={t("common.refresh")}>
            <RefreshCw className="size-3.5" />
          </Button>
          <Button variant="ghost" size="iconSm" className="size-10 sm:size-7" onClick={expandAll} aria-label={t("admin.curriculum.expandAll")}>
            <ChevronsDownUp className="size-3.5" />
          </Button>
          <Button variant="ghost" size="iconSm" className="size-10 sm:size-7" onClick={collapseAll} aria-label={t("admin.curriculum.collapseAll")}>
            <ChevronsUpDown className="size-3.5" />
          </Button>
          <Button variant="outline" size="sm" className="h-10 flex-1 sm:h-8 sm:flex-none" onClick={addRootLecture}>
            <Plus className="size-3.5" />{t("admin.curriculum.addLecture")}
          </Button>
          <Button variant="outline" size="sm" className="h-10 flex-1 sm:h-8 sm:flex-none" onClick={addRootFolder}>
            <FolderPlus className="size-3.5" />{t("admin.curriculum.addFolder")}
          </Button>
          <Button size="sm" className="h-10 flex-1 sm:h-8 sm:flex-none" disabled={saving || !dirty} onClick={() => void save()}>
            {saving ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Save className="size-3.5" />}
            {dirty ? t("admin.curriculum.saveChanges") : t("admin.curriculum.saved")}
          </Button>
        </div>
      </OslerCard>

      {visibleTree.length === 0 ? (
        <div className="py-10 text-center text-sm text-muted-foreground">
          {query ? t("admin.curriculum.noMatches") : t("admin.curriculum.empty")}
        </div>
      ) : (
        <OslerCard padding="compact">
          <div className="grid gap-0.5">
            {visibleTree.map((node) => (
              <CurriculumRow
                key={node.id}
                node={node}
                depth={0}
                expanded={expanded}
                forceExpand={!!query}
                onToggle={toggleFolder}
                onAddLecture={(parentId) => setLectureEdit({ draft: { id: "", name: "" }, insertInto: parentId })}
                onRename={(n, name) => mutate(patchCurriculum(tree, n.id, (m) => ({ ...m, name: name.trim() || m.name })))}
                onMove={(id, dir) => mutate(moveCurriculum(tree, id, dir))}
                onDelete={setDeleteNode}
                onEditLecture={(lecture) => setLectureEdit({ draft: lecture, insertInto: null })}
              />
            ))}
          </div>
        </OslerCard>
      )}

      <p className="text-xs text-muted-foreground">
        {dirty ? t("admin.curriculum.unsavedNote") : t("admin.curriculum.syncNote")}
      </p>

      <LectureDialog
        open={!!lectureEdit}
        onOpenChange={(v) => { if (!v) setLectureEdit(null); }}
        initial={lectureEdit?.draft.id ? lectureEdit.draft : null}
        subjectNames={subjectNames}
        onSave={saveLecture}
      />

      <AlertDialog open={!!deleteNode} onOpenChange={(v) => { if (!v) setDeleteNode(null); }}>
        <AlertDialogContent className="p-4 sm:p-6">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("admin.curriculum.deleteNodeTitle", { name: deleteNode?.type === "folder" ? deleteNode.name : deleteNode?.name ?? "" })}</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteNode?.type === "folder"
                ? t("admin.curriculum.deleteFolderDesc", { n: countLecturesUnder(deleteNode.children) })
                : t("admin.curriculum.deleteLectureDesc")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground"
              onClick={() => { if (deleteNode) { mutate(removeCurriculum(tree, deleteNode.id)); haptic("warning"); } setDeleteNode(null); }}
            >
              {t("admin.curriculum.deleteLecture")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/* ── Tree rows ─────────────────────────────────────────────────────────── */

// Hover-capability reveal, not a width breakpoint: the old max-sm:visible
// split left tablet touch (no hover, >=sm) with invisible row actions.
const ROW_ACTIONS = "osler-hover-reveal opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100";

/** One recursive row: folders expand (chevron + inline rename + child
 *  actions), lectures render as leaves with their edit affordances. */
function CurriculumRow({
  node, depth, expanded, forceExpand = false, onToggle, onAddLecture, onRename, onMove, onDelete, onEditLecture,
}: {
  node: CurriculumNode;
  depth: number;
  expanded: Set<string>;
  /** While a filter is active every surviving folder is open — a match
   *  hidden behind a collapsed folder reads as "not found". */
  forceExpand?: boolean;
  onToggle: (id: string) => void;
  onAddLecture: (parentId: string) => void;
  onRename: (node: CurriculumNode, name: string) => void;
  onMove: (id: string, dir: -1 | 1) => void;
  onDelete: (node: CurriculumNode) => void;
  onEditLecture: (lecture: CurriculumLecture) => void;
}) {
  const { t } = useI18n();
  const [renaming, setRenaming] = React.useState(false);
  const isFolder = node.type === "folder";
  const isOpen = isFolder && (forceExpand || expanded.has(node.id));

  const readout = node.type === "folder"
    ? t("admin.curriculum.folderCount", { n: countLecturesUnder(node.children) })
    : [
      node.subject,
      node.date && fmtDate(node.date),
      `${node.links?.length ?? 0} ${t("admin.curriculum.linksCount")}`,
      `${node.todos?.length ?? 0} ${t("admin.curriculum.todosCount")}`,
    ].filter(Boolean).join(" · ");

  return (
    <>
      <div
        className={cn(
          "group flex items-center gap-1 rounded-lg px-2 py-1.5",
          "osler-tree-row",
          isFolder ? "bg-muted/30" : "hover:bg-muted/40",
        )}
        // The indent shrinks on phones (see .osler-tree-row) and is capped, so
        // a deeply nested curriculum still fits a 360px viewport.
        style={{ "--osler-indent": Math.min(depth, 5) } as React.CSSProperties}
      >
        {isFolder && (
          <>
            <button
              type="button"
              onClick={() => onToggle(node.id)}
              className="rounded-xs p-0.5 text-muted-foreground transition-transform hover:text-foreground"
              aria-expanded={isOpen}
              aria-controls={isOpen ? `curriculum-children-${node.id}` : undefined}
              aria-label={openedLabel(isOpen, t)}
            >
              <ChevronDown className={cn("size-4 transition-transform", !isOpen && "-rotate-90 rtl-flip-x")} />
            </button>
            <Folder className="size-4 shrink-0 text-primary/70" aria-hidden />
            <InlineName
              value={node.name}
              active={renaming}
              onActivate={() => setRenaming(true)}
              onCommit={(name) => { setRenaming(false); onRename(node, name); }}
              onCancel={() => setRenaming(false)}
              className="h-7 min-w-0 flex-1 text-[13px] font-semibold"
            />
          </>
        )}
        {!isFolder && (
          <>
            <span className="size-4 shrink-0" aria-hidden />
            <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
              <BookOpen className="size-3.5 shrink-0 text-primary/60" aria-hidden />
              <span className="truncate text-[13px] font-medium">{node.name}</span>
            </span>
          </>
        )}

        <span className="hidden max-w-[45%] truncate text-xs text-muted-foreground sm:inline">{readout}</span>
        <div className={cn("flex shrink-0 items-center gap-0.5", ROW_ACTIONS)}>
          {!isFolder && (
            <Button variant="ghost" size="iconSm" onClick={() => onEditLecture(node)} aria-label={t("admin.curriculum.editLecture")}>
              <Pencil className="size-3.5" />
            </Button>
          )}
          {/* Desktop: the full action row, revealed on hover. */}
          <div className="hidden items-center gap-0.5 sm:flex">
            <Button variant="ghost" size="iconSm" onClick={() => onMove(node.id, -1)} aria-label={t("admin.curriculum.moveUp")}>
              <ArrowUp className="size-3.5" />
            </Button>
            <Button variant="ghost" size="iconSm" onClick={() => onMove(node.id, 1)} aria-label={t("admin.curriculum.moveDown")}>
              <ArrowDown className="size-3.5" />
            </Button>
            {isFolder && (
              <Button variant="ghost" size="iconSm" onClick={() => onAddLecture(node.id)} aria-label={t("admin.curriculum.addLectureHere")}>
                <Plus className="size-4" />
              </Button>
            )}
            <Button variant="ghost" size="iconSm" onClick={() => onDelete(node)} aria-label={t("admin.curriculum.deleteNode")}>
              <Trash2 className="size-3.5 text-destructive" />
            </Button>
          </div>
          {/* Phone: one overflow menu instead of four buttons. Four 28px
              buttons plus a 224px name did not fit a 360px viewport — the row
              pushed the lecture name off-screen. */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="iconSm" className="sm:hidden" aria-label={t("admin.curriculum.moreActions")}>
                <MoreHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => onMove(node.id, -1)}>
                <ArrowUp className="size-4" />{t("admin.curriculum.moveUp")}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onMove(node.id, 1)}>
                <ArrowDown className="size-4" />{t("admin.curriculum.moveDown")}
              </DropdownMenuItem>
              {isFolder && (
                <DropdownMenuItem onSelect={() => onAddLecture(node.id)}>
                  <Plus className="size-4" />{t("admin.curriculum.addLectureHere")}
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => onDelete(node)}>
                <Trash2 className="size-4" />{t("admin.curriculum.deleteNode")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {isFolder && isOpen && (
        <div id={`curriculum-children-${node.id}`}>
          {node.children.map((child) => (
            <CurriculumRow
              key={child.id}
              node={child}
              depth={depth + 1}
              expanded={expanded}
              forceExpand={forceExpand}
              onToggle={onToggle}
              onAddLecture={onAddLecture}
              onRename={onRename}
              onMove={onMove}
              onDelete={onDelete}
              onEditLecture={onEditLecture}
            />
          ))}
        </div>
      )}
    </>
  );
}

/** Row name as both a static readout and an edit-in-place input. */
function InlineName({
  value, active, onActivate, onCommit, onCancel, className,
}: {
  value: string; active: boolean; onActivate: () => void;
  onCommit: (v: string) => void; onCancel: () => void; className?: string;
}) {
  const { t } = useI18n();
  if (!active) {
    return (
      <button
        type="button"
        onClick={onActivate}
        className={cn("truncate text-start underline-offset-2 hover:underline", className)}
        title={value}
      >
        {value}
      </button>
    );
  }
  return (
    <Input
      autoFocus
      defaultValue={value}
      onBlur={(e) => onCommit(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "Escape") onCancel();
      }}
      className={cn("h-7", className)}
      aria-label={t("admin.curriculum.folderName")}
    />
  );
}
