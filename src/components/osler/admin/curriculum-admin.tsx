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
  BookOpen,
  CalendarDays,
  GraduationCap,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
  CurriculumCourse, CurriculumLecture, CurriculumLink, CurriculumTodo,
} from "@/lib/osler/config";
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

export function CurriculumAdmin() {
  const { t } = useI18n();
  const { toast } = useToast();
  const [config, setConfig] = React.useState<Record<string, unknown> | null>(null);
  const [courses, setCourses] = React.useState<CurriculumCourse[] | null>(null);
  const [dirty, setDirty] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [lectureEdit, setLectureEdit] = React.useState<{ courseId: string; lecture: CurriculumLecture | null } | null>(null);
  const [deleteCourse, setDeleteCourse] = React.useState<CurriculumCourse | null>(null);
  const [deleteLecture, setDeleteLecture] = React.useState<{ courseId: string; lecture: CurriculumLecture } | null>(null);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const cfg = await adminApi.getSiteConfig();
      const cur = cfg.curriculum as { courses?: unknown } | undefined;
      setConfig(cfg);
      setCourses(Array.isArray(cur?.courses) ? (cur.courses as CurriculumCourse[]) : []);
      setDirty(false);
    } catch (err) {
      setError(err instanceof AdminApiError ? errText(err) : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => { void load(); }, [load]);

  const save = async () => {
    if (!config || !courses) return;
    setSaving(true);
    try {
      await adminApi.putSiteConfig({ ...config, curriculum: { courses } });
      setDirty(false);
      haptic("success");
      toast({ title: t("admin.curriculum.savedToast") });
    } catch (err) {
      toast({ title: t("admin.curriculum.saveFailedToast"), description: errText(err), variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const mutate = (next: CurriculumCourse[]) => {
    setCourses(next);
    setDirty(true);
  };

  const subjectNames = React.useMemo<string[]>(() => {
    const set = new Set(DEFAULT_SUBJECTS.map((s) => s.label));
    courses?.forEach((c) => c.lectures.forEach((l) => l.subject?.trim() && set.add(l.subject.trim())));
    return [...set];
  }, [courses]);

  const addCourse = () => {
    const name = t("admin.curriculum.newCourseName");
    mutate([...(courses ?? []), { id: `course-${randomId()}`, name, lectures: [] }]);
  };

  const renameCourse = (id: string, name: string) =>
    mutate((courses ?? []).map((c) => (c.id === id ? { ...c, name: name.trim() || c.name } : c)));

  const removeCourse = (id: string) => mutate((courses ?? []).filter((c) => c.id !== id));

  const upsertLecture = (courseId: string, lecture: CurriculumLecture) =>
    mutate((courses ?? []).map((c) => {
      if (c.id !== courseId) return c;
      const exists = c.lectures.some((l) => l.id === lecture.id);
      return { ...c, lectures: exists ? c.lectures.map((l) => (l.id === lecture.id ? lecture : l)) : [...c.lectures, lecture] };
    }));

  const removeLecture = (courseId: string, lectureId: string) =>
    mutate((courses ?? []).map((c) =>
      c.id === courseId ? { ...c, lectures: c.lectures.filter((l) => l.id !== lectureId) } : c));

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16 text-muted-foreground">
        <Loader2 className="size-5 animate-spin" aria-hidden />
      </div>
    );
  }

  if (error || !courses) {
    return (
      <div className="grid gap-2 py-10 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <Button variant="outline" size="sm" onClick={() => void load()} className="mx-auto w-fit">
          <RefreshCw className="size-3.5" />{t("common.retry")}
        </Button>
      </div>
    );
  }

  const lectureCount = courses.reduce((n, c) => n + c.lectures.length, 0);

  return (
    <div className="grid gap-4">
      <OslerCard padding="compact" className="flex flex-wrap items-center gap-2">
        <GraduationCap className="size-4 text-primary" aria-hidden />
        <p className="text-xs text-muted-foreground">{t("admin.curriculum.pipelineDesc")}</p>
        <div className="grow" />
        <Button variant="ghost" size="sm" onClick={() => void load()}>
          <RefreshCw className="size-3.5" />{t("common.refresh")}
        </Button>
        <Button size="sm" onClick={addCourse}>
          <Plus className="size-3.5" />{t("admin.curriculum.addCourse")}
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

      {courses.length === 0 ? (
        <div className="py-10 text-center text-sm text-muted-foreground">{t("admin.curriculum.empty")}</div>
      ) : (
        <div className="grid gap-4">
          {courses.map((course) => (
            <OslerCard key={course.id} padding="default">
              <div className="flex flex-wrap items-center gap-2">
                <BookOpen className="size-4 text-primary" aria-hidden />
                <Input
                  value={course.name}
                  onChange={(e) => mutate(courses.map((c) => (c.id === course.id ? { ...c, name: e.target.value } : c)))}
                  className="h-8 w-52 text-sm font-semibold"
                  aria-label={t("admin.curriculum.courseName")}
                />
                <span className="text-xs text-muted-foreground">
                  {t("admin.curriculum.lectureCount", { n: course.lectures.length })}
                </span>
                <div className="grow" />
                <Button
                  variant="ghost" size="iconSm"
                  onClick={() => setLectureEdit({ courseId: course.id, lecture: null })}
                  aria-label={t("admin.curriculum.addLecture")}
                >
                  <Plus className="size-4" />
                </Button>
                <Button variant="ghost" size="iconSm" onClick={() => setDeleteCourse(course)} aria-label={t("admin.curriculum.deleteCourse")}>
                  <Trash2 className="size-4 text-destructive" />
                </Button>
              </div>

              {course.lectures.length > 0 && (
                <div className="mt-3 grid gap-1.5">
                  {course.lectures.map((lecture) => (
                    <div key={lecture.id} className="flex flex-wrap items-center gap-2 rounded-lg bg-muted/40 px-2.5 py-1.5">
                      <span className="text-[13px] font-medium">{lecture.name}</span>
                      {lecture.subject && (
                        <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                          <Tag className="size-3" aria-hidden />{lecture.subject}
                        </span>
                      )}
                      {lecture.date && (
                        <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                          <CalendarDays className="size-3" aria-hidden />{lecture.date}
                        </span>
                      )}
                      <span className="text-xs text-muted-foreground">
                        ({lecture.links?.length ?? 0} {t("admin.curriculum.linksCount")}, {lecture.todos?.length ?? 0} {t("admin.curriculum.todosCount")})
                      </span>
                      <div className="grow" />
                      <Button
                        variant="ghost" size="iconSm"
                        onClick={() => setLectureEdit({ courseId: course.id, lecture })}
                        aria-label={t("admin.curriculum.editLecture")}
                      >
                        <Pencil className="size-3.5" />
                      </Button>
                      <Button
                        variant="ghost" size="iconSm"
                        onClick={() => setDeleteLecture({ courseId: course.id, lecture })}
                        aria-label={t("admin.curriculum.deleteLecture")}
                      >
                        <Trash2 className="size-3.5 text-destructive" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </OslerCard>
          ))}
        </div>
      )}

      <p className="text-xs text-muted-foreground">
        {dirty ? t("admin.curriculum.unsavedNote") : t("admin.curriculum.syncNote")}
      </p>

      <LectureDialog
        open={!!lectureEdit}
        onOpenChange={(v) => { if (!v) setLectureEdit(null); }}
        initial={lectureEdit?.lecture ?? null}
        subjectNames={subjectNames}
        onSave={(lecture) => lectureEdit && upsertLecture(lectureEdit.courseId, lecture)}
      />

      <AlertDialog open={!!deleteCourse} onOpenChange={(v) => { if (!v) setDeleteCourse(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("admin.curriculum.deleteCourseTitle", { name: deleteCourse?.name ?? "" })}</AlertDialogTitle>
            <AlertDialogDescription>{t("admin.curriculum.deleteCourseDesc", { n: deleteCourse?.lectures.length ?? 0 })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground"
              onClick={() => { if (deleteCourse) { removeCourse(deleteCourse.id); haptic("warning"); } setDeleteCourse(null); }}
            >
              {t("admin.curriculum.deleteCourse")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!deleteLecture} onOpenChange={(v) => { if (!v) setDeleteLecture(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("admin.curriculum.deleteLectureTitle", { name: deleteLecture?.lecture.name ?? "" })}</AlertDialogTitle>
            <AlertDialogDescription>{t("admin.curriculum.deleteLectureDesc")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground"
              onClick={() => { if (deleteLecture) { removeLecture(deleteLecture.courseId, deleteLecture.lecture.id); haptic("warning"); } setDeleteLecture(null); }}
            >
              {t("admin.curriculum.deleteLecture")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
