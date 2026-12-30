"use client";

/**
 * Install gate + settings for the official `osler.calculator` plugin,
 * shared by the floating widget, the navigation page, the QBank/Notes
 * buttons and the settings section. Renders nothing until the student
 * installed and enabled the plugin (super-admin governance included in
 * `effectiveEnabled`); re-reads on every plugin mutation in-session.
 * One shared fetch serves every consumer.
 *
 * Offline: the last known install snapshot (settings only, never the
 * firmware — that lives in IndexedDB) is kept on this device, bound to
 * the signed-in user and expiring after 14 days, so the calculator
 * still opens with no network but a revoke/uninstall/account switch
 * cannot keep it alive indefinitely. A successful read always wins.
 */

import * as React from "react";
import { getPluginsState, PLUGINS_CHANGED_EVENT } from "@/lib/osler/plugins/api";
import { readLocal, removeLocal, writeLocal } from "@/lib/osler/local";
import {
  CALCULATOR_PLUGIN_ID, calculatorSettings, type CalculatorSettings,
} from "@/lib/osler/plugins/calculator";

const SNAPSHOT_KEY = "osler-calculator-install-v1";
const SNAPSHOT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export interface CalculatorInstall {
  settings: CalculatorSettings;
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

function readSnapshot(): CalculatorInstall | null {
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
    return { settings: calculatorSettings(parsed.settings) };
  } catch {
    return null;
  }
}

let sharedRead: Promise<CalculatorInstall | null> | null = null;
let readSeq = 0;

function readInstall(): Promise<CalculatorInstall | null> {
  if (sharedRead) return sharedRead;
  const seq = ++readSeq;
  sharedRead = getPluginsState()
    .then((plugins) => {
      const found = plugins.installs.find(
        (i) => i.pluginId === CALCULATOR_PLUGIN_ID && i.effectiveEnabled,
      );
      if (seq !== readSeq) return found ? { settings: calculatorSettings(found.settings) } : null;
      if (!found) {
        removeLocal(SNAPSHOT_KEY);
        return null;
      }
      const settings = calculatorSettings(found.settings);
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

export function useCalculatorInstall(): CalculatorInstall | null {
  const [install, setInstall] = React.useState<CalculatorInstall | null>(null);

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
