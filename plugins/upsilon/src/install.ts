"use client";

/**
 * Install gate + settings for the official `osler.upsilon` plugin,
 * shared by the floating widget, the navigation page and the settings
 * section. Renders nothing until the student installed and enabled
 * the plugin (super-admin governance included in `effectiveEnabled`).
 * Offline: the last known install snapshot (settings only) is kept on this
 * device, bound to the signed-in user and expiring after 14 days, the
 * same contract as the scientific calculator.
 */

import * as React from "react";
import { ACCOUNT_SCOPE_EVENT, getPluginsState, PLUGINS_CHANGED_EVENT } from "@plugins/_host/api";
import { currentCloudUserId } from "@/lib/osler/cloud/session-store";
import { readLocal, removeLocal, writeLocal } from "@/lib/osler/local";
import {
  UPSILON_PLUGIN_ID, upsilonSettings, type UpsilonSettings,
} from "@plugins/upsilon/src/upsilon";

import { UPSILON_SNAPSHOT_KEY } from "@plugins/upsilon/src/widget-events";

const SNAPSHOT_KEY = UPSILON_SNAPSHOT_KEY;
const SNAPSHOT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export interface UpsilonInstall {
  settings: UpsilonSettings;
}

function readSnapshot(): UpsilonInstall | null {
  try {
    const userId = currentCloudUserId();
    if (!userId) return null;
    const raw = readLocal(SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      userId?: string;
      at?: number;
      settings?: Record<string, unknown>;
    };
    if (parsed.userId !== userId) return null;
    // A future stamp (clock skew, corrupted value) must not make
    // the snapshot immortal: age is only meaningful in-window, so
    // a revoke/kill-switch always lands within the expiry.
    const age = Date.now() - (parsed.at ?? 0);
    if (!parsed.at || age < -60_000 || age > SNAPSHOT_MAX_AGE_MS) return null;
    return { settings: upsilonSettings(parsed.settings) };
  } catch {
    return null;
  }
}

let sharedRead: Promise<UpsilonInstall | null> | null = null;
let readSeq = 0;

function readInstall(): Promise<UpsilonInstall | null> {
  if (sharedRead) return sharedRead;
  const seq = ++readSeq;
  const accountId = currentCloudUserId();
  sharedRead = getPluginsState()
    .then((plugins) => {
      // The account changed under this read: its result (and any
      // snapshot write) belongs to the previous student.
      if (seq !== readSeq || currentCloudUserId() !== accountId) return null;
      const found = plugins.installs.find(
        (i) => i.pluginId === UPSILON_PLUGIN_ID && i.effectiveEnabled,
      );
      if (!found) {
        removeLocal(SNAPSHOT_KEY);
        return null;
      }
      const settings = upsilonSettings(found.settings);
      const userId = accountId;
      if (userId) {
        writeLocal(SNAPSHOT_KEY, JSON.stringify({
          userId,
          at: Date.now(),
          settings: found.settings ?? {},
        }));
      }
      return { settings };
    })
    .catch(() => (currentCloudUserId() === accountId ? readSnapshot() : null))
    .finally(() => {
      sharedRead = null;
    });
  return sharedRead;
}

// Account switch (cross-tab included): an in-flight read for the
// previous student must never repopulate the gate.
if (typeof window !== "undefined") {
  window.addEventListener(ACCOUNT_SCOPE_EVENT, () => {
    readSeq += 1;
    sharedRead = null;
  });
}

export function useUpsilonInstall(): UpsilonInstall | null {
  const [install, setInstall] = React.useState<UpsilonInstall | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      void readInstall().then((next) => {
        if (!cancelled) setInstall(next);
      });
    };
    const onAccountScope = () => {
      if (!cancelled) setInstall(null);
      refresh();
    };
    refresh();
    window.addEventListener(PLUGINS_CHANGED_EVENT, refresh);
    window.addEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
    return () => {
      cancelled = true;
      window.removeEventListener(PLUGINS_CHANGED_EVENT, refresh);
      window.removeEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
    };
  }, []);

  return install;
}
