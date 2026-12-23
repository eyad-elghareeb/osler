"use client";

import { readLocal, writeLocal, removeLocal } from "@/lib/osler/local";
import * as React from "react";
import { Sparkles, Trash2, Check, Save, Undo2, Cloud } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { type StringKey } from "@/lib/osler/i18n";
import { cn } from "@/lib/utils";
import { applyGeminiKeyInfo, GEMINI_CLOUD_SYNCED_FLAG, readCloudSession } from "@/lib/osler/cloud";
import { syncBlockedByAccountConflict } from "@/lib/osler/account-conflict";
import { ToggleSwitch } from "./backup-native-section";
import { FormField } from "@/components/osler/ui-primitives";
import {
  GEMINI_MODELS as MODELS,
  GEMINI_LIVE_MODELS as OSCE_VOICE_MODELS,
  modelOptionLabel,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_LIVE_MODEL,
} from "@/lib/osler/gemini-models";
import { geminiApiBase } from "@/lib/osler/gemini-url";
import { getConfig } from "@/lib/osler/config";
import { toast } from "@/hooks/use-toast";

const STORAGE_KEYS = {
  apiKey: "osler_gemini_api_key",
  model: "osler_gemini_model",
  maxWait: "osler_gemini_max_wait",
} as const;

const OSCE_STORAGE_KEYS = {
  liveModel: "osler_osce_live_model",
  voiceOn: "osler_osce_voice_on",
  ttsVoice: "osler_osce_tts_voice",
  ttsRate: "osler_osce_tts_rate",
  // Opt-in Live transcripts (default off — see STORAGE in osce-studio.tsx).
  liveTranscripts: "osler_osce_live_transcripts",
} as const;
interface AiFormState {
  apiKey: string;
  model: string;
  maxWait: string;
}

function loadAiForm(): AiFormState {
  return {
    apiKey: readLocal(STORAGE_KEYS.apiKey) ?? "",
    model: readLocal(STORAGE_KEYS.model) ?? (getConfig().defaults.ai.model || DEFAULT_GEMINI_MODEL),
    maxWait: readLocal(STORAGE_KEYS.maxWait) ?? "30",
  };
}

/** Store the form. Returns false when the browser refused it, so the section
 *  cannot show a green "Saved" over a write that never landed. */
function saveAiForm(state: AiFormState): boolean {
  const wrote =
    writeLocal(STORAGE_KEYS.apiKey, state.apiKey) &&
    writeLocal(STORAGE_KEYS.model, state.model) &&
    writeLocal(STORAGE_KEYS.maxWait, state.maxWait);
  // A locally-edited key is no longer a pristine cloud-synced copy, so the
  // removal-reconciliation flag no longer applies.
  removeLocal(GEMINI_CLOUD_SYNCED_FLAG);
  return wrote;
}

/**
 * Pull the user's saved Gemini key from the cloud DB (if cloud is enabled).
 * This is the "saved once" path — when a user signs in on a new device, we
 * fetch the key from /v1/account/gemini-key and write it to localStorage so
 * the AI assistant / qbank-studio / osce-studio pick it up.
 *
 * Best-effort: if the fetch fails we silently fall back to localStorage.
 */
async function syncAiFormFromCloud(onUpdate: (next: AiFormState) => void) {
  if (typeof window === "undefined") return;
  try {
    const { cloudEnabled } = await import("@/lib/osler/cloud");
    if (!(await cloudEnabled())) return;
    // Same account-conflict gate as syncGeminiKeyFromCloud: the saved
    // key must not land in local state before the keep-local /
    // keep-cloud / merge choice. The session provider applies it when
    // the gate clears.
    const session = readCloudSession();
    if (
      session &&
      syncBlockedByAccountConflict(readLocal("osler-last-cloud-user-id"), session.user.id)
    ) {
      return;
    }
    const { geminiApi } = await import("@/components/osler/admin/admin-api");
    const info = await geminiApi.get();
    const current = readCloudSession();
    if (!current || (session && current.user.id !== session.user.id)) return;
    if (syncBlockedByAccountConflict(readLocal("osler-last-cloud-user-id"), current.user.id)) return;
    if (info.hasKey && info.apiKey) {
      // Write to localStorage so the AI assistant etc. pick it up, flagged as
      // cloud-synced so a future removal can be reconciled across devices.
      applyGeminiKeyInfo(info);
      onUpdate({
        apiKey: info.apiKey,
        model: info.model || DEFAULT_GEMINI_MODEL,
        maxWait: info.maxWait != null ? String(info.maxWait) : "30",
      });
    }
  } catch {
    // Cloud not configured or session expired — fall back to localStorage.
  }
}

/**
 * What the cloud push did, so callers can stop claiming a sync that did not
 * happen. `"local-only"` means there is no cloud to talk to (signed out, or a
 * self-hosted instance), which is not a failure the user needs to hear about.
 */
type CloudSyncResult = "ok" | "local-only" | "cloud-save-failed" | "cloud-clear-failed";

/**
 * Push the user's Gemini key to the cloud DB so it's available on every device
 * they sign in from. The localStorage copy stays the session's source of truth,
 * so a failed push never blocks the save - but it must be reported: telling the
 * user their key is in the cloud when it is not, or that a key was removed when
 * the cloud copy is still there, is a lie about their own credentials.
 */
async function syncAiFormToCloud(state: AiFormState): Promise<CloudSyncResult> {
  if (typeof window === "undefined") return "local-only";
  // Typed from the module itself: a hand-written shape is not assignable to
  // the real client under strictFunctionTypes.
  let geminiApi: typeof import("@/components/osler/admin/admin-api")["geminiApi"];
  try {
    const { cloudEnabled } = await import("@/lib/osler/cloud");
    if (!(await cloudEnabled())) return "local-only";
    ({ geminiApi } = await import("@/components/osler/admin/admin-api"));
  } catch {
    // No cloud configured, or the admin API chunk failed to load: the local
    // copy is all this session has, which is a normal state, not an error.
    return "local-only";
  }
  const key = state.apiKey.trim();
  const maxWaitNum = Number(state.maxWait);
  try {
    if (!key) {
      // Explicitly remove the cloud copy - PUT with null now means "keep", so
      // clearing an emptied field needs the DELETE endpoint.
      await geminiApi.clear();
    } else {
      await geminiApi.save(key, state.model || null, Number.isFinite(maxWaitNum) ? maxWaitNum : null);
    }
    return "ok";
  } catch {
    return key ? "cloud-save-failed" : "cloud-clear-failed";
  }
}

function validateAiForm(
  state: AiFormState,
  t: (key: StringKey, params?: Record<string, string | number>) => string,
): Record<string, string> {
  const errors: Record<string, string> = {};
  if (state.apiKey && !/^[A-Za-z0-9_\-.]{20,}$/.test(state.apiKey.trim())) {
    errors.apiKey = t("settings.ai.keyLengthError");
  }
  const mw = Number(state.maxWait);
  if (!Number.isFinite(mw) || mw < 5 || mw > 300) {
    errors.maxWait = t("settings.ai.maxWaitError");
  }
  return errors;
}

export function AiSettingsSection() {
  const { t } = useI18n();
  const [saved, setSaved] = React.useState<AiFormState>(() => loadAiForm());
  const [draft, setDraft] = React.useState<AiFormState>(() => saved);
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [justSaved, setJustSaved] = React.useState(false);
  // Which write the browser refused, if any. The form keeps the values the
  // user typed, but nothing may claim they were saved or cleared.
  const [saveRefused, setSaveRefused] = React.useState<null | "save" | "clear">(null);
  const [testing, setTesting] = React.useState(false);
  const [testResult, setTestResult] = React.useState<string | null>(null);
  const [cloudSynced, setCloudSynced] = React.useState(false);
  // Opt-in Live transcripts toggle. Defaults to OFF. Lives in localStorage so
  // the Live API WebSocket setup can read it on every connection without a
  // round-trip through the cloud DB.
  const [liveTranscripts, setLiveTranscripts] = React.useState<boolean>(() =>
    readLocal(OSCE_STORAGE_KEYS.liveTranscripts) === "true"
  );
  const toggleLiveTranscripts = React.useCallback(() => {
    setLiveTranscripts((prev) => {
      const next = !prev;
      // A refused write must not throw out of the updater: the switch still
      // flips for this session and the OSCE studio falls back to its default
      // on reload.
      writeLocal(OSCE_STORAGE_KEYS.liveTranscripts, String(next));
      return next;
    });
  }, []);

  // On mount: try to pull the saved key from the cloud DB so the user doesn't
  // have to re-enter it on a new device.
  React.useEffect(() => {
    syncAiFormFromCloud((next) => {
      setSaved(next);
      setDraft(next);
      setCloudSynced(true);
    });
  }, []);

  const isDirty = React.useMemo(
    () => draft.apiKey !== saved.apiKey || draft.model !== saved.model || draft.maxWait !== saved.maxWait,
    [draft, saved],
  );

  const setField = <K extends keyof AiFormState>(key: K, value: AiFormState[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setErrors((prev) => { const next = { ...prev }; delete next[key]; return next; });
    // The warning is about the last attempt, not this draft.
    setSaveRefused(null);
  };

  const handleSave = () => {
    const errs = validateAiForm(draft, t);
    setErrors(errs);
    if (Object.keys(errs).length > 0) return;
    const wrote = saveAiForm(draft);
    setSaved(draft);
    setSaveRefused(wrote ? null : "save");
    setJustSaved(wrote);
    setTimeout(() => setJustSaved(false), 2000);
    // Async push to the cloud DB. The local copy is already saved, so a failure
    // never blocks the save - but it must not be reported as a sync either.
    setCloudSynced(false);
    void syncAiFormToCloud(draft).then((result) => {
      if (result === "ok") {
        setCloudSynced(true);
        return;
      }
      if (result === "cloud-save-failed") {
        toast({ title: t("settings.ai.cloudSaveFailed"), variant: "destructive" });
      }
    });
  };

  const handleDiscard = () => {
    setDraft(saved);
    setErrors({});
  };

  const handleClearKey = () => {
    const next = { ...draft, apiKey: "" };
    setDraft(next);
    setErrors((prev) => { const n = { ...prev }; delete n.apiKey; return n; });
    const wrote = saveAiForm(next);
    setSaved(next);
    // A refused clear leaves the key on the device while the field reads
    // empty, which is the worst version of this: the user believes it is gone.
    setSaveRefused(wrote ? null : "clear");
    setJustSaved(wrote);
    setTimeout(() => setJustSaved(false), 2000);
    // Also clear the cloud copy. This one cannot fail quietly: the user just
    // asked for their key to be gone, and a key left in the cloud while the
    // field reads empty is the worst version of a silent failure.
    void syncAiFormToCloud(next).then((result) => {
      if (result === "cloud-clear-failed") {
        toast({ title: t("settings.ai.cloudClearFailed"), variant: "destructive" });
      }
    });
  };

  const handleTestKey = async () => {
    if (!draft.apiKey.trim()) {
      toast({ title: t("settings.ai.noKeyEntered"), variant: "destructive" });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await fetch(`${geminiApiBase()}/models`, {
        headers: { "x-goog-api-key": draft.apiKey },
      });
      const data = await res.json();
      if (data?.models?.length) {
        setTestResult(t("settings.ai.keyValid", { n: data.models.length }));
      } else {
        // The key was rejected or the endpoint answered something we cannot
        // read: session-level, so it goes to a toast rather than sitting under
        // the button as a paragraph.
        toast({ title: t("settings.ai.unexpectedResponse"), variant: "destructive" });
      }
    } catch {
      toast({ title: t("settings.ai.connectionFailed"), variant: "destructive" });
    } finally {
      setTesting(false);
    }
  };

  return (
    <Card className="p-5">
      <h2 className="text-base font-semibold flex items-center gap-2 mb-1">
        <Sparkles className="size-4 text-primary" />
        {t("settings.ai.title")}
      </h2>
      <p className="text-xs text-muted-foreground mb-5">
        {t("settings.ai.subtitle")}
        {cloudSynced && (
          <span className="ms-2 inline-flex items-center gap-1 text-success">
            <Cloud className="size-3" /> {t("settings.ai.savedToAccount")}
          </span>
        )}
      </p>

      <div className="space-y-4">
        {/* API Key */}
        <FormField
          htmlFor="ai-api-key"
          label={
            <>
              <span>{t("settings.ai.apiKey")}</span>
              {draft.apiKey !== saved.apiKey && (
                <span className="text-2xs text-warning font-normal">{t("settings.ai.unsaved")}</span>
              )}
            </>
          }
          error={errors.apiKey}
          hint={t("settings.ai.getKey")}
        >
          <input
            id="ai-api-key"
            type="password"
            value={draft.apiKey}
            onChange={(e) => setField("apiKey", e.target.value)}
            placeholder={t("settings.ai.apiKeyPlaceholder")}
            aria-invalid={errors.apiKey ? true : undefined}
            aria-describedby={errors.apiKey ? "ai-api-key-error" : "ai-api-key-hint"}
            className={`w-full h-9 rounded-lg border bg-card px-3 text-sm outline-none transition-colors ${
              errors.apiKey ? "border-destructive focus:border-destructive" : "border-border focus:border-primary"
            }`}
          />
        </FormField>

        {/* Model + Max wait */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <FormField htmlFor="ai-model" label={t("settings.ai.model")}>
            <select
              id="ai-model"
              value={draft.model}
              onChange={(e) => setField("model", e.target.value)}
              className="w-full h-9 rounded-lg border border-border bg-card px-3 text-sm outline-none focus:border-primary"
            >
              {MODELS.map(([id, label]) => (
                <option key={id} value={id}>{modelOptionLabel(label, t)}</option>
              ))}
            </select>
          </FormField>

          <FormField htmlFor="ai-max-wait" label={t("settings.ai.maxWait")} error={errors.maxWait}>
            <select
              id="ai-max-wait"
              value={draft.maxWait}
              onChange={(e) => setField("maxWait", e.target.value)}
              aria-invalid={errors.maxWait ? true : undefined}
              aria-describedby={errors.maxWait ? "ai-max-wait-error" : undefined}
              className={`w-full h-9 rounded-lg border bg-card px-3 text-sm outline-none transition-colors ${
                errors.maxWait ? "border-destructive" : "border-border focus:border-primary"
              }`}
            >
              <option value="15">{t("settings.ai.maxWait.15")}</option>
              <option value="30">{t("settings.ai.maxWait.30")}</option>
              <option value="60">{t("settings.ai.maxWait.60")}</option>
              <option value="120">{t("settings.ai.maxWait.120")}</option>
            </select>
          </FormField>
        </div>

        {/* Test result */}
        {testResult && (
          <p className={cn("text-xs", testResult.startsWith("✓") ? "text-success" : "text-destructive")}>
            {testResult}
          </p>
        )}

        {/* ── OSCE Voice Settings ── */}
        <div className="pt-4 border-t border-border">
          <h3 className="text-sm font-semibold flex items-center gap-2 mb-1">
            <Sparkles className="size-4 text-primary" />
            {t("settings.ai.osceVoice")}
          </h3>
          <p className="text-xs text-muted-foreground mb-4">
            {t("settings.ai.osceVoiceDesc")}
          </p>
          <div className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <FormField
                htmlFor="ai-live-model"
                label={t("settings.ai.liveModel")}
                hint={t("settings.ai.liveModelDesc")}
              >
                <select
                  id="ai-live-model"
                  value={readLocal(OSCE_STORAGE_KEYS.liveModel) || DEFAULT_GEMINI_LIVE_MODEL}
                  onChange={(e) => { writeLocal(OSCE_STORAGE_KEYS.liveModel, e.target.value); }}
                  className="w-full h-9 rounded-lg border border-border bg-card px-3 text-sm outline-none focus:border-primary"
                >
                  {OSCE_VOICE_MODELS.map(([id, label]) => (
                    <option key={id} value={id}>{modelOptionLabel(label, t)}</option>
                  ))}
                </select>
              </FormField>
              <FormField
                htmlFor="ai-tts-rate"
                label={t("settings.ai.ttsRate")}
                hint={t("settings.ai.ttsRateDesc")}
              >
                <select
                  id="ai-tts-rate"
                  value={readLocal(OSCE_STORAGE_KEYS.ttsRate) || "0.95"}
                  onChange={(e) => { writeLocal(OSCE_STORAGE_KEYS.ttsRate, e.target.value); }}
                  className="w-full h-9 rounded-lg border border-border bg-card px-3 text-sm outline-none focus:border-primary"
                >
                  <option value="0.5">{t("settings.ai.ttsRate.slow")}</option>
                  <option value="0.75">{t("settings.ai.ttsRate.slowPlus")}</option>
                  <option value="0.95">{t("settings.ai.ttsRate.normal")}</option>
                  <option value="1.2">{t("settings.ai.ttsRate.fast")}</option>
                  <option value="1.5">{t("settings.ai.ttsRate.fastest")}</option>
                </select>
              </FormField>
            </div>

            {/* Live transcripts opt-in (default off) */}
            <div className="flex items-start justify-between gap-3 pt-3 mt-1 border-t border-border">
              <div className="min-w-0 space-y-1">
                <div className="text-xs font-semibold text-foreground">{t("settings.ai.liveTranscripts")}</div>
                <p className="text-2xs text-muted-foreground leading-relaxed">
                  {t("settings.ai.liveTranscriptsDesc")}
                </p>
              </div>
              <ToggleSwitch
                checked={liveTranscripts}
                onChange={toggleLiveTranscripts}
                label={t("settings.ai.liveTranscripts")}
              />
            </div>
          </div>
        </div>

        {/* Action bar */}
        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-border">
          <Button size="sm" variant="default" onClick={handleSave} disabled={!isDirty} className="h-8 text-xs">
            {justSaved ? (
              <><Check className="size-3 me-1" /> {t("common.saved")}</>
            ) : (
              <><Save className="size-3 me-1" /> {t("common.saveChanges")}</>
            )}
          </Button>
          <Button size="sm" variant="outline" onClick={handleDiscard} disabled={!isDirty} className="h-8 text-xs">
            <Undo2 className="size-3 me-1" /> {t("common.discard")}
          </Button>
          <Button size="sm" variant="secondary" onClick={handleTestKey} disabled={testing} className="h-8 text-xs">
            {testing ? t("settings.ai.testing") : t("settings.ai.testConnection")}
          </Button>
          <Button size="sm" variant="ghost" onClick={handleClearKey} className="h-8 text-xs ms-auto">
            <Trash2 className="size-3 me-1" /> {t("settings.ai.clearKey")}
          </Button>
        </div>
        {saveRefused && (
          <p className="text-2xs font-medium text-amber-600 dark:text-amber-400 pt-2">
            {t(saveRefused === "clear" ? "settings.ai.clearRefused" : "settings.ai.saveRefused")}
          </p>
        )}
      </div>
    </Card>
  );
}

/* ─── Keyboard shortcuts section ────────────────────────────────────── */
