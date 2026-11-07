"use client";

/**
 * Study tracker — curriculum picker. Lists the admin-defined course plan
 * (config `curriculum.courses`); students import a lecture as a card — title,
 * subject, date, links and to-dos pre-attached — or a whole course at once.
 * Imported lectures are detected through `sourceLectureId` so nothing
 * double-imports while the student keeps full freedom to add their own tasks.
 */

import * as React from "react";
import { CalendarDays, Check, GraduationCap, Plus } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { toast } from "@/hooks/use-toast";
import { loadConfig, type CurriculumCourse, type CurriculumLecture } from "@/lib/osler/config";
import {
  curriculumLinkToTracker,
  importCourse,
  importLecture,
  importedLectureIds,
  lectureKey,
  parseDueDate,
  useTracker,
} from "@/lib/osler/tracker";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { LinkChip } from "./kanban-card";

export interface CurriculumPickerProps {
  boardId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function CurriculumPicker({ boardId, open, onOpenChange }: CurriculumPickerProps) {
  const { t } = useI18n();
  const { items } = useTracker();
  const [courses, setCourses] = React.useState<CurriculumCourse[] | null>(null);

  React.useEffect(() => {
    if (!open || courses) return;
    let alive = true;
    void loadConfig().then((cfg) => {
      if (alive) setCourses(cfg.curriculum.courses);
    });
    return () => {
      alive = false;
    };
  }, [open, courses]);

  const imported = React.useMemo(() => importedLectureIds(items), [items]);

  const importOne = (course: CurriculumCourse, lecture: CurriculumLecture) => {
    haptic("success");
    void importLecture(boardId, course, lecture).then((item) => {
      if (item) toast({ description: t("studyTracker.curriculum.importedToast", { count: 1 }) });
    });
  };

  const importWhole = (course: CurriculumCourse) => {
    haptic("success");
    void importCourse(boardId, course).then((count) => {
      if (count > 0) toast({ description: t("studyTracker.curriculum.importedToast", { count }) });
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl max-h-[86dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <GraduationCap className="size-4 text-primary" />
            {t("studyTracker.curriculum.pickerTitle")}
          </DialogTitle>
          <DialogDescription>{t("studyTracker.curriculum.pickerDesc")}</DialogDescription>
        </DialogHeader>

        {courses === null && (
          <div className="py-8 text-center text-sm text-muted-foreground" aria-busy="true">
            {t("studyTracker.loading")}
          </div>
        )}

        {courses !== null && courses.length === 0 && (
          <p className="py-8 text-center text-sm text-muted-foreground">
            {t("studyTracker.curriculum.empty")}
          </p>
        )}

        {courses !== null && courses.length > 0 && (
          <div className="grid gap-3">
            {courses.map((course) => {
              const remaining = course.lectures.filter((l) => !imported.has(lectureKey(course.id, l.id)));
              return (
                <section
                  key={course.id}
                  aria-label={course.name}
                  className="rounded-xl border border-border bg-muted/30 p-3"
                >
                  <div className="mb-2 flex flex-wrap items-center gap-2">
                    <h4 className="text-sm font-semibold">{course.name}</h4>
                    <span className="tabular-nums text-[11px] text-muted-foreground">
                      {t("studyTracker.curriculum.lectureCount", { count: course.lectures.length })}
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      className="ms-auto h-7 text-xs"
                      disabled={remaining.length === 0}
                      onClick={() => importWhole(course)}
                    >
                      <Plus className="size-3.5" />
                      {t("studyTracker.curriculum.importAll")}
                    </Button>
                  </div>
                  <ul className="grid gap-1.5">
                    {course.lectures.map((lecture) => {
                      const isImported = imported.has(lectureKey(course.id, lecture.id));
                      const links = (lecture.links ?? []).map(curriculumLinkToTracker);
                      return (
                        <li
                          key={lecture.id}
                          className={cn(
                            "rounded-lg border bg-card p-2.5 transition-colors",
                            isImported ? "border-border/60 opacity-70" : "border-border hover:border-primary/40",
                          )}
                        >
                          <div className="flex items-start gap-2">
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-[13px] font-medium">{lecture.name}</p>
                              {(lecture.date || links.length > 0) && (
                                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                  {lecture.date && (
                                    <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                                      <CalendarDays className="size-3" aria-hidden />
                                      <span className="tabular-nums">
                                        {parseDueDate(lecture.date).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
                                      </span>
                                    </span>
                                  )}
                                  {links.slice(0, 3).map((link, idx) => (
                                    <LinkChip key={`${lecture.id}-${link.kind}-${idx}`} link={link} />
                                  ))}
                                  {links.length > 3 && (
                                    <span className="text-[11px] text-muted-foreground">+{links.length - 3}</span>
                                  )}
                                </div>
                              )}
                            </div>
                            {isImported ? (
                              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-success-soft px-2 py-0.5 text-[11px] font-medium text-success" title={t("studyTracker.curriculum.alreadyImported")}>
                                <Check className="size-3" strokeWidth={3} />
                                {t("studyTracker.curriculum.imported")}
                              </span>
                            ) : (
                              <Button
                                variant="outline"
                                size="sm"
                                className="h-7 shrink-0 text-xs"
                                onClick={() => importOne(course, lecture)}
                              >
                                <Plus className="size-3.5" />
                                {t("studyTracker.curriculum.add")}
                              </Button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              );
            })}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
