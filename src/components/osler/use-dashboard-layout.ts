"use client";

/**
 * The dashboard layout, shared by the dashboard (which renders it) and
 * Settings → Dashboard (which edits it). One hook so the two surfaces can
 * never disagree about where the arrangement lives or how it is saved:
 * account-scoped in the synced settings store, debounced so ten taps are
 * one settings write + sync, and flushed under the account the edit was
 * made on even if the account switches inside the debounce window.
 */

import * as React from "react";
import { accountScopedKey, settings } from "@/lib/osler/storage";
import {
  defaultDashLayout,
  type DashSize,
  parseDashLayout,
  serializeDashLayout,
  type DashLayout,
  type DashSection,
} from "@/lib/osler/dashboard-layout";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";

export function useDashboardLayout() {
  const { t } = useI18n();
  const { toast } = useToast();
  const [layout, setLayout] = React.useState<DashLayout>(defaultDashLayout);
  const dirtyRef = React.useRef(false);
  const saveTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = React.useRef<{ key: string; value: string } | null>(null);

  React.useEffect(() => {
    let alive = true;
    let loadGeneration = 0;
    const load = () => {
      const generation = ++loadGeneration;
      void settings.get(accountScopedKey("dashboard-layout-v1")).then((raw) => {
        // A local edit made before the first load lands wins over it, and a
        // slow read from the previous account never overwrites the new one.
        if (!alive || generation !== loadGeneration || dirtyRef.current) return;
        const next = parseDashLayout(raw);
        setLayout((prev) =>
          JSON.stringify(prev.order) === JSON.stringify(next.order) &&
          prev.hidden.size === next.hidden.size &&
          [...prev.hidden].every((id) => next.hidden.has(id)) &&
          JSON.stringify(prev.sizes) === JSON.stringify(next.sizes)
            ? prev
            : next,
        );
      }).catch(() => undefined);
    };
    load();
    const onSettings = () => { if (!dirtyRef.current) load(); };
    const onScope = () => {
      // Flush any pending edit to the account it was made under (the key
      // was captured at edit time), then load the new account's layout.
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      if (pendingRef.current) {
        void settings.set(pendingRef.current.key, pendingRef.current.value).catch(() => undefined);
        pendingRef.current = null;
      }
      dirtyRef.current = false;
      load();
    };
    window.addEventListener("osler-settings-changed", onSettings);
    window.addEventListener("osler-account-scope-changed", onScope);
    return () => {
      alive = false;
      window.removeEventListener("osler-settings-changed", onSettings);
      window.removeEventListener("osler-account-scope-changed", onScope);
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      if (pendingRef.current) {
        void settings.set(pendingRef.current.key, pendingRef.current.value).catch(() => undefined);
      }
    };
  }, []);

  const save = React.useCallback((next: DashLayout) => {
    dirtyRef.current = true;
    setLayout(next);
    // Capture the account-scoped key NOW: evaluating it when the debounce
    // fires would write this account's layout under the next account's key
    // after a switch inside the window.
    pendingRef.current = {
      key: accountScopedKey("dashboard-layout-v1"),
      value: serializeDashLayout(next),
    };
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      const pending = pendingRef.current;
      pendingRef.current = null;
      if (!pending) return;
      void settings.set(pending.key, pending.value)
        .then(() => { dirtyRef.current = false; })
        .catch(() => {
          dirtyRef.current = false;
          haptic("error");
          toast({ title: t("dash.layoutSaveFailed"), variant: "destructive" });
        });
    }, 600);
  }, [t, toast]);

  const moveSection = React.useCallback((id: DashSection, dir: -1 | 1) => {
    setLayout((prev) => {
      const idx = prev.order.indexOf(id);
      const swap = idx + dir;
      if (idx < 0 || swap < 0 || swap >= prev.order.length) return prev;
      const order = [...prev.order];
      [order[idx], order[swap]] = [order[swap], order[idx]];
      const next = { ...prev, order };
      // Save outside the state updater would read a stale layout when taps
      // land faster than renders; queue it from the computed value instead.
      queueMicrotask(() => save(next));
      return next;
    });
    haptic("selection");
  }, [save]);

  const toggleSection = React.useCallback((id: DashSection) => {
    setLayout((prev) => {
      const hidden = new Set(prev.hidden);
      const inOrder = prev.order.includes(id);
      // A plugin card the layout never named starts hidden; showing it
      // appends it to the order the student arranged, never inserts it.
      if (!inOrder || hidden.has(id)) hidden.delete(id); else hidden.add(id);
      const next = { ...prev, order: inOrder ? prev.order : [...prev.order, id], hidden };
      queueMicrotask(() => save(next));
      return next;
    });
    haptic("selection");
  }, [save]);

  // Reset is one tap with no confirm, so it hands the previous layout back
  // to the caller for an Undo toast — a mis-tap must not cost the student
  // the arrangement they built. Restoring goes through the same save path,
  // so the undo is account-scoped and synced like every other edit.
  /** Drag-and-drop reorder from the dashboard edit mode: the whole visible
   *  order arrives at once; hidden sections keep their saved slots after it. */
  const reorderSections = React.useCallback((visibleOrder: DashSection[]) => {
    setLayout((prev) => {
      const rest = prev.order.filter((id) => !visibleOrder.includes(id));
      const next = { ...prev, order: [...visibleOrder, ...rest] };
      queueMicrotask(() => save(next));
      return next;
    });
  }, [save]);

  const setSectionSize = React.useCallback((id: DashSection, size: DashSize) => {
    setLayout((prev) => {
      const sizes = { ...prev.sizes };
      if (size === "l") delete sizes[id]; else sizes[id] = size;
      const next = { ...prev, sizes };
      queueMicrotask(() => save(next));
      return next;
    });
    haptic("selection");
  }, [save]);

  const resetLayout = React.useCallback((): DashLayout => {
    haptic("selection");
    const previous = layout;
    save(defaultDashLayout());
    return previous;
  }, [layout, save]);

  const restoreLayout = React.useCallback((previous: DashLayout) => {
    haptic("selection");
    save(previous);
  }, [save]);

  return { order: layout.order, hidden: layout.hidden, sizes: layout.sizes, moveSection, toggleSection, reorderSections, setSectionSize, resetLayout, restoreLayout };
}
