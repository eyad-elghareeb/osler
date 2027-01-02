"use client";

import * as React from "react";
import { BellRing, Loader2, Megaphone, RefreshCw, Send, Trash2, UserSearch } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { EmptyState, SectionHeading } from "@/components/osler/ui-primitives";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { randomId } from "@/lib/osler/random";
import {
  adminApi,
  errText,
  type AdminUser,
} from "@/components/osler/admin/admin-api";
import { AdminApiError } from "@/components/osler/admin/admin-api/transport";
import { OptInBlock, useAutoPrime } from "@/components/osler/admin/opt-in-data";
import { dateLocale, type UiLang } from "@/lib/osler/i18n";
import {
  ANNOUNCEMENTS_R2_KEY,
  NOTIF_SETTINGS_R2_KEY,
  invalidateNotificationSettings,
  type Announcement,
} from "@/lib/osler/notifications";

function formatDate(ts: number, lang: UiLang): string {
  return new Date(ts).toLocaleString(dateLocale(lang), { dateStyle: "medium", timeStyle: "short" });
}

async function readAnnouncements(): Promise<Announcement[]> {
  try {
    const r = await adminApi.getR2Content(ANNOUNCEMENTS_R2_KEY);
    const doc = JSON.parse(r.body) as { announcements?: unknown };
    if (!Array.isArray(doc.announcements)) return [];
    return (doc.announcements as Announcement[]).filter(
      (a) => a && typeof a.id === "string" && typeof a.title === "string",
    );
  } catch (err) {
    // Missing file (never published) reads as empty, never a failure —
    // anything else is a real load error the caller must surface.
    if (err instanceof AdminApiError && err.status === 404) return [];
    throw err;
  }
}

/**
 * Admin → users broadcast. Announcements are stored as a single public JSON
 * file (`content-files/notifications/announcements.json`) through the
 * existing R2 upload endpoint and served through the existing public content
 * endpoint — students pick them up in the notification center on their next
 * poll, with zero worker changes.
 */
export function NotificationsAdmin() {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const [items, setItems] = React.useState<Announcement[] | null>(null);
  const [title, setTitle] = React.useState("");
  const [titleAr, setTitleAr] = React.useState("");
  const [body, setBody] = React.useState("");
  const [bodyAr, setBodyAr] = React.useState("");
  const [publishing, setPublishing] = React.useState(false);
  const [deletingId, setDeletingId] = React.useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = React.useState<Announcement | null>(null);
  const [loadError, setLoadError] = React.useState(false);
  // Deferred: the announcements + notifications-settings reads wait for a
  // click, like every admin surface.
  const [primed, setPrimed] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  // Optional single-user target (username). Blank = broadcast to everyone.
  // The match must resolve to a real user before publishing so a typo can't
  // send the announcement into the void.
  const [target, setTarget] = React.useState("");
  const [targetFound, setTargetFound] = React.useState<AdminUser | null>(null);
  const [targetState, setTargetState] = React.useState<"idle" | "checking" | "found" | "missing">("idle");
  // New-content alerts preference (null = still loading; missing file reads
  // as enabled — publishing silently must be a deliberate choice).
  const [alertsEnabled, setAlertsEnabled] = React.useState<boolean | null>(null);
  const [savingAlerts, setSavingAlerts] = React.useState(false);

  const load = React.useCallback(() => {
    setItems(null);
    setLoadError(false);
    readAnnouncements()
      .then((list) => { setItems([...list].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))); setFailed(false); })
      .catch(() => {
        setItems([]);
        setLoadError(true);
        setFailed(true);
      });
    adminApi
      .getR2Content(NOTIF_SETTINGS_R2_KEY)
      .then((r) => {
        try {
          const doc = JSON.parse(r.body) as { contentAlertsEnabled?: unknown };
          setAlertsEnabled(doc.contentAlertsEnabled !== false);
        } catch {
          setAlertsEnabled(true);
        }
      })
      .catch(() => setAlertsEnabled(true));
  }, []);

  React.useEffect(() => {
    if (!primed) return;
    load();
  }, [load, primed]);

  // Debounced username resolution for the target field (exact match,
  // case-insensitive). A lookup failure leaves the field unvalidated
  // ("idle") rather than claiming the user is missing.
  React.useEffect(() => {
    const name = target.trim();
    if (!name) {
      setTargetState("idle");
      setTargetFound(null);
      return;
    }
    setTargetState("checking");
    // Drop the previously resolved user immediately — publishing during the
    // debounce must not target the old account.
    setTargetFound(null);
    let live = true;
    const timer = setTimeout(() => {
      adminApi
        .users(1, name, {}, 5)
        .then((page) => {
          if (!live) return;
          const exact = page.users.find((u) => u.username.toLowerCase() === name.toLowerCase()) ?? null;
          setTargetFound(exact);
          setTargetState(exact ? "found" : "missing");
        })
        .catch(() => {
          if (!live) return;
          setTargetFound(null);
          setTargetState("idle");
        });
    }, 400);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [target]);

  const persist = async (list: Announcement[]) => {
    await adminApi.uploadFile(ANNOUNCEMENTS_R2_KEY, JSON.stringify({ announcements: list }, null, 2));
  };

  const publish = async () => {
    if (!title.trim() || !body.trim()) {
      haptic("warning");
      toast({ title: t("admin.notif.requiredError"), variant: "destructive" });
      return;
    }
    const targetName = target.trim();
    if (targetName && (
      targetState !== "found"
      || !targetFound
      || targetFound.username.toLowerCase() !== targetName.toLowerCase()
    )) {
      haptic("warning");
      toast({ title: t("admin.notif.targetInvalidError"), variant: "destructive" });
      return;
    }
    setPublishing(true);
    try {
      const current = await readAnnouncements();
      const entry: Announcement = {
        id: randomId(),
        title: title.trim(),
        ...(titleAr.trim() ? { titleAr: titleAr.trim() } : {}),
        body: body.trim(),
        ...(bodyAr.trim() ? { bodyAr: bodyAr.trim() } : {}),
        // Canonical server-side spelling so delivery matching is exact.
        ...(targetFound ? { targetUsername: targetFound.username } : {}),
        createdAt: Date.now(),
      };
      await persist([entry, ...current]);
      // Push too, not only in-app (Eyad, 2026-12-30). A queue failure
      // never unpublishes the announcement — it is reported plainly.
      const pushed = await adminApi.announcementPush({
        id: entry.id,
        title: entry.title,
        ...(entry.titleAr ? { titleAr: entry.titleAr } : {}),
        body: entry.body,
        ...(entry.bodyAr ? { bodyAr: entry.bodyAr } : {}),
        ...(entry.targetUsername ? { targetUsername: entry.targetUsername } : {}),
      }).then((r) => r.queued).catch(() => false);
      haptic(pushed ? "success" : "warning");
      toast({
        title: t(pushed ? "admin.notif.publishedToast" : "admin.notif.pushFailedToast"),
        ...(pushed ? {} : { variant: "destructive" as const }),
      });
      setTitle("");
      setTitleAr("");
      setBody("");
      setBodyAr("");
      setTarget("");
      load();
    } catch (err) {
      haptic("error");
      toast({ title: t("admin.notif.publishFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setPublishing(false);
    }
  };

  const remove = async (id: string) => {
    setDeletingId(id);
    try {
      const current = await readAnnouncements();
      await persist(current.filter((a) => a.id !== id));
      haptic("success");
      toast({ title: t("admin.notif.deletedToast") });
      load();
    } catch (err) {
      haptic("error");
      toast({ title: t("admin.notif.deleteFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setDeletingId(null);
    }
  };

  const setContentAlerts = async (next: boolean) => {
    setSavingAlerts(true);
    try {
      await adminApi.uploadFile(
        NOTIF_SETTINGS_R2_KEY,
        JSON.stringify({ contentAlertsEnabled: next }, null, 2),
      );
      invalidateNotificationSettings();
      setAlertsEnabled(next);
      haptic("success");
      toast({ title: t("admin.notif.alertsSaved") });
    } catch (err) {
      haptic("error");
      toast({ title: t("admin.notif.alertsSaveFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setSavingAlerts(false);
    }
  };

  // Deferred gate — after every hook so hook order never changes between
  // the prompt and the panel renders.
  useAutoPrime(() => setPrimed(true));
  if (!primed || failed) {
    return (
      <OptInBlock
        icon={Megaphone}
        title={t("admin.nav.notifications")}
        busy={primed && items === null}
        failed={primed}
        onAction={() => (primed ? load() : setPrimed(true))}
      />
    );
  }

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-border bg-card p-4 flex items-center gap-3">
        <span className="size-9 rounded-lg bg-primary-soft border border-primary/20 flex items-center justify-center shrink-0">
          <BellRing className="size-4 text-primary" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold">{t("admin.notif.alertsTitle")}</div>
          <p className="text-sm text-muted-foreground">{t("admin.notif.alertsDesc")}</p>
        </div>
        {alertsEnabled === null ? (
          <Loader2 className="size-4 animate-spin text-muted-foreground shrink-0" />
        ) : (
          <Switch
            checked={alertsEnabled}
            disabled={savingAlerts}
            onCheckedChange={(v) => void setContentAlerts(v)}
            aria-label={t("admin.notif.alertsTitle")}
          />
        )}
      </div>
      <div className="rounded-xl border border-border bg-card p-4 grid gap-3">
        <SectionHeading icon={Megaphone}>{t("admin.notif.composeTitle")}</SectionHeading>
        <p className="text-sm text-muted-foreground -mt-2">{t("admin.notif.hint")}</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="grid grid-cols-1 gap-1.5">
            <Label htmlFor="notif-title">{t("admin.notif.titleLabel")}</Label>
            <Input
              id="notif-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t("admin.notif.titlePlaceholder")}
              maxLength={120}
            />
          </div>
          <div className="grid grid-cols-1 gap-1.5">
            <Label htmlFor="notif-title-ar">{t("admin.notif.titleArLabel")}</Label>
            <Input
              id="notif-title-ar"
              value={titleAr}
              onChange={(e) => setTitleAr(e.target.value)}
              placeholder={t("admin.notif.titlePlaceholder")}
              maxLength={120}
              dir="auto"
            />
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="grid grid-cols-1 gap-1.5">
            <Label htmlFor="notif-body">{t("admin.notif.bodyLabel")}</Label>
            <Textarea
              id="notif-body"
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder={t("admin.notif.bodyPlaceholder")}
              rows={3}
              maxLength={1000}
            />
          </div>
          <div className="grid grid-cols-1 gap-1.5">
            <Label htmlFor="notif-body-ar">{t("admin.notif.bodyArLabel")}</Label>
            <Textarea
              id="notif-body-ar"
              value={bodyAr}
              onChange={(e) => setBodyAr(e.target.value)}
              placeholder={t("admin.notif.bodyPlaceholder")}
              rows={3}
              maxLength={1000}
              dir="auto"
            />
          </div>
        </div>
        <div className="grid grid-cols-1 gap-1.5">
          <Label htmlFor="notif-target">{t("admin.notif.targetLabel")}</Label>
          <div className="relative">
            <UserSearch className="absolute start-2.5 top-1/2 -translate-y-1/2 size-4 text-muted-foreground pointer-events-none" />
            <Input
              id="notif-target"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              placeholder={t("admin.notif.targetPlaceholder")}
              maxLength={64}
              dir="auto"
              className="ps-8"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
            />
          </div>
          {target.trim() && targetState === "checking" && (
            <p className="text-xs text-muted-foreground flex items-center gap-1.5">
              <Loader2 className="size-3 animate-spin" />
              {t("admin.notif.targetChecking")}
            </p>
          )}
          {target.trim() && targetState === "found" && targetFound && (
            <p className="text-xs text-success font-medium">
              {t("admin.notif.targetFound", { name: targetFound.displayName || targetFound.username })}
            </p>
          )}
          {target.trim() && targetState === "missing" && (
            <p className="text-xs text-destructive font-medium">{t("admin.notif.targetMissing")}</p>
          )}
          <p className="text-xs text-muted-foreground">{t("admin.notif.targetHint")}</p>
        </div>
        <div className="flex justify-end">
          <Button
            onClick={() => { haptic("selection"); void publish(); }}
            loading={publishing}
            disabled={!title.trim() || !body.trim() || (!!target.trim() && targetState === "checking")}
          >
            {!publishing && <Send className="size-4" />}
            {t("admin.notif.publish")}
          </Button>
        </div>
      </div>

      <SectionHeading>{t("admin.notif.history")}</SectionHeading>

      {items === null ? (
        <div className="py-16 flex items-center justify-center">
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
        </div>
      ) : loadError ? (
        <EmptyState
          icon={Megaphone}
          title={t("admin.notif.loadFailed")}
          description={t("admin.notif.loadFailedDesc")}
          actions={
            <Button size="sm" variant="outline" onClick={() => { haptic("selection"); load(); }}>
              <RefreshCw className="me-1.5 size-3.5" />
              {t("common.refresh")}
            </Button>
          }
        />
      ) : items.length === 0 ? (
        <EmptyState
          icon={Megaphone}
          title={t("admin.notif.empty")}
          description={t("admin.notif.emptyDesc")}
        />
      ) : (
        <div className="space-y-2">
          {items.map((a) => (
            <div
              key={a.id}
              className="flex items-start gap-3 rounded-xl border border-border bg-card p-4"
            >
              <span className="size-9 rounded-lg bg-primary-soft border border-primary/20 flex items-center justify-center shrink-0">
                <Megaphone className="size-4 text-primary" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold break-words">
                  {lang === "ar" && a.titleAr ? a.titleAr : a.title}
                  {a.titleAr && a.title && (
                    <span className="block text-xs font-normal text-muted-foreground mt-0.5">
                      {lang === "ar" ? a.title : a.titleAr}
                    </span>
                  )}
                </div>
                <p className="mt-1 text-sm text-muted-foreground whitespace-pre-wrap break-words" dir="auto">
                  {lang === "ar" && a.bodyAr ? a.bodyAr : a.body}
                </p>
                <div className="mt-1 flex items-center gap-2 flex-wrap text-xs text-muted-foreground tabular-nums">
                  <span>{formatDate(a.createdAt, lang)}</span>
                  {a.targetUsername && (
                    <span className="inline-flex items-center gap-1 rounded-md border border-info/30 bg-info-soft px-1.5 py-0.5 font-medium text-info">
                      <UserSearch className="size-3" />
                      <span dir="auto">@{a.targetUsername}</span>
                    </span>
                  )}
                </div>
              </div>
              <Button
                variant="ghost"
                size="iconSm"
                onClick={() => { haptic("selection"); setDeleteTarget(a); }}
                disabled={deletingId === a.id}
                aria-label={t("admin.notif.delete")}
                title={t("admin.notif.delete")}
                className="shrink-0 text-muted-foreground hover:text-destructive"
              >
                {deletingId === a.id ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Trash2 className="size-4" />
                )}
              </Button>
            </div>
          ))}
        </div>
      )}

      <AlertDialog open={deleteTarget !== null} onOpenChange={(o) => { if (!o && !deletingId) setDeleteTarget(null); }}>
        <AlertDialogContent className="p-4 sm:p-6">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("admin.notif.confirmDeleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget ? (lang === "ar" && deleteTarget.titleAr ? deleteTarget.titleAr : deleteTarget.title) : ""}
              {" — "}
              {t("admin.notif.confirmDeleteBody")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (!deleteTarget) return;
                const id = deleteTarget.id;
                setDeleteTarget(null);
                void remove(id);
              }}
              disabled={deletingId !== null}
              className={buttonVariants({ variant: "destructive" })}
            >
              {t("admin.notif.confirmDeleteAction")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
