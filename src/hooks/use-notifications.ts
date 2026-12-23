"use client";

import * as React from "react";
import {
  dismissNotification,
  readNotificationsState,
  markAllNotificationsRead,
  markNotificationRead,
  markThreadNotificationsRead,
  refreshNotifications,
  startNotificationsSync,
  subscribeNotifications,
  type OslerNotification,
} from "@/lib/osler/notifications";

/**
 * Reactive view of the notification center. Starts the background pollers on
 * first mount (idempotent) and re-reads the store on every change event.
 */
export function useNotifications() {
  const [items, setItems] = React.useState<OslerNotification[]>([]);
  const [loading, setLoading] = React.useState(true);
  // True when the store could not be read. An empty list is then "we do not
  // know", not "you're all caught up".
  const [readFailed, setReadFailed] = React.useState(false);

  React.useEffect(() => {
    let live = true;
    startNotificationsSync();
    const reload = () => {
      readNotificationsState()
        .then((state) => {
          if (!live) return;
          setItems(state.items);
          setReadFailed(state.failed);
        })
        .catch(() => {
          if (live) setReadFailed(true);
        });
    };
    readNotificationsState()
      .then((state) => {
        if (!live) return;
        setItems(state.items);
        setReadFailed(state.failed);
      })
      .catch(() => {
        if (live) setReadFailed(true);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    const off = subscribeNotifications(reload);
    // The store can change without a notifications event: cloud-sync import
    // lands notification keys via `osler-settings-changed`, and a second tab
    // shares the same IndexedDB. Re-read on both, plus on focus/visible, so
    // the badge can never stick on items the store no longer holds.
    window.addEventListener("osler-settings-changed", reload);
    const onFocus = () => reload();
    const onAccountScope = () => {
      reload();
      void refreshNotifications();
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("osler-account-scope-changed", onAccountScope);
    const onSupportPoke = () => void refreshNotifications();
    const onExamPoke = () => void refreshNotifications();
    window.addEventListener("osler-support-poke", onSupportPoke);
    // MCP exam release/grade actions poke the realtime hub; without this the
    // released-result notification waited for focus or the 5-minute poll.
    window.addEventListener("osler-exam-poke", onExamPoke);
    const onVis = () => {
      if (document.visibilityState === "visible") reload();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      live = false;
      off();
      window.removeEventListener("osler-settings-changed", reload);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("osler-account-scope-changed", onAccountScope);
      window.removeEventListener("osler-support-poke", onSupportPoke);
      window.removeEventListener("osler-exam-poke", onExamPoke);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  const unread = React.useMemo(() => items.filter((n) => !n.readAt).length, [items]);

  const markRead = React.useCallback((id: string) => {
    void markNotificationRead(id);
  }, []);

  const markAllRead = React.useCallback(() => {
    void markAllNotificationsRead();
  }, []);

  const markThreadRead = React.useCallback((threadId: string) => {
    void markThreadNotificationsRead(threadId);
  }, []);

  const dismiss = React.useCallback((id: string) => {
    void dismissNotification(id);
  }, []);

  const refresh = React.useCallback(() => {
    void refreshNotifications();
  }, []);

  /** Lightweight re-read of the store (no network) — for panel-open and other
   *  moments that must reflect external store changes immediately. */
  const reload = React.useCallback(() => {
    readNotificationsState()
      .then((state) => {
        setItems(state.items);
        setReadFailed(state.failed);
      })
      .catch(() => setReadFailed(true));
  }, []);

  return { items, unread, loading, readFailed, markRead, markAllRead, markThreadRead, dismiss, refresh, reload };
}
