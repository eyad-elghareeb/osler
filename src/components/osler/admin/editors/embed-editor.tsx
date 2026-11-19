"use client";

/** Insert dialog for article embeds — a sandboxed iframe or an inert widget
 *  placeholder. The generated markdown is the single source of truth; both
 *  the admin editor and the student reader re-validate it before creating DOM.
 */

import * as React from "react";
import { Globe2, LayoutTemplate } from "lucide-react";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import {
  iframeMarkup, widgetMarkup, parseHtmlEmbed, type HtmlEmbed,
} from "@/components/osler/milkdown-html-embeds";

export interface EmbedModalHandle {
  open: boolean;
  openIframe: () => void;
  openWidget: () => void;
  close: () => void;
  modal: React.ReactNode;
}

export function useEmbedModal(onInsert: (markup: string) => void): EmbedModalHandle {
  const { t } = useI18n();
  const [mode, setMode] = React.useState<"iframe" | "widget" | null>(null);
  const [url, setUrl] = React.useState("");
  const [title, setTitle] = React.useState("");
  const [preset, setPreset] = React.useState<"default" | "video" | "presentation">("default");
  const [width, setWidth] = React.useState("");
  const [height, setHeight] = React.useState("");
  const [widgetName, setWidgetName] = React.useState("");
  const [widgetLabel, setWidgetLabel] = React.useState("");
  const [widgetProps, setWidgetProps] = React.useState("{}");
  const [error, setError] = React.useState<string | null>(null);

  const close = React.useCallback(() => { setMode(null); setError(null); }, []);
  const openIframe = React.useCallback(() => {
    setUrl(""); setTitle(""); setPreset("default"); setWidth(""); setHeight("");
    setError(null); setMode("iframe");
  }, []);
  const openWidget = React.useCallback(() => {
    setWidgetName(""); setWidgetLabel(""); setWidgetProps("{}");
    setError(null); setMode("widget");
  }, []);

  const insert = () => {
    const markup = mode === "iframe"
      ? iframeMarkup({ src: url, title, preset, width, height, allowFullscreen: preset !== "default" })
      : mode === "widget"
        ? widgetMarkup({ name: widgetName, label: widgetLabel, props: widgetProps })
        : null;
    if (!markup) {
      haptic("error");
      setError(t("editor.embed.invalid"));
      return;
    }
    // The reader re-validates the preset against the URL. Catch a mismatch
    // here so the author isn't surprised by a silently strict frame.
    const parsed = parseHtmlEmbed(markup);
    if (parsed?.kind === "iframe" && preset !== "default" && parsed.preset === "default") {
      haptic("error");
      setError(t("editor.embed.presetMismatch"));
      return;
    }
    haptic("success");
    onInsert(markup);
    close();
  };

  const modal = (
    <Dialog open={mode !== null} onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent aria-describedby={undefined} className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {mode === "iframe" ? <Globe2 className="size-4 text-primary" /> : <LayoutTemplate className="size-4 text-primary" />}
            {mode === "iframe" ? t("editor.embed.iframeTitle") : t("editor.embed.widgetTitle")}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-3 py-2">
          {mode === "iframe" ? (
            <>
              <label className="block space-y-1">
                <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{t("editor.embed.url")}</span>
                <Input value={url} onChange={(e) => { setUrl(e.target.value); setError(null); }} placeholder={t("editor.embed.urlPlaceholder")} dir="ltr" />
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{t("editor.embed.title")}</span>
                <Input value={title} onChange={(e) => setTitle(e.target.value)} />
              </label>
              <div className="grid grid-cols-3 gap-2">
                {(["default", "video", "presentation"] as const).map((p) => (
                  <Button key={p} variant={preset === p ? "default" : "outline"} size="sm" onClick={() => setPreset(p)}>
                    {t(`editor.embed.preset.${p}` as Parameters<typeof t>[0])}
                  </Button>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">{t("editor.embed.presetHint")}</p>
              <div className="grid grid-cols-2 gap-2">
                <Input value={width} onChange={(e) => setWidth(e.target.value)} placeholder={t("editor.embed.width")} />
                <Input value={height} onChange={(e) => setHeight(e.target.value)} placeholder={t("editor.embed.height")} />
              </div>
            </>
          ) : (
            <>
              <label className="block space-y-1">
                <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{t("editor.embed.widgetKind")}</span>
                <Input value={widgetName} onChange={(e) => { setWidgetName(e.target.value); setError(null); }} placeholder={t("editor.embed.widgetPlaceholder")} dir="ltr" />
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{t("editor.embed.widgetLabel")}</span>
                <Input value={widgetLabel} onChange={(e) => setWidgetLabel(e.target.value)} />
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{t("editor.embed.widgetProps")}</span>
                <Input value={widgetProps} onChange={(e) => setWidgetProps(e.target.value)} className="font-mono text-xs" dir="ltr" />
              </label>
              <p className="text-xs text-muted-foreground">{t("editor.embed.widgetHint")}</p>
            </>
          )}
          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={close}>{t("common.cancel")}</Button>
          <Button onClick={insert}>{t("editor.embed.insert")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );

  return { open: mode !== null, openIframe, openWidget, close, modal };
}

/** Narrowing helper shared with host components. */
export function isEmbedKind(value: string | null | undefined): value is HtmlEmbed["kind"] {
  return value === "iframe" || value === "widget" || value === "image";
}
