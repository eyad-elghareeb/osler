"use client";

/**
 * Notifications settings — Web Push for iPhone/iPad, Android, desktop.
 *
 * Two student events: new content/exam published, and a due-review
 * reminder at a time the student chooses here (there is no default
 * time). Staff who hold a people queue additionally choose per-event
 * admin alerts (ticket, registration, sign-in, semester request) in
 * the card below — the server decides who sees it. The
 * subscription itself is the browser's; this section asks permission,
 * subscribes with the instance VAPID key, and posts the subscription
 * to the Worker. iOS only delivers push to an installed (Home Screen)
 * app, so a non-standalone iOS browser gets the install hint instead
 * of a button that cannot work.
 */

import * as React from "react";
import { Bell, BellOff, BellRing, Clock3, Flag, GraduationCap, LifeBuoy, LogIn, MessagesSquare, Newspaper, ShieldCheck, Smartphone, UserPlus } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { clearPushSubscriptionStash, pushConfig, pushSaveAdminPreferences, pushSavePreferences, pushSubscribe, pushTest, pushUnsubscribe, type AdminPushEvents } from "@/lib/osler/cloud";
import { ToggleSwitch } from "@/components/osler/settings/backup-native-section";

function vapidKeyBytes(base64url: string): Uint8Array {
  const padded = base64url.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (base64url.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

export function NotificationsSettingsSection() {
  const { t } = useI18n();
  const [state, setState] = React.useState<"loading" | "unsupported" | "ios-install" | "not-configured" | "error" | "off" | "on" | "denied">("loading");
  const [contentEnabled, setContentEnabled] = React.useState(true);
  const [reviewEnabled, setReviewEnabled] = React.useState(false);
  const [reminderTime, setReminderTime] = React.useState("");
  const [adminEvents, setAdminEvents] = React.useState<AdminPushEvents | null>(null);
  const [adminEventKinds, setAdminEventKinds] = React.useState<Array<keyof AdminPushEvents> | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);
  const saveGenerationRef = React.useRef(0);
  const saveQueueRef = React.useRef<Promise<boolean>>(Promise.resolve(true));

  const refresh = React.useCallback(async () => {
    const standalone = window.matchMedia("(display-mode: standalone)").matches
      || (navigator as { standalone?: boolean }).standalone === true;
    const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
      setState(ios && !standalone ? "ios-install" : "unsupported");
      return;
    }
    if (ios && !standalone) { setState("ios-install"); return; }
    try {
      const config = await pushConfig();
      if (!config.enabled || !config.publicKey) { setState("not-configured"); return; }
      setAdminEvents(config.adminEvents ?? null);
      setAdminEventKinds(config.adminEventKinds ?? null);
      if (config.preferences) {
        setContentEnabled(config.preferences.contentEnabled);
        setReviewEnabled(config.preferences.reviewEnabled);
        setReminderTime(config.preferences.reminderTime ?? "");
      }
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      if (Notification.permission === "denied") setState("denied");
      else setState(subscription ? "on" : "off");
    } catch {
      // Offline or a Worker error is not "not set up on this instance":
      // say it failed and offer a retry instead of a dead end.
      setState("error");
    }
  }, []);

  React.useEffect(() => { void refresh(); }, [refresh]);

  const savePrefsNow = async (next: { contentEnabled: boolean; reviewEnabled: boolean; reminderTime: string }, generation: number): Promise<boolean> => {
    try {
      await pushSavePreferences({
      contentEnabled: next.contentEnabled,
      reviewEnabled: next.reviewEnabled && next.reminderTime !== "",
      reminderTime: next.reminderTime || null,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        language: document.documentElement.lang === "ar" ? "ar" : "en",
      });
      if (generation === saveGenerationRef.current) setMessage(null);
      return true;
    } catch {
      if (generation !== saveGenerationRef.current) return true; // superseded; newer save owns state
      setMessage(t("settings.notifications.failed"));
      return false;
    }
  };

  const savePrefs = (next: { contentEnabled: boolean; reviewEnabled: boolean; reminderTime: string }): Promise<boolean> => {
    const generation = ++saveGenerationRef.current;
    const run = saveQueueRef.current.then(() => savePrefsNow(next, generation), () => savePrefsNow(next, generation));
    saveQueueRef.current = run;
    return run;
  };

  const toggleAdminEvent = async (event: keyof AdminPushEvents) => {
    if (!adminEvents) return;
    const next = !adminEvents[event];
    setAdminEvents({ ...adminEvents, [event]: next });
    try {
      setAdminEvents(await pushSaveAdminPreferences({ [event]: next }));
      haptic("selection");
    } catch {
      setAdminEvents((current) => (current ? { ...current, [event]: !next } : current));
      setMessage(t("settings.notifications.failed"));
    }
  };

  const enable = async () => {
    setBusy(true); setMessage(null);
    try {
      const config = await pushConfig();
      if (!config.publicKey) { setState("not-configured"); return; }
      const permission = await Notification.requestPermission();
      if (permission !== "granted") { setState(permission === "denied" ? "denied" : "off"); return; }
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: vapidKeyBytes(config.publicKey) as BufferSource,
      });
      await pushSubscribe(subscription.toJSON());
      const prefsOk = await savePrefs({ contentEnabled, reviewEnabled, reminderTime });
      if (!prefsOk) return;
      haptic("success");
      setState("on");
    } catch {
      setMessage(t("settings.notifications.failed"));
    } finally { setBusy(false); }
  };

  const disable = async () => {
    setBusy(true);
    await saveQueueRef.current.catch(() => false);
    try {
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      if (subscription) await pushUnsubscribe(subscription.endpoint).catch(() => {});
      // Turning notifications off must also drop any rotated
      // subscription the service worker stashed, or the next app
      // open would silently re-subscribe this device.
      await clearPushSubscriptionStash();
      await subscription?.unsubscribe().catch(() => {});
      haptic("selection");
      setState("off");
    } finally { setBusy(false); }
  };

  const sendTest = async () => {
    setBusy(true); setMessage(null);
    try {
      const result = await pushTest();
      setMessage(result.ok ? t("settings.notifications.testSent") : t("settings.notifications.failed"));
      haptic(result.ok ? "success" : "error");
    } catch {
      setMessage(t("settings.notifications.failed"));
    } finally { setBusy(false); }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 mb-2">
        <Bell className="size-5 text-primary" />
        <div>
          <h2 className="text-base font-semibold">{t("settings.section.notifications")}</h2>
          <p className="text-xs text-muted-foreground">{t("settings.section.notifications.desc")}</p>
        </div>
      </div>

      <Card className="flex flex-row items-start gap-3 p-5">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          {state === "on" ? <BellRing className="size-4" /> : <BellOff className="size-4" />}
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold">{t("settings.notifications.title")}</h3>
          <p className="mt-1 text-xs text-muted-foreground">{t("settings.notifications.desc")}</p>
          {state === "ios-install" && (
            <p className="mt-3 flex items-start gap-2 text-xs text-muted-foreground">
              <Smartphone className="mt-0.5 size-4 shrink-0" /> {t("settings.notifications.iosInstall")}
            </p>
          )}
          {state === "unsupported" && <p className="mt-3 text-xs text-muted-foreground">{t("settings.notifications.unsupported")}</p>}
          {state === "not-configured" && <p className="mt-3 text-xs text-muted-foreground">{t("settings.notifications.notConfigured")}</p>}
          {state === "denied" && <p className="mt-3 text-xs text-muted-foreground">{t("settings.notifications.denied")}</p>}
          {state === "error" && <p className="mt-3 text-xs text-muted-foreground">{t("settings.notifications.failed")}</p>}
          {state === "loading" && <p className="mt-3 text-xs text-muted-foreground" role="status">{t("common.loading")}</p>}
          {message && <p className="mt-3 text-xs text-muted-foreground" role="status">{message}</p>}
          <div className="mt-4 flex flex-wrap gap-2">
            {(state === "off") && (
              <Button size="sm" className="min-h-11" loading={busy} onClick={() => void enable()}>{t("settings.notifications.enable")}</Button>
            )}
            {(state === "error" || state === "denied") && (
              <Button size="sm" variant="outline" className="min-h-11" onClick={() => void refresh()}>{t("notif.retry")}</Button>
            )}
            {state === "on" && (
              <>
                <Button size="sm" variant="outline" className="min-h-11 flex-1" loading={busy} onClick={() => void sendTest()}>{t("settings.notifications.test")}</Button>
                <Button size="sm" variant="ghost" className="min-h-11 flex-1" disabled={busy} onClick={() => void disable()}>{t("settings.notifications.disable")}</Button>
              </>
            )}
          </div>
        </div>
      </Card>

      {state === "on" && (
        <>
          <Card className="flex flex-row items-start gap-3 p-5">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Newspaper className="size-4" />
            </div>
            <div className="min-w-0 flex-1">
              <h3 className="text-sm font-semibold">{t("settings.notifications.content.title")}</h3>
              <p className="mt-1 text-xs text-muted-foreground">{t("settings.notifications.content.desc")}</p>
            </div>
            <ToggleSwitch
              checked={contentEnabled}
              label={t("settings.notifications.content.title")}
              onChange={() => {
                const next = !contentEnabled;
                setContentEnabled(next);
                void savePrefs({ contentEnabled: next, reviewEnabled, reminderTime }).then((ok) => {
                  if (!ok) setContentEnabled(!next);
                });
              }}
            />
          </Card>

          <Card className="flex flex-row items-start gap-3 p-5">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Clock3 className="size-4" />
            </div>
            <div className="min-w-0 flex-1">
              <h3 className="text-sm font-semibold">{t("settings.notifications.review.title")}</h3>
              <p className="mt-1 text-xs text-muted-foreground">{t("settings.notifications.review.desc")}</p>
              <label className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
                {t("settings.notifications.review.time")}
                <input
                  type="time"
                  value={reminderTime}
                  onChange={(event) => {
                    const next = event.target.value;
                    const previous = reminderTime;
                    setReminderTime(next);
                    if (next) setReviewEnabled(true);
                    void savePrefs({ contentEnabled, reviewEnabled: next !== "", reminderTime: next }).then((ok) => {
                      if (!ok) { setReminderTime(previous); setReviewEnabled(previous !== "" && reviewEnabled); }
                    });
                  }}
                  className="min-h-11 rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              </label>
              {!reminderTime && <p className="mt-2 text-xs text-muted-foreground">{t("settings.notifications.review.pickTime")}</p>}
            </div>
            <ToggleSwitch
              checked={reviewEnabled && reminderTime !== ""}
              disabled={reminderTime === ""}
              label={t("settings.notifications.review.title")}
              onChange={() => {
                const next = !reviewEnabled;
                setReviewEnabled(next);
                void savePrefs({ contentEnabled, reviewEnabled: next, reminderTime }).then((ok) => {
                  if (!ok) setReviewEnabled(!next);
                });
              }}
            />
          </Card>
        </>
      )}

      {adminEvents && state !== "not-configured" && (
        <Card className="p-5">
          <div className="flex items-start gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <ShieldCheck className="size-4" />
            </div>
            <div className="min-w-0 flex-1">
              <h3 className="text-sm font-semibold">{t("settings.notifications.admin.title")}</h3>
              <p className="mt-1 text-xs text-muted-foreground">{t("settings.notifications.admin.desc")}</p>
            </div>
          </div>
          <div className="mt-4 space-y-4">
            {([
              ["ticketCreated", LifeBuoy],
              ["ticketReply", MessagesSquare],
              ["userRegistered", UserPlus],
              ["userLogin", LogIn],
              ["semesterRequest", GraduationCap],
              ["questionFlagged", Flag],
            ] as const).filter(([event]) => !adminEventKinds || adminEventKinds.includes(event)).map(([event, Icon]) => (
              <div key={event} className="flex items-start gap-3">
                <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                  <Icon className="size-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <h4 className="text-sm font-semibold">{t(`settings.notifications.admin.${event}`)}</h4>
                  <p className="mt-1 text-xs text-muted-foreground">{t(`settings.notifications.admin.${event}.desc`)}</p>
                </div>
                <ToggleSwitch
                  checked={adminEvents[event]}
                  label={t(`settings.notifications.admin.${event}`)}
                  onChange={() => void toggleAdminEvent(event)}
                />
              </div>
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}
