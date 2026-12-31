"use client";

/**
 * Install gate + settings for the official `osler.upsilon` plugin,
 * shared by the floating widget, the navigation page and the settings
 * section. Renders nothing until the student installed and enabled
 * the plugin (super-admin governance included in `effectiveEnabled`).
 * Offline: the last known install snapshot (settings only, never the
 * simulator package — that lives in IndexedDB) is kept on this
 * device, bound to the signed-in user and expiring after 14 days, the
 * same contract as the scientific calculator.
 */

import * as React from "react";
import { getPluginsState, PLUGINS_CHANGED_EVENT } from "@plugins/_host/api";
import { readLocal, removeLocal, writeLocal } from "@/lib/osler/local";
import {
  UPSILON_PLUGIN_ID, upsilonSettings, type UpsilonSettings,
} from "@plugins/upsilon/src/upsilon";

const SNAPSHOT_KEY = "osler-upsilon-install-v1";
const SNAPSHOT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export interface UpsilonInstall {
  settings: UpsilonSettings;
}

function currentUserId(): string | null {
  try {
    const raw = readLocal("osler-cloud-session-v1");
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { user?: { id?: string } };
    return parsed.user?.id ?? null;
  } catch {
    return null;
  }
}

function readSnapshot(): UpsilonInstall | null {
  try {
    const userId = currentUserId();
    if (!userId) return null;
    const raw = readLocal(SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      userId?: string;
      at?: number;
      settings?: Record<string, unknown>;
    };
    if (parsed.userId !== userId) return null;
    if (!parsed.at || Date.now() - parsed.at > SNAPSHOT_MAX_AGE_MS) return null;
    return { settings: upsilonSettings(parsed.settings) };
  } catch {
    return null;
  }
}

let sharedRead: Promise<UpsilonInstall | null> | null = null;

function readInstall(): Promise<UpsilonInstall | null> {
  if (sharedRead) return sharedRead;
  sharedRead = getPluginsState()
    .then((plugins) => {
      const found = plugins.installs.find(
        (i) => i.pluginId === UPSILON_PLUGIN_ID && i.effectiveEnabled,
      );
      if (!found) {
        removeLocal(SNAPSHOT_KEY);
        return null;
      }
      const settings = upsilonSettings(found.settings);
      const userId = currentUserId();
      if (userId) {
        writeLocal(SNAPSHOT_KEY, JSON.stringify({
          userId,
          at: Date.now(),
          settings: found.settings ?? {},
        }));
      }
      return { settings };
    })
    .catch(() => readSnapshot())
    .finally(() => {
      sharedRead = null;
    });
  return sharedRead;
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
    refresh();
    window.addEventListener(PLUGINS_CHANGED_EVENT, refresh);
    return () => {
      cancelled = true;
      window.removeEventListener(PLUGINS_CHANGED_EVENT, refresh);
    };
  }, []);

  return install;
}
