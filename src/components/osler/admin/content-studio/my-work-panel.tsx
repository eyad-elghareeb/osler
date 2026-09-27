"use client";

/**
 * "My work" — the review feedback loop for a content author.
 *
 * A `content_admin` submits work and then has no signal a verdict exists.
 * Rejection writes a status, a reason, and an audit row, and nothing ever
 * surfaces them: no nav badge, no toast, no email, no notification (the
 * notification centre is a *student* broadcast tool). The only route to the
 * reason was opening the object in the editor, after switching the toolbar
 * filter to "rejected", then hunting through a drafts folder that also
 * contains every other author's work.
 *
 * This panel is the missing surface. It lists the caller's own objects that
 * are awaiting a verdict or were turned down, shows the reason inline, and
 * links straight to the editor. It collapses to nothing once there is no
 * work outstanding, so it costs no attention on a clean day.
 *
 * Full admins see it too — they author content as well — but the Review
 * Queue already covers their submitted work, so it is capped to the most
 * recent handful to stay out of the way.
 */

import * as React from "react";
import { useRouter } from "next/navigation";
import { motion, AnimatePresence } from "framer-motion";
import { AlertCircle, CheckCircle2, ChevronRight, Clock, Inbox, Send } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import { MOTION_SPRING, MOTION_TRANSITION } from "@/lib/osler/motion";
import type { ContentObject } from "@/components/osler/admin/admin-api";
import { CATEGORIES } from "./types";

/** How many rows to show before "view all in the tree" takes over. */
const MAX_ROWS = 5;

export function MyWorkPanel({
  objects,
  userId,
}: {
  /** Every managed object the studio has loaded. */
  objects: ContentObject[];
  /** The caller's user id — matches `ContentObject.created_by`. */
  userId: string;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const [expanded, setExpanded] = React.useState(true);

  const mine = React.useMemo(
    () => objects.filter((o) => o.created_by === userId),
    [objects, userId],
  );

  // Rejected first: it is the only one that needs action, and burying it
  // under a pile of "waiting" rows is how a reason goes unread for a week.
  // The Worker returns these ordered by updated_at DESC, so without an
  // explicit sort a rejection from last week rendered below a pending item
  // touched two minutes ago — the exact burying this comment claims to stop.
  const pending = React.useMemo(
    () =>
      mine
        .filter((o) => o.status === "rejected" || o.status === "pending")
        .slice()
        .sort((a, b) => {
          const rank = (s: string) => (s === "rejected" ? 0 : 1);
          return rank(a.status) - rank(b.status) || (b.updated_at ?? 0) - (a.updated_at ?? 0);
        }),
    [mine],
  );

  const rejected = pending.filter((o) => o.status === "rejected");
  const awaiting = pending.filter((o) => o.status === "pending");

  // Recently published own work — without this, an author whose
  // submissions all shipped sees the panel vanish with no confirmation
  // anything ever landed. Read-only verdict visibility for content_admins
  // who never see the Review queue. (Approving publishes directly, so
  // "published" is the approved state.)
  const decided = React.useMemo(
    () =>
      mine
        .filter((o) => o.status === "published")
        .slice()
        .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))
        .slice(0, 3),
    [mine],
  );

  // Hide entirely when there is nothing to do and nothing recently decided.
  // A panel that renders "all clear" every day trains people to stop reading it.
  if (pending.length === 0 && decided.length === 0) return null;

  const shown = pending.slice(0, MAX_ROWS);
  const overflow = pending.length - shown.length;

  return (
    <section
      // Owns its own chrome and spacing, so the call site needs no wrapper.
      // The wrapper used to carry the border and padding unconditionally while
      // this returned null, leaving a dead 1px-ruled strip above the toolbar
      // on every day the author had nothing waiting.
      aria-label={t("admin.studio.myWork")}
      className={cn(
        "mx-3 mb-2.5 shrink-0 rounded-xl border bg-card sm:mx-4",
        rejected.length > 0
          ? "border-destructive/30"
          : pending.length > 0
            ? "border-warning/30"
            : "border-success/30",
      )}
    >
      <button
        type="button"
        onClick={() => {
          haptic("selection");
          setExpanded((v) => !v);
        }}
        aria-expanded={expanded}
        className="flex w-full items-center gap-2.5 px-4 py-3 text-start transition-colors hover:bg-muted/40"
      >
        <span
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded-lg",
            rejected.length > 0
              ? "bg-destructive-soft text-destructive"
              : pending.length > 0
                ? "bg-warning-soft text-warning"
                : "bg-success-soft text-success",
          )}
        >
          {rejected.length > 0 ? (
            <AlertCircle className="size-4" />
          ) : pending.length > 0 ? (
            <Clock className="size-4" />
          ) : (
            <CheckCircle2 className="size-4" />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold">{t("admin.studio.myWork")}</span>
          <span className="block text-xs text-muted-foreground">
            {rejected.length > 0 && (
              <span className="text-destructive">
                {t("admin.studio.myWorkRejected", { count: String(rejected.length) })}
              </span>
            )}
            {rejected.length > 0 && awaiting.length > 0 && " · "}
            {awaiting.length > 0 && t("admin.studio.myWorkPending", { count: String(awaiting.length) })}
            {pending.length === 0 && decided.length > 0 && (
              <span className="text-success">
                {t("admin.studio.myWorkDecided")}
              </span>
            )}
          </span>
        </span>
        <motion.span
          animate={{ rotate: expanded ? 90 : 0 }}
          transition={MOTION_SPRING.snappy}
          className="flex shrink-0 text-muted-foreground"
        >
          <ChevronRight className="size-4" />
        </motion.span>
      </button>

      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div
            key="body"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            // Height is fine here: the body is at most a handful of short
            // rows, unlike the item editors where it holds a Milkdown tree.
            transition={MOTION_TRANSITION.quick}
            className="overflow-hidden"
          >
            <ul className="border-t border-border">
              {shown.map((o) => (
                <li key={o.id} className="border-b border-border last:border-b-0">
                  <button
                    type="button"
                    onClick={() => {
                      haptic("light");
                      router.push(`/admin/content?id=${encodeURIComponent(o.id)}`);
                    }}
                    className="group flex w-full items-start gap-3 px-4 py-3 text-start transition-colors hover:bg-muted/40"
                  >
                    <span
                      className={cn(
                        "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md",
                        o.status === "rejected"
                          ? "bg-destructive-soft text-destructive"
                          : "bg-warning-soft text-warning",
                      )}
                    >
                      {o.status === "rejected" ? <AlertCircle className="size-3.5" /> : <Clock className="size-3.5" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-baseline gap-x-2">
                        <span className="truncate text-sm font-medium group-hover:text-primary">
                          {o.title || t("admin.studio.untitled")}
                        </span>
                        <span className="text-[11px] text-muted-foreground">
                          {categoryLabel(o, t)}
                        </span>
                      </span>
                      {o.status === "rejected" ? (
                        <span className="mt-1 block text-xs leading-relaxed text-destructive">
                          {o.rejection_reason || t("admin.studio.myWorkNoReason")}
                        </span>
                      ) : (
                        <span className="mt-1 block text-xs text-muted-foreground">
                          {t("admin.studio.myWorkAwaiting")}
                        </span>
                      )}
                    </span>
                    <span className="mt-0.5 flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100">
                      {o.status === "rejected" && <Send className="size-3" />}
                      <ChevronRight className="size-3.5 rtl-flip-x" />
                    </span>
                  </button>
                </li>
              ))}
              {overflow > 0 && (
                <li className="px-4 py-2.5 text-xs text-muted-foreground">
                  {t("admin.studio.myWorkOverflow", { count: String(overflow) })}
                </li>
              )}
              {decided.length > 0 && (
                <li className="border-t border-border bg-success-soft/40">
                  <p className="px-4 pt-2.5 text-[11px] font-semibold uppercase tracking-wider text-success">
                    {t("admin.studio.myWorkDecided")}
                  </p>
                  <ul>
                    {decided.map((o) => (
                      <li key={o.id}>
                        <button
                          type="button"
                          onClick={() => {
                            haptic("light");
                            router.push(`/admin/content?id=${encodeURIComponent(o.id)}`);
                          }}
                          className="group flex w-full items-start gap-3 px-4 py-2.5 text-start transition-colors hover:bg-muted/40"
                        >
                          <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-success-soft text-success">
                            <CheckCircle2 className="size-3.5" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex flex-wrap items-baseline gap-x-2">
                              <span className="truncate text-sm font-medium group-hover:text-primary">
                                {o.title || t("admin.studio.untitled")}
                              </span>
                              <span className="text-[11px] text-muted-foreground">
                                {categoryLabel(o, t)}
                              </span>
                            </span>
                            <span className="mt-0.5 block text-xs text-muted-foreground">
                              {t("admin.studio.myWorkApproved")}
                            </span>
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </li>
              )}
            </ul>
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}

function categoryLabel(o: ContentObject, t: (k: never) => string): string {
  const cat = CATEGORIES.find((c) => c.contentType === o.content_type);
  return cat ? t(cat.labelKey as never) : o.content_type;
}
