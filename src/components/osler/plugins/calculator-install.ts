"use client";

/**
 * Install gate + settings for the official `osler.calculator` plugin,
 * shared by the floating widget, the navigation page, the QBank/Notes
 * buttons and the settings section. Renders nothing until the student
 * installed and enabled the plugin (super-admin governance included in
 * `effectiveEnabled`); re-reads on every plugin mutation in-session.
 *
 * Offline: the last known install snapshot (settings only, never the
 * firmware — that lives in IndexedDB) is kept on this device so the
 * calculator still opens with no network. A successful read always
 * wins over the snapshot, so uninstall/disable/revoke apply at once
 * whenever the server is reachable.
 */

import * as React from "react";
import { getPluginsState, PLUGINS_CHANGED_EVENT } from "@/lib/osler/plugins/api";
import { readLocal, removeLocal, writeLocal } from "@/lib/osler/local";
import {
  CALCULATOR_PLUGIN_ID, calculatorSettings, type CalculatorSettings,
} from "@/lib/osler/plugins/calculator";

const SNAPSHOT_KEY = "osler-calculator-install-v1";

export interface CalculatorInstall {
  settings: CalculatorSettings;
}

function readSnapshot(): CalculatorInstall | null {
  try {
    const raw = readLocal(SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { settings?: Record<string, unknown> };
    return { settings: calculatorSettings(parsed.settings) };
  } catch {
    return null;
  }
}

export function useCalculatorInstall(): CalculatorInstall | null {
  const [install, setInstall] = React.useState<CalculatorInstall | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      getPluginsState()
        .then((plugins) => {
          if (cancelled) return;
          const found = plugins.installs.find(
            (i) => i.pluginId === CALCULATOR_PLUGIN_ID && i.effectiveEnabled,
          );
          if (!found) {
            removeLocal(SNAPSHOT_KEY);
            setInstall(null);
            return;
          }
          const settings = calculatorSettings(found.settings);
          writeLocal(SNAPSHOT_KEY, JSON.stringify({ settings: found.settings ?? {} }));
          setInstall({ settings });
        })
        .catch(() => {
          // Offline / signed out: fall back to the device snapshot so an
          // installed calculator keeps working without a network.
          if (!cancelled) setInstall((cur) => cur ?? readSnapshot());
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
