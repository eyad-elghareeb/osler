"use client";

// Admin → Settings → Sections (engine toggles).
//
// Until now the only way to switch an engine off was the Tauri desktop app's
// Config Editor, which meant editing a file on the operator's own machine and
// redeploying. This card does it from the web admin, live: it patches
// `engines.<id>` in the instance config in R2 (`PATCH /v1/admin/config` —
// a section patch on the current document, never a whole-document echo),
// and the Worker's cached read picks the change up within a minute. No
// rebuild, no deploy.
//
// What "off" means, and why it is safe to press:
//   - the student nav, the Learn hub, the dashboard and the mobile tab bar stop
//     offering the surface;
//   - its route answers with an explanation instead of an empty hub;
//   - the Worker answers 404 for that engine's packs and manifests, so a
//     bookmarked URL cannot pull content either.
//   - the content itself is NOT deleted. Switching the engine back on brings
//     everything back exactly as it was.
//
// The label field renames the engine for students ("Question Bank" →
// "Bank"), which is the other half of white-labelling an instance.

import * as React from "react";
import { LayoutGrid, Loader2, TriangleAlert } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { toast } from "@/hooks/use-toast";
import { OslerCard } from "@/components/osler/ui-primitives";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { adminApi } from "@/components/osler/admin/admin-api";
import { ENGINE_META } from "@/lib/osler/content";
import type { StringKey } from "@/lib/osler/i18n";
import type { EngineType } from "@/lib/osler/types";

type InstanceConfig = Record<string, unknown>;

interface EngineRow {
  id: EngineType;
  /** Whether the engine ships on for an instance that has never set it. */
  defaultEnabled: boolean;
  /** i18n key for the one-line description under the name. */
  noteKey: string;
}

/** Every engine an instance can carry, in the order the student sees them. */
const ENGINE_ROWS: EngineRow[] = [
  { id: "quiz", defaultEnabled: true, noteKey: "admin.engines.note.quiz" },
  { id: "bank", defaultEnabled: true, noteKey: "admin.engines.note.bank" },
  { id: "written", defaultEnabled: true, noteKey: "admin.engines.note.written" },
  { id: "flashcard", defaultEnabled: true, noteKey: "admin.engines.note.flashcard" },
  { id: "osce", defaultEnabled: true, noteKey: "admin.engines.note.osce" },
  { id: "library", defaultEnabled: true, noteKey: "admin.engines.note.library" },
  { id: "video", defaultEnabled: true, noteKey: "admin.engines.note.video" },
  { id: "exam", defaultEnabled: false, noteKey: "admin.engines.note.exam" },
];

interface EngineState {
  enabled: boolean;
  label: string;
}

function enginesSection(config: InstanceConfig): Record<string, unknown> {
  const engines = config.engines;
  if (!engines || typeof engines !== "object" || Array.isArray(engines)) return {};
  return { ...(engines as Record<string, unknown>) };
}

function readState(config: InstanceConfig): Record<string, EngineState> {
  const raw = enginesSection(config);
  const out: Record<string, EngineState> = {};
  for (const row of ENGINE_ROWS) {
    const entry = raw[row.id];
    const record = entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as Record<string, unknown>) : {};
    out[row.id] = {
      enabled: typeof record.enabled === "boolean" ? record.enabled : row.defaultEnabled,
      label: typeof record.label === "string" ? record.label : "",
    };
  }
  return out;
}

export function EnginesSettingsSection() {
  const { t } = useI18n();
  const [loading, setLoading] = React.useState(true);
  const [savingId, setSavingId] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [state, setState] = React.useState<Record<string, EngineState> | null>(null);
  const configRef = React.useRef<InstanceConfig | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const config = await adminApi.getSiteConfig();
        if (cancelled) return;
        configRef.current = config;
        setState(readState(config));
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const persist = async (id: EngineType, next: EngineState) => {
    const config = configRef.current;
    const current = state;
    if (!config || !current) return;
    setSavingId(id);
    setError(null);

    // A patch naming only this engine: every other section — and every
    // other engine — stays exactly as the stored document has it now,
    // not as this screen read it earlier. An empty label deletes the
    // override (`null`), back to the default name.
    const label = next.label.trim();
    const engines = enginesSection(config);
    const previous = engines[id] && typeof engines[id] === "object" && !Array.isArray(engines[id])
      ? (engines[id] as Record<string, unknown>)
      : {};
    engines[id] = { ...previous, enabled: next.enabled, ...(label ? { label } : {}) };
    if (!label) delete (engines[id] as Record<string, unknown>).label;
    const updated: InstanceConfig = { ...config, engines };

    const optimistic = { ...current, [id]: next };
    setState(optimistic);
    try {
      await adminApi.patchSiteConfig({ engines: { [id]: { enabled: next.enabled, label: label || null } } });
      configRef.current = updated;
      haptic("success");
      toast({ title: t("admin.engines.saved.title"), description: t("admin.engines.saved.body") });
    } catch (err) {
      setState(current);
      setError(err instanceof Error ? err.message : String(err));
      toast({ title: t("admin.engines.saveFailed"), variant: "destructive" });
    } finally {
      setSavingId(null);
    }
  };

  return (
    <div className="space-y-6">
      <OslerCard className="p-6">
        <div className="flex items-start gap-2">
          <LayoutGrid className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
          <div className="space-y-1">
            <Label className="text-base font-semibold">{t("admin.engines.title")}</Label>
            <p className="text-sm text-muted-foreground">{t("admin.engines.description")}</p>
          </div>
        </div>

        {loading ? (
          <div className="mt-6 flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t("admin.engines.loading")}
          </div>
        ) : state ? (
          <ul className="mt-6 divide-y divide-border">
            {ENGINE_ROWS.map((row) => {
              const value = state[row.id];
              const meta = ENGINE_META[row.id];
              return (
                <li key={row.id} className="flex items-start gap-4 py-4">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold">{meta?.label ?? row.id}</span>
                      {savingId === row.id ? <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" /> : null}
                    </div>
                    <p className="text-xs text-muted-foreground">{t(row.noteKey as StringKey)}</p>
                    <Input
                      value={value.label}
                      placeholder={meta?.label ?? row.id}
                      disabled={savingId === row.id}
                      aria-label={t("admin.engines.labelField", { name: meta?.label ?? row.id })}
                      onChange={(event) => {
                        const label = event.target.value;
                        setState((prev) => (prev ? { ...prev, [row.id]: { ...prev[row.id], label } } : prev));
                      }}
                      onBlur={() => {
                        const trimmed = value.label.trim();
                        const original = readState(configRef.current ?? {})[row.id]?.label ?? "";
                        if (trimmed === original.trim()) return;
                        void persist(row.id, { ...value, label: trimmed });
                      }}
                      className="mt-1 h-8 max-w-xs text-sm"
                    />
                  </div>
                  <Switch
                    checked={value.enabled}
                    disabled={savingId === row.id}
                    onCheckedChange={(enabled) => void persist(row.id, { ...value, enabled })}
                    aria-label={t("admin.engines.toggle", { name: meta?.label ?? row.id })}
                  />
                </li>
              );
            })}
          </ul>
        ) : null}

        <div className="mt-4 rounded-md border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
          {t("admin.engines.kept")}
        </div>

        {error ? (
          <div className="mt-4 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{t("admin.engines.error")}</span>
          </div>
        ) : null}

        <div className="mt-4 flex items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">{t("admin.engines.applies")}</p>
          <Button
            variant="outline"
            size="sm"
            disabled={loading || !!savingId || !configRef.current}
            onClick={() => {
              const config = configRef.current;
              if (config) setState(readState(config));
            }}
          >
            {t("admin.engines.refresh")}
          </Button>
        </div>
      </OslerCard>
    </div>
  );
}
