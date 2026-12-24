/**
 * The duplicate scan dialog: intra-pack pairs and library matches.
 *
 * The merge preview needs the live draft, so the caller supplies
 * `mergedTagsFor` rather than this file reaching into a ref it does not own.
 */
"use client";

import * as React from "react";
import { GitMerge, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useI18n } from "@/components/osler/i18n-provider";
import type { LibraryMatch, StemPair } from "@/components/osler/admin/editors/duplicates";
import { formatPercent } from "@/lib/number-format";

export function DuplicateScanDialog({
  open,
  onOpenChange,
  tab,
  onTabChange,
  phase,
  results,
  intraPairs,
  mergedTagsFor,
  onJumpToQuestion,
  readOnly,
  mergingPair,
  onMergePair,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tab: "intra" | "library";
  onTabChange: (tab: "intra" | "library") => void;
  phase: "loading" | "comparing" | "done";
  results: LibraryMatch[];
  intraPairs: StemPair[];
  mergedTagsFor: (pair: StemPair) => string[];
  onJumpToQuestion: (qid: string) => void;
  readOnly: boolean;
  mergingPair: string | null;
  onMergePair: (pair: StemPair) => void;
}) {
  const { t, lang } = useI18n();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl p-4 sm:p-6">
        <DialogContent className="sm:max-w-2xl p-4 sm:p-6">
          <DialogHeader>
            <DialogTitle>{t("admin.content.editor.dupScanTitle")}</DialogTitle>
          </DialogHeader>
          <Tabs value={tab} onValueChange={(v) => onTabChange(v as "intra" | "library")}>
            <TabsList>
              <TabsTrigger value="intra">
                {t("admin.content.editor.dupTabIntra", { n: String(intraPairs.length) })}
              </TabsTrigger>
              <TabsTrigger value="library">{t("admin.content.editor.dupTabLibrary")}</TabsTrigger>
            </TabsList>
            <TabsContent value="intra">
              {intraPairs.length === 0 ? (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  {t("admin.content.editor.dupIntraNone")}
                </p>
              ) : (
                <div className="max-h-[60vh] overflow-y-auto divide-y divide-border">
                  <p className="pb-2 text-xs text-muted-foreground">
                    {t("admin.content.editor.dupMergeHint")}
                  </p>
                  {intraPairs.map((pair) => {
                    const key = `${pair.a.id}≈${pair.b.id}`;
                    const mergedTags = mergedTagsFor(pair);
                    return (
                      <div key={key} className="flex items-start gap-3 py-2.5">
                        <Badge variant="outline" className="mt-0.5 shrink-0 tabular-nums">
                          {formatPercent(lang, Math.round(pair.score * 100))}
                        </Badge>
                        <div className="min-w-0 flex-1">
                          <button
                            type="button"
                            onClick={() => onJumpToQuestion(pair.a.id)}
                            className="block truncate font-mono text-xs text-primary hover:underline"
                            title={pair.a.stem}
                          >
                            {pair.a.id}
                          </button>
                          <p className="text-sm line-clamp-2">{pair.a.stem}</p>
                          <button
                            type="button"
                            onClick={() => onJumpToQuestion(pair.b.id)}
                            className="mt-1 block truncate font-mono text-xs text-primary hover:underline"
                            title={pair.b.stem}
                          >
                            {pair.b.id}
                          </button>
                          <p className="text-sm line-clamp-2 text-muted-foreground">{pair.b.stem}</p>
                          {mergedTags.length > 0 && (
                            <p className="mt-1 text-xs text-muted-foreground">
                              {t("admin.content.editor.dupMergedTags", { tags: mergedTags.join(", ") })}
                            </p>
                          )}
                        </div>
                        <Button
                          variant="outline"
                          size="xs"
                          disabled={readOnly || mergingPair !== null}
                          onClick={() => onMergePair(pair)}
                          title={t("admin.content.editor.dupMergeTitle", { a: pair.a.id, b: pair.b.id })}
                        >
                          {mergingPair === key ? (
                            <Loader2 className="size-3 animate-spin" />
                          ) : (
                            <GitMerge className="size-3 sm:me-1" />
                          )}
                          <span className="hidden sm:inline">{t("admin.content.editor.dupMerge")}</span>
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}
            </TabsContent>
            <TabsContent value="library">
              {phase !== "done" ? (
                <div className="flex items-center gap-2 py-8 justify-center text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" />
                  {phase === "loading" ? t("admin.content.editor.dupLoading") : t("admin.content.editor.dupComparing")}
                </div>
              ) : results.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              {t("admin.content.editor.dupNone")}
            </p>
          ) : (
            <div className="max-h-[60vh] overflow-y-auto divide-y divide-border">
              <p className="pb-2 text-xs text-muted-foreground">
                {t("admin.content.editor.dupResults", { n: String(results.length) })}
              </p>
              {results.map((m, i) => (
                <div key={i} className="flex items-start gap-3 py-2.5">
                  <Badge variant="outline" className="mt-0.5 shrink-0 tabular-nums">
                    {formatPercent(lang, Math.round(m.score * 100))}
                  </Badge>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm line-clamp-2">{m.draftStem}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      ↳ {m.packTitle} — <span className="line-clamp-1">{m.matchStem}</span>
                    </p>
                  </div>
                </div>
              ))}
            </div>
              )}
            </TabsContent>
          </Tabs>
        </DialogContent>
      </DialogContent>
    </Dialog>
  );
}
