"use client";

/**
 * Admin → Curriculum. Full-envelope site-config editing scoped to the
 * `curriculum` section: courses, their lectures (name / subject / date),
 * pre-seeded to-dos and quick links to Osler content.
 *
 * The editor keeps the whole fetched config object in memory, mutates only
 * `curriculum`, and PUTs the envelope back on save — the Worker validates
 * top-level keys and depth. Students receive it through `GET /v1/config`
 * (merged over the static `osler.config.json` at boot), so the bundled
 * static file is only a baseline, not the source of truth, once this
 * has saved.
 */

import * as React from "react";
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  ChevronDown,
  Folder,
  GraduationCap,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import { Textarea } from "@/components/ui/textarea";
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
import { adminApi, AdminApiError, errText } from "@/components/osler/admin/admin-api";
import type {
  CurriculumConfig, CurriculumLecture, CurriculumLink, CurriculumNode, CurriculumTodo,
} from "@/lib/osler/config";
import { coursesFromTree, coursesToTree, flattenCurriculum } from "@/lib/osler/config";
import { DEFAULT_SUBJECTS } from "@/lib/osler/tracker/defaults";
import type { TrackerLink } from "@/lib/osler/tracker/types";
import { LinkChip } from "@/components/osler/study-tracker/kanban-card";
import { ExternalLinkRow, LinkPicker } from "@/components/osler/study-tracker/link-picker";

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
        <DialogContent className="max-w-xl max-h-[86dvh] overflow-y-auto">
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
                <Input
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
  const [config, setConfig] = React.useState<Record<string, unknown> | null>(null);
  const [tree, setTree] = React.useState<CurriculumNode[] | null>(null);
  const [expanded, setExpanded] = React.useState<Set<string>>(new Set());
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
      const cfg = await adminApi.getSiteConfig();
      const cur = (cfg.curriculum ?? {}) as Partial<CurriculumConfig>;
      const legacy = Array.isArray(cur.courses) ? cur.courses : [];
      const nodes = Array.isArray(cur.tree) ? cur.tree : coursesToTree(legacy);
      setConfig(cfg);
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
    if (!config || !tree) return;
    setSaving(true);
    try {
      await adminApi.putSiteConfig({ ...config, curriculum: { tree, courses: coursesFromTree({ tree }) } });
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
      <OslerCard padding="compact" className="flex flex-wrap items-center gap-2">
        <GraduationCap className="size-4 text-primary" aria-hidden />
        <p className="text-xs text-muted-foreground">{t("admin.curriculum.pipelineDesc")}</p>
        <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
          {t("admin.curriculum.lectureCount", { n: lectureCount })}
        </span>
        <div className="grow" />
        <Button variant="ghost" size="sm" onClick={() => void load()}>
          <RefreshCw className="size-3.5" />{t("common.refresh")}
        </Button>
        <Button size="sm" onClick={() => mutate(appendCurriculum(tree, null, { type: "folder", id: `folder-${randomId()}`, name: t("admin.curriculum.newFolderName"), children: [] }))}>
          <Plus className="size-3.5" />{t("admin.curriculum.addFolder")}
        </Button>
        <Button
          size="sm"
          disabled={saving || !dirty}
          onClick={() => void save()}
        >
          {saving ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Save className="size-3.5" />}
          {dirty ? t("admin.curriculum.saveChanges") : t("admin.curriculum.saved")}
        </Button>
      </OslerCard>

      {tree.length === 0 ? (
        <div className="py-10 text-center text-sm text-muted-foreground">{t("admin.curriculum.empty")}</div>
      ) : (
        <OslerCard padding="compact">
          <div className="grid gap-0.5">
            {tree.map((node) => (
              <CurriculumRow
                key={node.id}
                node={node}
                depth={0}
                expanded={expanded}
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
        <AlertDialogContent>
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

const ROW_ACTIONS = "opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 sm:opacity-0 max-sm:opacity-100";

/** One recursive row: folders expand (chevron + inline rename + child
 *  actions), lectures render as leaves with their edit affordances. */
function CurriculumRow({
  node, depth, expanded, onToggle, onAddLecture, onRename, onMove, onDelete, onEditLecture,
}: {
  node: CurriculumNode;
  depth: number;
  expanded: Set<string>;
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
  const isOpen = isFolder && expanded.has(node.id);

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
          isFolder ? "bg-muted/30" : "hover:bg-muted/40",
        )}
        style={{ paddingInlineStart: 8 + depth * 18 }}
      >
        {isFolder && (
          <>
            <button
              type="button"
              onClick={() => onToggle(node.id)}
              className="rounded p-0.5 text-muted-foreground transition-transform hover:text-foreground"
              aria-expanded={isOpen}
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
              className="h-7 w-56 text-[13px] font-semibold"
            />          </>
        )}
        {!isFolder && (
          <>
            <span className="size-4 shrink-0" aria-hidden />
            <span className="inline-flex items-center gap-1.5">
              <BookOpen className="size-3.5 text-primary/60" aria-hidden />
              <span className="text-[13px] font-medium">{node.name}</span>
            </span>
          </>
        )}

        <span className="hidden min-w-0 flex-1 truncate text-xs text-muted-foreground sm:inline">{readout}</span>
        <span className="grow sm:hidden" />
        {!isFolder && (
          <div className={cn("flex items-center gap-0.5", ROW_ACTIONS)}>
            <Button variant="ghost" size="iconSm" onClick={() => onEditLecture(node)} aria-label={t("admin.curriculum.editLecture")}>
              <Pencil className="size-3.5" />
            </Button>
          </div>
        )}
        <div className={cn("flex items-center gap-0.5", ROW_ACTIONS)}>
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
      </div>

      {isFolder && isOpen && node.children.map((child) => (
        <CurriculumRow
          key={child.id}
          node={child}
          depth={depth + 1}
          expanded={expanded}
          onToggle={onToggle}
          onAddLecture={onAddLecture}
          onRename={onRename}
          onMove={onMove}
          onDelete={onDelete}
          onEditLecture={onEditLecture}
        />
      ))}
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
