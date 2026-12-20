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
 * This is the missing surface: a toolbar button that shows the caller's own
 * objects awaiting a verdict or turned down, with the reason inline, linking
 * straight to the editor.
 *
 * It lives in the toolbar, not as a banner above it. As a full-width section
 * it permanently displaced the breadcrumb row and the primary actions on every
 * visit, which is a real cost for a panel that is idle on most days. Now the
 * cost when idle is one icon button; the cost when there IS a verdict is a
 * count badge on it.
 *
 * Full admins see it too — they author content as well — but the Review
 * Queue already covers their submitted work, so it is capped to the most
 * recent handful to stay out of the way.
 */

import * as React from "react";
import { useRouter } from "next/navigation";
import { AlertCircle, CheckCircle2, Clock, Send, Inbox } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { ContentObject } from "@/components/osler/admin/admin-api";
import { CATEGORIES } from "./types";

/** How many rows to show before "N more in the tree" takes over. */
const MAX_ROWS = 5;

export function MyWorkButton({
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
  const [open, setOpen] = React.useState(false);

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
  // submissions all shipped has no confirmation anything ever landed.
  // Read-only verdict visibility for content_admins who never see the Review
  // queue. (Approving publishes directly, so "published" is the approved
  // state.)
  const decided = React.useMemo(
    () =>
      mine
        .filter((o) => o.status === "published")
        .slice()
        .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))
        .slice(0, 3),
    [mine],
  );

  const openEditor = (id: string) => {
    haptic("light");
    setOpen(false);
    router.push(`/admin/content?id=${encodeURIComponent(id)}`);
  };

  const shown = pending.slice(0, MAX_ROWS);
  const overflow = pending.length - shown.length;
  const actionCount = pending.length;

  const icon = rejected.length > 0 ? AlertCircle : awaiting.length > 0 ? Clock : Inbox;

  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        haptic("selection");
        setOpen(o);
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="iconSm"
          aria-label={t("admin.studio.myWork", { count: String(actionCount) })}
          className={cn(
            "relative shrink-0",
            rejected.length > 0
              ? "text-destructive hover:bg-destructive-soft hover:text-destructive"
              : actionCount > 0
                ? "text-warning hover:bg-warning-soft hover:text-warning"
                : "text-muted-foreground hover:bg-muted",
          )}
        >
          {React.createElement(icon, { className: "size-3.5" })}
          {actionCount > 0 && (
            <span className="absolute -top-0.5 -end-0.5 flex min-w-[15px] items-center justify-center rounded-full bg-destructive px-1 text-2xs font-bold leading-[15px] text-destructive-foreground">
              {actionCount > 9 ? "9+" : actionCount}
            </span>
          )}
        </Button>
      </PopoverTrigger>

      <PopoverContent align="start" className="w-[min(22rem,calc(100vw-2rem))] p-0">
        <header className="flex items-center gap-2 border-b border-border px-3 py-2.5">
          <h3 className="text-sm font-semibold">{t("admin.studio.myWork")}</h3>
          <span className="text-xs text-muted-foreground">
            {rejected.length > 0 && (
              <span className="text-destructive">
                {t("admin.studio.myWorkRejected", { count: String(rejected.length) })}
              </span>
            )}
            {rejected.length > 0 && awaiting.length > 0 && " · "}
            {awaiting.length > 0 && t("admin.studio.myWorkPending", { count: String(awaiting.length) })}
            {pending.length === 0 && (
              <span className="text-success">{t("admin.studio.myWorkDecided")}</span>
            )}
          </span>
        </header>

        <div className="max-h-80 overflow-y-auto osler-scroll-y">
          {shown.length === 0 && decided.length === 0 ? (
            <p className="px-3 py-4 text-center text-xs text-muted-foreground">
              {t("admin.studio.myWorkClear")}
            </p>
          ) : (
            <ul>
              {shown.map((o) => (
                <li key={o.id} className="border-b border-border last:border-b-0">
                  <button
                    type="button"
                    onClick={() => openEditor(o.id)}
                    className="group flex w-full items-start gap-2.5 px-3 py-2.5 text-start transition-colors hover:bg-muted/40 active:bg-muted/60"
                  >
                    <span
                      className={cn(
                        "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md",
                        o.status === "rejected"
                          ? "bg-destructive-soft text-destructive"
                          : "bg-warning-soft text-warning",
                      )}
                    >
                      {o.status === "rejected" ? <AlertCircle className="size-3" /> : <Clock className="size-3" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-baseline gap-x-2">
                        <span className="truncate text-sm font-medium group-hover:text-primary-bright">
                          {o.title || t("admin.studio.untitled")}
                        </span>
                        <span className="text-2xs text-muted-foreground">{categoryLabel(o, t)}</span>
                      </span>
                      {o.status === "rejected" ? (
                        <span className="mt-0.5 block text-xs leading-relaxed text-destructive">
                          {o.rejection_reason || t("admin.studio.myWorkNoReason")}
                        </span>
                      ) : (
                        <span className="mt-0.5 block text-xs text-muted-foreground">
                          {t("admin.studio.myWorkAwaiting")}
                        </span>
                      )}
                    </span>
                    <span className="mt-0.5 flex shrink-0 items-center text-muted-foreground">
                      {o.status === "rejected" ? <Send className="size-3" /> : <span className="text-2xs">→</span>}
                    </span>
                  </button>
                </li>
              ))}

              {overflow > 0 && (
                <li className="px-3 py-2 text-xs text-muted-foreground">
                  {t("admin.studio.myWorkOverflow", { count: String(overflow) })}
                </li>
              )}

              {decided.length > 0 && (
                <li className="border-t border-border bg-success-soft/40">
                  <p className="px-3 pt-2 text-2xs font-semibold uppercase tracking-wider text-success">
                    {t("admin.studio.myWorkDecided")}
                  </p>
                  <ul>
                    {decided.map((o) => (
                      <li key={o.id}>
                        <button
                          type="button"
                          onClick={() => openEditor(o.id)}
                          className="group flex w-full items-start gap-2.5 px-3 py-2 text-start transition-colors hover:bg-muted/40 active:bg-muted/60"
                        >
                          <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md bg-success-soft text-success">
                            <CheckCircle2 className="size-3" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex flex-wrap items-baseline gap-x-2">
                              <span className="truncate text-sm font-medium group-hover:text-primary-bright">
                                {o.title || t("admin.studio.untitled")}
                              </span>
                              <span className="text-2xs text-muted-foreground">{categoryLabel(o, t)}</span>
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
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function categoryLabel(o: ContentObject, t: (k: never) => string): string {
  const type = o.content_type === "mixed" || o.content_type === "bank" || o.content_type === "written" || o.content_type === "exam" ? "quiz" : o.content_type;
  const cat = CATEGORIES.find((c) => c.contentType === type);
  return cat ? t(cat.labelKey as never) : o.content_type;
}
