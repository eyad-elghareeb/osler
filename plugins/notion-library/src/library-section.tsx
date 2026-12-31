"use client";

/**
 * Notion articles inside the Library — the host-rendered surface of
 * the official `osler.notion-library` plugin (off by default). Renders
 * nothing unless the student installed + enabled it. Links live in the
 * account's plugin data; the article itself is the live published
 * Notion page in an embed frame (Osler's server never fetches it).
 */

import * as React from "react";
import { ArrowLeft, ExternalLink, Link2, Plus, Trash2, X } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { SectionHeading } from "@/components/osler/ui-primitives";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { useEscapeLayer } from "@/lib/osler/escape-stack";
import { getPluginData, putPluginData } from "@plugins/_host/api";
import { usePluginSurfaces } from "@plugins/_host/surfaces";
import {
  NOTION_LINKS_KEY, NOTION_MAX_LINKS, NOTION_PLUGIN_ID, parseNotionLink,
  sanitizeNotionLinks, type NotionLink,
} from "@plugins/notion-library/src/notion";

export function NotionLibrarySection() {
  const { t } = useI18n();
  const { toast } = useToast();
  const surfaces = usePluginSurfaces();
  const enabled = surfaces.enabledPluginIds?.includes(NOTION_PLUGIN_ID) === true;
  const [links, setLinks] = React.useState<NotionLink[] | null>(null);
  const [adding, setAdding] = React.useState(false);
  const [draftUrl, setDraftUrl] = React.useState("");
  const [draftTitle, setDraftTitle] = React.useState("");
  const [invalid, setInvalid] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [open, setOpen] = React.useState<NotionLink | null>(null);
  const [frameLoaded, setFrameLoaded] = React.useState(false);

  React.useEffect(() => {
    if (!enabled) { setLinks(null); return; }
    let alive = true;
    getPluginData(NOTION_PLUGIN_ID, NOTION_LINKS_KEY)
      .then((r) => { if (alive) setLinks(sanitizeNotionLinks(r.value)); })
      .catch(() => { if (alive) setLinks([]); });
    return () => { alive = false; };
  }, [enabled]);

  useEscapeLayer(!!open, () => { setOpen(null); return true; });

  if (!enabled || links === null) return null;

  const save = async (next: NotionLink[]) => {
    setBusy(true);
    try {
      await putPluginData(NOTION_PLUGIN_ID, NOTION_LINKS_KEY, next);
      setLinks(next);
      return true;
    } catch {
      toast({ title: t("plugins.failed"), variant: "destructive" });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const add = async () => {
    const parsed = parseNotionLink(draftUrl);
    if (!parsed) { setInvalid(true); haptic("error"); return; }
    if (links.some((l) => l.embedUrl === parsed.embedUrl)) {
      setInvalid(false);
      setAdding(false);
      return;
    }
    const title = draftTitle.trim()
      || decodeURIComponent(parsed.url.split("/").pop() ?? "")
        .replace(/-[0-9a-f]{32}$/i, "").replace(/-/g, " ").trim()
      || "Notion";
    const next = [{
      id: parsed.embedUrl, title, url: parsed.url, embedUrl: parsed.embedUrl,
      addedAt: Date.now(),
    }, ...links].slice(0, NOTION_MAX_LINKS);
    if (await save(next)) {
      haptic("success");
      toast({ title: t("notionLib.added") });
      setDraftUrl(""); setDraftTitle(""); setInvalid(false); setAdding(false);
    }
  };

  return (
    <section aria-label={t("notionLib.title")} className="space-y-2">
      <SectionHeading
        icon={Link2}
        actions={(
          <Button size="sm" variant="outline" onClick={() => { haptic("light"); setAdding((v) => !v); }}>
            <Plus className="size-4" /> {t("notionLib.add")}
          </Button>
        )}
      >
        {t("notionLib.title")}
      </SectionHeading>

      {adding ? (
        <div className="space-y-3 rounded-xl border border-border bg-card p-4">
          <p className="text-sm text-muted-foreground">{t("notionLib.addHint")}</p>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted-foreground">{t("notionLib.linkLabel")}</span>
            <Input
              value={draftUrl}
              onChange={(e) => { setDraftUrl(e.target.value); setInvalid(false); }}
              placeholder="https://your-workspace.notion.site/…"
              dir="ltr"
              aria-invalid={invalid}
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted-foreground">{t("notionLib.titleLabel")}</span>
            <Input
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              placeholder={t("notionLib.titlePlaceholder")}
            />
          </label>
          {invalid ? (
            <p role="alert" className="rounded-lg bg-destructive-soft p-3 text-sm text-destructive">
              {t("notionLib.invalid")}
            </p>
          ) : null}
          <details className="rounded-lg bg-muted/40 p-3 text-sm">
            <summary className="cursor-pointer font-medium">{t("notionLib.howTitle")}</summary>
            <ol className="mt-2 space-y-1.5 text-muted-foreground">
              <li>{t("notionLib.how1")}</li>
              <li>{t("notionLib.how2")}</li>
              <li>{t("notionLib.how3")}</li>
              <li>{t("notionLib.how4")}</li>
            </ol>
          </details>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" loading={busy} disabled={!draftUrl.trim()} onClick={() => void add()}>
              {t("notionLib.save")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setAdding(false)}>
              {t("notionLib.cancel")}
            </Button>
          </div>
        </div>
      ) : null}

      {!links.length && !adding ? (
        <p className="text-sm text-muted-foreground">{t("notionLib.empty")}</p>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          {links.map((link) => (
            <div
              key={link.id}
              className="flex items-center gap-2 rounded-xl border border-border bg-card p-3 transition-colors hover:border-primary/40 hover:shadow-e2"
            >
              <button
                type="button"
                className="min-w-0 flex-1 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded-lg"
                onClick={() => { haptic("selection"); setFrameLoaded(false); setOpen(link); }}
              >
                <span dir="auto" className="block truncate text-sm font-semibold">{link.title}</span>
                <span dir="ltr" className="block truncate text-xs text-muted-foreground">{link.url}</span>
              </button>
              <Button
                size="iconSm" variant="ghost" aria-label={t("notionLib.remove")}
                disabled={busy}
                onClick={() => void save(links.filter((l) => l.id !== link.id))
                  .then((ok) => { if (ok) toast({ title: t("notionLib.removed") }); })}
              >
                <Trash2 className="size-4" />
              </Button>
            </div>
          ))}
        </div>
      )}

      {open ? (
        <div className="fixed inset-0 z-[95] flex flex-col bg-background safe-pt" role="dialog" aria-modal="true" aria-label={open.title}>
          <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border bg-card/60 px-3 backdrop-blur-md sm:px-4">
            <Button size="iconSm" variant="ghost" aria-label={t("notionLib.back")} onClick={() => setOpen(null)}>
              <ArrowLeft className="size-4 rtl:-scale-x-100" />
            </Button>
            <span dir="auto" className="min-w-0 flex-1 truncate text-sm font-semibold">{open.title}</span>
            <Button size="sm" variant="outline" asChild>
              <a href={open.url} target="_blank" rel="noreferrer">
                <ExternalLink className="size-4" /> {t("notionLib.openInNotion")}
              </a>
            </Button>
            <Button size="iconSm" variant="ghost" aria-label={t("gtranslate.close")} onClick={() => setOpen(null)}>
              <X className="size-4" />
            </Button>
          </div>
          {!frameLoaded ? (
            <p className="p-4 text-sm text-muted-foreground">{t("notionLib.loadFailed")}</p>
          ) : null}
          {/* frame-sandbox-exempt: published Notion embed needs its own
              origin to render; URL is validated to *.notion.site/ebd/<id>,
              CSP frame-src admits only that pattern, and the cross-origin
              frame cannot reach the app origin. */}
          <iframe
            src={open.embedUrl}
            title={open.title}
            className="min-h-0 w-full flex-1 border-0 bg-background"
            loading="lazy"
            referrerPolicy="no-referrer"
            onLoad={() => setFrameLoaded(true)}
          />
        </div>
      ) : null}
    </section>
  );
}
