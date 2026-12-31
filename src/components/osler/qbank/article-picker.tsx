"use client";

import * as React from "react";
import { BookOpen, ChevronRight, FileText, Folder, Globe, Link2, Sparkles } from "lucide-react";
import type { ContentTreeNode } from "@/lib/osler/types";
import type { RelatedArticle } from "@/lib/osler/related-articles";
import { articleLeavesOf } from "@/lib/osler/related-articles";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { useI18n } from "@/components/osler/i18n-provider";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { LoadingState } from "@/components/osler/ui-primitives";
import { NotionLibraryPage, NotionReader } from "@/components/osler/lazy-tools";
import { usePluginSurfaces } from "@plugins/_host/surfaces";
import type { NotionLink } from "@plugins/notion-library/src/notion";

/**
 * The in-session library picker.
 *
 * One column at every width: articles linked to (or matched with) the
 * current question first, then the library as folder cards the student
 * drills into with a breadcrumb. The previous two-pane tree squeezed the
 * article grid into a sliver on phones and gave no hint which article
 * belonged to the question on screen.
 */

function ArticleIcon({ uid }: { uid: string }) {
  if (/\.pdf$/i.test(uid)) return <FileText className="size-4" />;
  if (/\.html$/i.test(uid)) return <Globe className="size-4" />;
  return <BookOpen className="size-4" />;
}

function folderTrail(uid: string): string {
  const parts = uid.split("/").filter(Boolean);
  return parts.slice(0, -1).join(" / ");
}

function ArticleCard({
  node,
  kind,
  onOpen,
}: {
  node: ContentTreeNode;
  kind?: RelatedArticle["kind"];
  onOpen: (uid: string) => void;
}) {
  const { t } = useI18n();
  const trail = folderTrail(node.uid);
  return (
    <button
      type="button"
      onClick={() => { haptic("light"); onOpen(node.uid); }}
      title={node.title}
      className={cn(
        "group flex w-full min-w-0 items-start gap-3 rounded-xl border bg-card p-3 text-start",
        "transition-[border-color,box-shadow,transform] hover:border-primary/40 hover:shadow-e2 active:scale-[0.99]",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
        kind === "linked" ? "border-primary/30" : "border-border",
      )}
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-primary/20 bg-primary/10 text-primary">
        <ArticleIcon uid={node.uid} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          {/* min-w-0 + flex-1 or the flex row refuses to shrink the title
              below its full text width and the shrink-0 badge (and the
              whole card, in the two-column grid) overflows instead of
              the title ellipsising. */}
          <span className="min-w-0 flex-1 truncate text-sm font-semibold">{node.title}</span>
          {kind && (
            <span className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-2xs font-medium",
              kind === "linked" ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground",
            )}>
              {kind === "linked" ? <Link2 className="size-3" /> : <Sparkles className="size-3" />}
              {t(kind === "linked" ? "qbank.session.linkedArticle" : "qbank.session.suggestedArticle")}
            </span>
          )}
        </span>
        {/* No `block` beside line-clamp-2: it overrides line-clamp's
            -webkit-box display and the clamp silently stops clamping. */}
        {node.description && (
          <span className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{node.description}</span>
        )}
        {trail && <span className="mt-1 block truncate text-2xs text-muted-foreground">{trail}</span>}
      </span>
      <ChevronRight className="mt-1 size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 rtl:group-hover:-translate-x-0.5 rtl-flip-x" />
    </button>
  );
}

export function ArticlePickerDialog({
  open,
  onOpenChange,
  tree,
  loading = false,
  related,
  onOpenArticle,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tree: ContentTreeNode[];
  /** The library tree is still loading: show a loading state, not the
   *  empty message — the tree starts empty and fills in async, so an
   *  empty tree alone cannot tell "still loading" from "no articles". */
  loading?: boolean;
  related: RelatedArticle[];
  onOpenArticle: (uid: string) => void;
}) {
  const { t } = useI18n();
  const [stack, setStack] = React.useState<ContentTreeNode[]>([]);
  // Notion articles are library articles too: when the (off-by-default)
  // plugin is enabled they sit in this picker beside the normal library
  // and open in the reader inside the dialog, back returning to the list.
  // Exam mode never reaches this picker, same as the normal library.
  const pluginSurfaces = usePluginSurfaces();
  const notionEnabled = pluginSurfaces.enabledPluginIds?.includes("osler.notion-library") === true;
  const [activeNotion, setActiveNotion] = React.useState<NotionLink | null>(null);

  React.useEffect(() => {
    if (open) { setStack([]); setActiveNotion(null); }
  }, [open]);
  React.useEffect(() => {
    if (!notionEnabled) setActiveNotion(null);
  }, [notionEnabled]);

  const current = stack[stack.length - 1];
  const nodes = current ? current.items ?? [] : tree;
  const folders = nodes.filter((n) => n.items?.length);
  const articles = nodes.filter((n) => !n.items?.length);
  const total = React.useMemo(() => articleLeavesOf(tree).length, [tree]);

  const openArticle = (uid: string) => {
    onOpenChange(false);
    onOpenArticle(uid);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* sm:max-w-3xl, not max-w-3xl: the Dialog primitive's own
          sm:max-w-lg wins over an unprefixed max-w at desktop widths,
          which squeezed the two-column card grid into ~235px cards and
          truncated every title to a few characters. */}
      <DialogContent className="flex h-[min(38rem,88dvh)] flex-col overflow-hidden p-0 sm:max-w-3xl">
        {activeNotion ? (
          <NotionReader link={activeNotion} onClose={() => setActiveNotion(null)} />
        ) : (
        <>
        {/* Design padding only: the dialog is centred, so folding the
            status-bar inset in left dead space above the title on inset
            tablets. pe-12 reserves the floating close button's column. */}
        <DialogHeader className="shrink-0 border-b border-border ps-4 pe-12 pb-3 pt-3">
          <DialogTitle className="flex items-center gap-3 text-start">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-primary/20 bg-primary/10 text-primary">
              <BookOpen className="size-4" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate">{t("qbank.session.openArticle")}</span>
              <span className="block text-xs font-normal leading-snug text-muted-foreground">
                {t("qbank.session.articlePickerSubtitle")}
              </span>
            </span>
          </DialogTitle>
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto osler-scroll px-4 py-3">
          {loading && tree.length === 0 && !notionEnabled ? (
            <LoadingState label={t("qbank.session.loadingArticles")} />
          ) : tree.length === 0 && !notionEnabled ? (
            <p className="py-8 text-center text-sm text-muted-foreground">{t("qbank.session.noArticles")}</p>
          ) : (
            <>
              {related.length > 0 && stack.length === 0 && (
                <section aria-label={t("qbank.session.relatedToQuestion")} className="mb-4">
                  <h3 className="mb-2 flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                    <Link2 className="size-3.5" />
                    {t("qbank.session.relatedToQuestion")}
                  </h3>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {related.map((entry) => (
                      <ArticleCard key={entry.node.uid} node={entry.node} kind={entry.kind} onOpen={openArticle} />
                    ))}
                  </div>
                </section>
              )}

              {notionEnabled && stack.length === 0 && (
                <div className="mb-4">
                  <NotionLibraryPage
                    variant="mobile"
                    onOpenArticle={setActiveNotion}
                    activeId={null}
                    onCloseArticle={() => setActiveNotion(null)}
                  />
                </div>
              )}

              {tree.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">{t("qbank.session.noArticles")}</p>
              ) : (
              <section aria-label={t("qbank.session.browseLibrary")}>
                <div className="mb-2 flex flex-wrap items-center gap-1 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                  <button
                    type="button"
                    onClick={() => { haptic("selection"); setStack([]); }}
                    className="rounded-xs px-1 py-0.5 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                  >
                    {t("qbank.session.browseLibrary")}
                  </button>
                  {stack.map((node, i) => (
                    <React.Fragment key={node.uid}>
                      <ChevronRight className="size-3 rtl-flip-x" />
                      <button
                        type="button"
                        onClick={() => { haptic("selection"); setStack(stack.slice(0, i + 1)); }}
                        className="max-w-40 truncate rounded-xs px-1 py-0.5 normal-case tracking-normal hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                      >
                        {node.title}
                      </button>
                    </React.Fragment>
                  ))}
                  <span className="ms-auto font-normal normal-case tracking-normal">{total}</span>
                </div>

                {folders.length > 0 && (
                  <div className="mb-2 grid gap-2 sm:grid-cols-2">
                    {folders.map((folder) => (
                      <button
                        key={folder.uid}
                        type="button"
                        onClick={() => { haptic("selection"); setStack([...stack, folder]); }}
                        title={folder.title}
                        className="flex w-full min-w-0 items-center gap-3 rounded-xl border border-border bg-muted/30 p-3 text-start transition-[border-color,box-shadow,transform] hover:border-primary/40 hover:shadow-e2 active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                      >
                        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                          <Folder className="size-4" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-semibold">{folder.title}</span>
                          <span className="block text-2xs text-muted-foreground">
                            {articleLeavesOf([folder]).length} · {t("qbank.session.articles")}
                          </span>
                        </span>
                        <ChevronRight className="size-4 shrink-0 text-muted-foreground rtl-flip-x" />
                      </button>
                    ))}
                  </div>
                )}

                {articles.length > 0 ? (
                  <div className="grid gap-2 sm:grid-cols-2">
                    {articles.map((node) => (
                      <ArticleCard key={node.uid} node={node} onOpen={openArticle} />
                    ))}
                  </div>
                ) : folders.length === 0 ? (
                  <p className="py-6 text-center text-sm text-muted-foreground">{t("qbank.session.noArticles")}</p>
                ) : null}
              </section>
              )}
            </>
          )}
        </div>
        </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Related-article chips under the explanation: one tap into the reading. */
export function RelatedArticlesStrip({
  related,
  onOpenArticle,
}: {
  related: RelatedArticle[];
  onOpenArticle: (uid: string) => void;
}) {
  const { t } = useI18n();
  if (related.length === 0) return null;
  return (
    <section
      aria-label={t("qbank.session.relatedToQuestion")}
      className="mt-3 rounded-xl border border-primary/20 bg-primary/5 p-3"
    >
      <h3 className="mb-2 flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
        <BookOpen className="size-3.5" />
        {t("qbank.session.relatedToQuestion")}
      </h3>
      <div className="flex flex-wrap gap-2">
        {related.map((entry) => (
          <button
            key={entry.node.uid}
            type="button"
            onClick={() => { haptic("light"); onOpenArticle(entry.node.uid); }}
            title={t("qbank.session.readArticle")}
            className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-xs font-medium transition-[border-color,box-shadow,transform] hover:border-primary/40 hover:shadow-e2 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            {entry.kind === "linked" ? <Link2 className="size-3.5 shrink-0 text-primary" /> : <Sparkles className="size-3.5 shrink-0 text-muted-foreground" />}
            <span className="min-w-0 truncate">{entry.node.title}</span>
          </button>
        ))}
      </div>
    </section>
  );
}
