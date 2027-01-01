"use client";

/**
 * Google Translate result panel — host surface of the official
 * `osler.google-translate` plugin. Mounted (lazily) in the app shell;
 * renders nothing until the context-menu item fires the host-widget
 * event with a selection the student explicitly confirmed sending.
 */

import * as React from "react";
import { Check, Copy, Languages, Loader2, X } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { useEscapeLayer } from "@/lib/osler/escape-stack";
import { isRestrictedSession, useRestrictedSession } from "@/lib/osler/restricted-session";
import { ACCOUNT_SCOPE_EVENT, getPluginsState, HOST_WIDGET_OPEN_EVENT } from "@plugins/_host/api";
import {
  GOOGLE_TRANSLATE_PLUGIN_ID, googleTargetFor, googleTranslate,
} from "@plugins/google-translate/src/translate";

interface PanelState {
  loading: boolean;
  text: string;
  error: boolean;
}

export function GoogleTranslatePanel() {
  const { t } = useI18n();
  const { toast } = useToast();
  const [panel, setPanel] = React.useState<PanelState | null>(null);
  const [copied, setCopied] = React.useState(false);
  const abortRef = React.useRef<AbortController | null>(null);

  const close = React.useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setPanel(null);
    setCopied(false);
  }, []);
  useEscapeLayer(!!panel, () => { close(); return true; });
  // A timed/exam attempt starting while the panel is open closes
  // it and aborts any in-flight send: selected attempt text must
  // not leave the device from inside the attempt.
  const restricted = useRestrictedSession();
  React.useEffect(() => {
    if (restricted) close();
  }, [restricted, close]);

  React.useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent).detail as
        | string | { target?: string; selection?: string } | undefined;
      const target = typeof detail === "string" ? detail : detail?.target;
      if (target !== "google-translate") return;
      if (isRestrictedSession()) return;
      const selection = typeof detail === "object" ? detail.selection?.trim() : "";
      if (!selection) return; // settings card: nothing to translate
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setCopied(false);
      setPanel({ loading: true, text: "", error: false });
      void (async () => {
        try {
          // Respect the student's fixed target setting when set.
          let fixed: string | undefined;
          try {
            const state = await getPluginsState();
            const install = state.installs.find(
              (i) => i.pluginId === GOOGLE_TRANSLATE_PLUGIN_ID && i.effectiveEnabled,
            );
            if (!install) { close(); return; }
            fixed = typeof install.settings.target === "string" ? install.settings.target : undefined;
          } catch { /* fall through to auto direction */ }
          // Closed (or the account switched) while reading settings:
          // the selection must not leave the device now.
          if (controller.signal.aborted || abortRef.current !== controller) return;
          if (isRestrictedSession()) { close(); return; }
          const targetLang = fixed === "ar" || fixed === "en" ? fixed : googleTargetFor(selection);
          const text = await googleTranslate(selection, targetLang, controller.signal);
          if (abortRef.current === controller) setPanel({ loading: false, text, error: false });
        } catch {
          if (abortRef.current === controller && !controller.signal.aborted) {
            setPanel({ loading: false, text: "", error: true });
          }
        }
      })();
    };
    window.addEventListener(HOST_WIDGET_OPEN_EVENT, onOpen);
    // The selection and its translation belong to the account that
    // confirmed sending them; an account switch closes the panel.
    window.addEventListener(ACCOUNT_SCOPE_EVENT, close);
    return () => {
      window.removeEventListener(HOST_WIDGET_OPEN_EVENT, onOpen);
      window.removeEventListener(ACCOUNT_SCOPE_EVENT, close);
    };
  }, [close]);

  if (!panel) return null;
  return (
    <div
      role="dialog"
      aria-modal="false"
      aria-label={t("gtranslate.title")}
      className="fixed inset-x-3 bottom-[calc(var(--osler-float-bottom,0px)+0.75rem)] z-[100] mx-auto max-w-lg rounded-2xl border border-border bg-popover p-4 text-popover-foreground shadow-e4"
    >
      <div className="mb-2 flex items-center gap-2">
        <Languages className="size-4 text-muted-foreground" />
        <span className="flex-1 text-sm font-semibold">{t("gtranslate.title")}</span>
        {panel.text ? (
          <Button
            size="iconSm" variant="ghost" aria-label={t("gtranslate.copy")}
            onClick={() => {
              haptic("light");
              void navigator.clipboard.writeText(panel.text).then(() => {
                setCopied(true);
                toast({ title: t("gtranslate.copied") });
              }).catch(() => undefined);
            }}
          >
            {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
          </Button>
        ) : null}
        <Button size="iconSm" variant="ghost" aria-label={t("gtranslate.close")} onClick={close}>
          <X className="size-4" />
        </Button>
      </div>
      {panel.loading ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> {t("gtranslate.loading")}
        </p>
      ) : panel.error ? (
        <p role="alert" className="text-sm text-destructive">{t("gtranslate.failed")}</p>
      ) : (
        <p dir="auto" className="max-h-48 overflow-y-auto whitespace-pre-wrap text-sm leading-relaxed">
          {panel.text}
        </p>
      )}
    </div>
  );
}
