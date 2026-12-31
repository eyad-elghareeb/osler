"use client";

/**
 * Microphone button for written-answer fields — host surface of the
 * official `osler.voice-dictation` plugin (off by default). Renders
 * nothing unless installed + enabled, and the engine chunk / WASM /
 * model load only on the first tap, so disabled devices pay nothing.
 * The live transcript previews beside the button; the final text is
 * appended to the answer once, on stop (never streamed through the
 * editor's whole-value onChange).
 */

import * as React from "react";
import { Loader2, Mic, Square } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { getPluginsState } from "@plugins/_host/api";
import { usePluginSurfaces } from "@plugins/_host/surfaces";
import type { DictationSession, DictationStatus } from "@plugins/voice-dictation/src/engine";

const VOICE_DICTATION_PLUGIN_ID = "osler.voice-dictation";

export function DictationButton({
  value, onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}) {
  const { t } = useI18n();
  const { toast } = useToast();
  const surfaces = usePluginSurfaces();
  const enabled = surfaces.enabledPluginIds?.includes(VOICE_DICTATION_PLUGIN_ID) === true;
  const [status, setStatus] = React.useState<DictationStatus | null>(null);
  const [preview, setPreview] = React.useState("");
  const sessionRef = React.useRef<DictationSession | null>(null);
  const baseRef = React.useRef("");
  const latestRef = React.useRef("");
  const valueRef = React.useRef(value);
  valueRef.current = value;
  const onChangeRef = React.useRef(onChange);
  onChangeRef.current = onChange;

  React.useEffect(() => () => { sessionRef.current?.stop(); }, []);

  if (!enabled) return null;
  const active = status !== null;
  const listening = status?.kind === "listening";

  const finish = (text: string) => {
    sessionRef.current = null;
    setStatus(null);
    setPreview("");
    const clean = text.trim();
    if (!clean) return;
    const base = baseRef.current;
    // Append to whatever the field holds now (the student may have
    // typed while dictating), separated like the photo helper does.
    const current = valueRef.current;
    const merged = current.trim()
      ? `${current.replace(/\s+$/, "")}${base && current.startsWith(base) ? " " : "\n\n"}${clean}`
      : clean;
    onChangeRef.current(merged);
    haptic("success");
  };

  const start = async () => {
    haptic("light");
    baseRef.current = value;
    latestRef.current = "";
    setPreview("");
    setStatus({ kind: "loading" });
    try {
      const [engine, state] = await Promise.all([
        import("@plugins/voice-dictation/src/engine"),
        getPluginsState().catch(() => null),
      ]);
      const install = state?.installs.find(
        (i) => i.pluginId === VOICE_DICTATION_PLUGIN_ID && i.effectiveEnabled,
      );
      if (!install) { setStatus(null); return; }
      const language = typeof install.settings.language === "string"
        ? install.settings.language : "ar-EG";
      sessionRef.current = await engine.startDictation({
        language,
        onStatus: setStatus,
        onText: (text) => { latestRef.current = text; setPreview(text); },
        onDone: finish,
        onError: () => {
          sessionRef.current = null;
          setStatus(null);
          setPreview("");
          toast({ title: t("dictation.failed"), variant: "destructive" });
        },
      });
    } catch (error) {
      sessionRef.current = null;
      setStatus(null);
      setPreview("");
      const name = error instanceof DOMException ? error.name : "";
      toast({
        title: t(name === "NotFoundError" || name === "DevicesNotFoundError"
          ? "dictation.noMic" : "dictation.failed"),
        variant: "destructive",
      });
    }
  };

  const stop = () => {
    haptic("light");
    const session = sessionRef.current;
    if (!session) { finish(latestRef.current); return; }
    session.stop();
    // onDone fires with the final transcript; bound the wait so the
    // button never sticks if the worker dies mid-final-pass.
    window.setTimeout(() => {
      if (sessionRef.current === session) finish(latestRef.current);
    }, 4500);
  };

  return (
    <span className="inline-flex max-w-full items-center gap-2">
      <Button
        size="sm"
        variant={listening ? "destructive" : "outline"}
        aria-label={t(active ? "dictation.stop" : "dictation.start")}
        aria-pressed={active}
        onClick={() => (active ? stop() : void start())}
      >
        {status && !listening
          ? <Loader2 className="size-4 animate-spin" />
          : listening
            ? <Square className="size-4" />
            : <Mic className="size-4" />}
        <span className="hidden sm:inline">
          {t(active ? "dictation.stop" : "dictation.start")}
        </span>
      </Button>
      {status ? (
        <span role="status" className="min-w-0 truncate text-xs text-muted-foreground">
          {status.kind === "downloading"
            ? t("dictation.downloading", { mb: status.mb, pct: status.pct })
            : status.kind === "loading"
              ? t("dictation.loading")
              : preview || t("dictation.listening")}
        </span>
      ) : null}
    </span>
  );
}
