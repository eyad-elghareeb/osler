/**
 * The read-only metadata panel.
 *
 * Visibility of the promote action is decided by the caller: `canPromote`
 * arrives already resolved from the capability, so this file never reads
 * `capabilities` and cannot decide on its own to show a privileged control.
 */
"use client";

import * as React from "react";
import { formatNumber } from "@/lib/number-format";
import { Loader2, PackagePlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useI18n } from "@/components/osler/i18n-provider";
import { dateLocale } from "@/lib/osler/i18n";
import { formatBytes } from "@/components/osler/admin/editors/image-upload";
import type { ContentObject } from "@/components/osler/admin/admin-api";

export function ContentMetaDialog({
  open,
  onOpenChange,
  isRawMode,
  obj,
  rawR2Key,
  binaryArtifact,
  previewSize,
  bodyLength,
  showAdvancedFields,
  canPromote,
  promoteBusy,
  onPromote,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isRawMode: boolean;
  obj: ContentObject | null;
  rawR2Key?: string;
  binaryArtifact: boolean;
  previewSize: number | null;
  bodyLength: number;
  showAdvancedFields: boolean;
  canPromote: boolean;
  promoteBusy: boolean;
  onPromote: () => void;
}) {
  const { t, lang } = useI18n();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md p-4 sm:p-6">
        <DialogContent className="sm:max-w-md p-4 sm:p-6">
          <DialogHeader>
            <DialogTitle>{t("admin.content.editor.metadata")}</DialogTitle>
          </DialogHeader>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
            {!isRawMode && obj ? (
              <>
                <div className="min-w-0">
                  <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.col.type")}</dt>
                  <dd className="mt-0.5"><Badge variant="outline" className="font-mono">{obj.content_type}</Badge></dd>
                </div>
                <div className="min-w-0">
                  <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.language")}</dt>
                  <dd className="mt-0.5 truncate">{obj.language}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.col.author")}</dt>
                  <dd className="mt-0.5 truncate"><bdi>@{obj.creator_username ?? obj.created_by.slice(0, 8)}</bdi></dd>
                </div>
                <div className="min-w-0">
                  <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.col.updated")}</dt>
                  <dd className="mt-0.5 truncate">{new Date(obj.updated_at).toLocaleString(dateLocale(lang))}</dd>
                </div>
                {showAdvancedFields && (
                  <>
                    <div className="col-span-2 border-t border-border pt-2 mt-1">
                      <div className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.editor.advanced")}</div>
                    </div>
                    <div className="col-span-2 min-w-0">
                      <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.metadata.id")}</dt>
                      <dd className="mt-0.5 font-mono break-all">{obj.id}</dd>
                    </div>
                    <div className="col-span-2 min-w-0">
                      <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.metadata.r2Key")}</dt>
                      <dd className="mt-0.5 font-mono break-all">{obj.r2_key_base}</dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.metadata.created")}</dt>
                      <dd className="mt-0.5">{new Date(obj.created_at).toLocaleString(dateLocale(lang))}</dd>
                    </div>
                    {obj.submitted_at && (
                      <div className="min-w-0">
                        <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.metadata.submitted")}</dt>
                        <dd className="mt-0.5">{new Date(obj.submitted_at).toLocaleString(dateLocale(lang))}</dd>
                      </div>
                    )}
                    {obj.reviewed_at && (
                      <div className="min-w-0">
                        <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.metadata.reviewed")}</dt>
                        <dd className="mt-0.5">{new Date(obj.reviewed_at).toLocaleString(dateLocale(lang))}</dd>
                      </div>
                    )}
                  </>
                )}
              </>
            ) : (
              <>
                <div className="col-span-2 min-w-0">
                  <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.metadata.r2Key")}</dt>
                  <dd className="mt-0.5 font-mono break-all">{rawR2Key}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.content.editor.rawSize")}</dt>
                  <dd className="mt-0.5 font-mono">{binaryArtifact ? (previewSize != null ? formatBytes(previewSize) : "—") : `${formatNumber(bodyLength)} chars`}</dd>
                </div>
              </>
            )}
          </dl>
          {isRawMode && canPromote && (
            <div className="border-t border-border pt-3">
              <Button size="sm" className="w-full" onClick={onPromote} disabled={promoteBusy}>
                {promoteBusy ? <Loader2 className="me-1.5 size-3.5 animate-spin" /> : <PackagePlus className="me-1.5 size-3.5" />}
                {t("admin.content.editor.promote")}
              </Button>
              <p className="text-2xs text-muted-foreground mt-1.5 leading-relaxed">
                {t("admin.content.editor.promoteHint")}
              </p>
            </div>
          )}
        </DialogContent>
      </DialogContent>
    </Dialog>
  );
}
