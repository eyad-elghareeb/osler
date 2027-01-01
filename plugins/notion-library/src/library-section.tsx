"use client";

/**
 * Notion articles inside the Library — the host-rendered surface of
 * the official `osler.notion-library` plugin (off by default). The host
 * puts a small Notion icon next to the bookmarks icon; this is the page
 * behind it, shaped like the bookmarks page: article rows and a plus
 * icon that opens the add-link modal. Opening a row hands the link to
 * the host, which renders NotionReader in the same article pane as a
 * normal article (sidebar stays visible on desktop/iPad; a subpage on
 * mobile) — never a full-screen overlay. Renders nothing
 * unless the student installed + enabled it. Links live in the
 * account's plugin data; the article itself is the live published
 * Notion page in an embed frame (Osler's server never fetches it).
 */

import * as React from "react";
import { ArrowLeft, ChevronRight, ExternalLink, Loader2, Plus, Trash2 } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { useEscapeLayer } from "@/lib/osler/escape-stack";
import { cn } from "@/lib/utils";
import { ACCOUNT_SCOPE_EVENT, getPluginData, putPluginData } from "@plugins/_host/api";
import { currentCloudUserId } from "@/lib/osler/cloud/session-store";
import { usePluginSurfaces } from "@plugins/_host/surfaces";
import {
  NOTION_LINKS_KEY, NOTION_MAX_LINKS, NOTION_PLUGIN_ID, parseNotionLink,
  sanitizeNotionLinks, type NotionLink,
} from "@plugins/notion-library/src/notion";

/** The Notion "N" mark as text — no brand asset, reads at icon size. */
export function NotionMark({ className }: { className?: string }) {
  return (
    <span aria-hidden="true" className={cn("font-serif font-bold leading-none", className)}>
      N
    </span>
  );
}

export function NotionLibraryPage({ variant, onOpenArticle, activeId, onCloseArticle }: {
  variant: "sidebar" | "mobile";
  /** Host renders the reader in the normal article pane. */
  onOpenArticle: (link: NotionLink) => void;
  activeId?: string | null;
  onCloseArticle?: () => void;
}) {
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

  React.useEffect(() => {
    if (!enabled) { setLinks(null); return; }
    let alive = true;
    const accountId = currentCloudUserId();
    getPluginData(NOTION_PLUGIN_ID, NOTION_LINKS_KEY)
      .then((r) => { if (alive && currentCloudUserId() === accountId) setLinks(sanitizeNotionLinks(r.value)); })
      .catch(() => { if (alive && currentCloudUserId() === accountId) setLinks([]); });
    return () => { alive = false; };
  }, [enabled]);

  // Links and drafts are per-account: an account switch drops them
  // (the surfaces gate flips off/on and re-reads the new account's).
  React.useEffect(() => {
    const onAccountScope = () => {
      setLinks(null);
      setAdding(false);
      setDraftUrl("");
      setDraftTitle("");
      setInvalid(false);
    };
    window.addEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
    return () => window.removeEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
  }, []);

  if (!enabled) return null;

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
    if (!links || links.some((l) => l.embedUrl === parsed.embedUrl)) {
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

  const remove = (link: NotionLink) => {
    if (!links) return;
    void save(links.filter((l) => l.id !== link.id))
      .then((ok) => {
        if (!ok) return;
        toast({ title: t("notionLib.removed") });
        if (link.id === activeId) onCloseArticle?.();
      });
  };

  const openLink = (link: NotionLink) => {
    haptic("selection");
    onOpenArticle(link);
  };

  return (
    <section aria-label={t("notionLib.title")}>
      {/* Page header, like the bookmarks page: title + plus to add. */}
      <div className={cn(
        "flex items-center justify-between gap-2",
        variant === "sidebar" ? "px-3 pt-2 pb-1" : "pb-2",
      )}>
        <h2 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          <NotionMark className="text-sm normal-case" />
          {t("notionLib.title")}
          {links && links.length > 0 ? <span className="tabular-nums">({links.length})</span> : null}
        </h2>
        <Button
          size="iconSm" variant="ghost"
          aria-label={t("notionLib.add")} title={t("notionLib.add")}
          onClick={() => { haptic("light"); setAdding(true); }}
        >
          <Plus className="size-4" />
        </Button>
      </div>

      {links === null ? (
        <div className="flex justify-center py-10" aria-hidden="true">
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        </div>
      ) : links.length === 0 ? (
        <div className={cn(
          "flex flex-col items-center justify-center text-center",
          variant === "sidebar" ? "py-10 px-3" : "py-16",
        )}>
          <NotionMark className="mb-2 text-3xl text-muted-foreground/40" />
          <p className={cn("text-muted-foreground", variant === "sidebar" ? "text-xs" : "text-sm")}>
            {t("notionLib.empty")}
          </p>
          <Button size="sm" variant="outline" className="mt-3" onClick={() => { haptic("light"); setAdding(true); }}>
            <Plus className="size-4" /> {t("notionLib.add")}
          </Button>
        </div>
      ) : variant === "sidebar" ? (
        /* Same rows as the bookmarks sidebar list. */
        <div className="space-y-0.5">
          {links.map((link) => (
            <div key={link.id} className={cn("group flex items-center rounded-lg hover:bg-muted/60 active:bg-muted/80", link.id === activeId && "bg-primary/10")}>
              <button
                type="button"
                onClick={() => openLink(link)}
                className="flex min-w-0 flex-1 items-center gap-2 px-3 py-1.5 text-start text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded-lg"
              >
                <NotionMark className="shrink-0 text-xs text-muted-foreground" />
                <span dir="auto" className={cn("flex-1 truncate", link.id === activeId && "font-medium")} title={link.title}>{link.title}</span>
              </button>
              <Button
                size="iconSm" variant="ghost" aria-label={`${t("notionLib.remove")}: ${link.title}`}
                className="me-1 shrink-0 text-muted-foreground [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 focus-visible:opacity-100"
                disabled={busy}
                onClick={() => remove(link)}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </div>
          ))}
        </div>
      ) : (
        /* Same article rows as the mobile Library list. */
        <div className="space-y-2">
          {links.map((link) => (
            <div
              key={link.id}
              className="relative flex w-full items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-2 text-start transition-colors hover:border-primary/30 hover:bg-primary/[0.02] active:bg-muted/60 active:border-primary/40"
            >
              <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary-bright">
                <NotionMark className="text-base" />
              </div>
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  dir="auto"
                  onClick={() => openLink(link)}
                  className="osler-stretched-link block w-full truncate text-start text-sm font-medium after:absolute after:inset-0 after:rounded-xl focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-primary/40"
                  title={link.title}
                >
                  {link.title}
                </button>
                <div dir="ltr" className="mt-0.5 truncate text-2xs text-muted-foreground">
                  {link.url}
                </div>
              </div>
              <Button
                size="iconSm" variant="ghost" aria-label={`${t("notionLib.remove")}: ${link.title}`}
                className="relative z-10 shrink-0"
                disabled={busy}
                onClick={() => remove(link)}
              >
                <Trash2 className="size-4" />
              </Button>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground/30 rtl-flip-x" />
            </div>
          ))}
        </div>
      )}

      {/* Add-link modal, opened by the plus icon. */}
      <Dialog open={adding} onOpenChange={(next) => { if (!busy) setAdding(next); }}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("notionLib.add")}</DialogTitle>
            <DialogDescription>{t("notionLib.addHint")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <label className="block space-y-1">
              <span className="text-xs font-medium text-muted-foreground">{t("notionLib.linkLabel")}</span>
              <Input
                value={draftUrl}
                onChange={(e) => { setDraftUrl(e.target.value); setInvalid(false); }}
                placeholder="https://your-workspace.notion.site/…"
                dir="ltr"
                aria-invalid={invalid}
                autoFocus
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
          </div>
          <DialogFooter>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setAdding(false)}>
              {t("notionLib.cancel")}
            </Button>
            <Button size="sm" loading={busy} disabled={!draftUrl.trim()} onClick={() => void add()}>
              {t("notionLib.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

    </section>
  );
}

/**
 * The Notion article reader. The host mounts this in the Library's
 * normal article pane — beside the sidebar on desktop/iPad, as the
 * NavigationStack subpage on mobile — exactly like a normal article.
 * It must never become a fixed full-screen overlay again.
 */
export function NotionReader({ link, onClose }: { link: NotionLink; onClose: () => void }) {
  const { t } = useI18n();
  const [frameLoaded, setFrameLoaded] = React.useState(false);
  React.useEffect(() => {
    setFrameLoaded(false);
    // A cross-origin frame gives no reliable failure signal: its load
    // event can be missed (cached/lazy frames) while the page is visibly
    // rendered, and it also fires for many error pages. Never claim the
    // page failed to load from that alone — show a brief loading hint,
    // then get out of the way. "Open in Notion" stays in the header.
    const timer = window.setTimeout(() => setFrameLoaded(true), 8000);
    return () => window.clearTimeout(timer);
  }, [link.id]);
  useEscapeLayer(true, () => { onClose(); return true; });
  return (
    <div className="flex h-full min-h-0 w-full flex-1 flex-col bg-background" aria-label={link.title}>
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border bg-card/60 px-3 backdrop-blur-md sm:px-4">
        <Button size="iconSm" variant="ghost" aria-label={t("notionLib.back")} onClick={onClose}>
          <ArrowLeft className="size-4 rtl:-scale-x-100" />
        </Button>
        <NotionMark className="shrink-0 text-sm text-muted-foreground" />
        <span dir="auto" className="min-w-0 flex-1 truncate text-sm font-semibold">{link.title}</span>
        <Button size="sm" variant="outline" asChild>
          <a href={link.url} target="_blank" rel="noreferrer">
            <ExternalLink className="size-4" /> {t("notionLib.openInNotion")}
          </a>
        </Button>
      </header>
      {!frameLoaded ? (
        <p role="status" className="flex shrink-0 items-center gap-2 px-4 py-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          {t("notionLib.loading")}
        </p>
      ) : null}
      {/* frame-sandbox-exempt: published Notion embed needs its own
          origin to render; URL is validated to *.notion.site/ebd/<id>,
          CSP frame-src admits only that pattern, and the cross-origin
          frame cannot reach the app origin. */}
      <iframe
        key={link.id}
        src={link.embedUrl}
        title={link.title}
        className="min-h-0 w-full flex-1 border-0 bg-background"
        loading="lazy"
        referrerPolicy="no-referrer"
        onLoad={() => setFrameLoaded(true)}
      />
    </div>
  );
}
