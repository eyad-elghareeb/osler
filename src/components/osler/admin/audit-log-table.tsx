"use client";

import { useCallback, useEffect, useState } from "react";
import { ClipboardList, Download, Loader2, ScrollText, Search, X } from "lucide-react";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import { adminApi, errText, type AdminAuditEntry } from "@/components/osler/admin/admin-api";
import { AdminTable } from "@/components/osler/admin/admin-table";
import { useAdminSettings } from "@/components/osler/admin/admin-settings-context";
import { useToast } from "@/hooks/use-toast";
import { OptInBlock, useAutoPrime } from "@/components/osler/admin/opt-in-data";
import { downloadBlob } from "@/lib/osler/download";
import { dateLocale } from "@/lib/osler/i18n";

const ACTION_COLORS: Record<string, string> = {
  change_role:      "bg-primary-soft text-primary border-primary/30",
  delete_user:      "bg-destructive-soft text-destructive border-destructive/30",
  reset_password:   "bg-warning-soft text-warning border-warning/30",
  revoke_sessions:  "bg-warning-soft text-warning border-warning/30",
  create_content:   "bg-muted text-muted-foreground border-border",
  submit_content:   "bg-warning-soft text-warning border-warning/30",
  approve:          "bg-success-soft text-success border-success/30",
  reject:           "bg-destructive-soft text-destructive border-destructive/30",
  publish_direct:   "bg-success-soft text-success border-success/30",
  unpublish:        "bg-muted text-muted-foreground border-border",
  delete_content:   "bg-destructive-soft text-destructive border-destructive/30",
  exam_create:      "bg-primary-soft text-primary border-primary/30",
  exam_release:     "bg-success-soft text-success border-success/30",
  exam_delete:      "bg-destructive-soft text-destructive border-destructive/30",
  exam_convert:     "bg-muted text-muted-foreground border-border",
  exam_attempt_grade: "bg-primary-soft text-primary border-primary/30",
  exam_grading_import: "bg-success-soft text-success border-success/30",
};

const ACTION_FILTERS: { value: string; labelKey: string }[] = [
  { value: "all",              labelKey: "admin.audit.filter.all" },
  { value: "change_role",      labelKey: "admin.audit.filter.change_role" },
  { value: "delete_user",      labelKey: "admin.audit.filter.delete_user" },
  { value: "reset_password",   labelKey: "admin.audit.filter.reset_password" },
  { value: "revoke_sessions",  labelKey: "admin.audit.filter.revoke_sessions" },
  { value: "create_content",   labelKey: "admin.audit.filter.create_content" },
  { value: "submit_content",   labelKey: "admin.audit.filter.submit_content" },
  { value: "approve",          labelKey: "admin.audit.filter.approve" },
  { value: "reject",           labelKey: "admin.audit.filter.reject" },
  { value: "publish_direct",   labelKey: "admin.audit.filter.publish_direct" },
  { value: "unpublish",        labelKey: "admin.audit.filter.unpublish" },
  { value: "delete_content",   labelKey: "admin.audit.filter.delete_content" },
  { value: "exam_create",      labelKey: "admin.audit.filter.exam_create" },
  { value: "exam_release",     labelKey: "admin.audit.filter.exam_release" },
  { value: "exam_convert",     labelKey: "admin.audit.filter.exam_convert" },
  { value: "exam_attempt_grade", labelKey: "admin.audit.filter.exam_attempt_grade" },
  { value: "exam_grading_import", labelKey: "admin.audit.filter.exam_grading_import" },
  { value: "exam_delete",      labelKey: "admin.audit.filter.exam_delete" },
];

/** Human label for an audit action, falling back to the raw enum so a new
 *  server-side action is still visible (and diagnosable) before a translation
 *  ships. */
function actionLabel(t: (k: never) => string, action: string): string {
  const key = `admin.audit.action.${action}` as never;
  const label = t(key);
  return label && label !== key ? label : action;
}

export function AuditLogTable() {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const { settings } = useAdminSettings();
  const [entries, setEntries] = useState<AdminAuditEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [action, setAction] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [loading, setLoading] = useState(false);
  // Deferred: the audit log (the heaviest admin read — an indexed range scan
  // per page) waits for an explicit click.
  const [primed, setPrimed] = useState(false);
  const [failed, setFailed] = useState(false);
  const [exporting, setExporting] = useState(false);
  // Page size is an admin preference; the Worker clamps it server-side too.
  // Changing it on a later page would strand the view, so jump back to 1.
  // Guard a hand-edited localStorage value (0/negative/NaN) like users-table.
  const rawPageSize = settings.pageSize;
  const pageSize = Number.isFinite(rawPageSize) && rawPageSize > 0 ? Math.min(100, Math.floor(rawPageSize)) : 25;
  useEffect(() => { setPage(1); }, [pageSize]);

  const load = useCallback(() => {
    setLoading(true);
    const filters: { q?: string; from?: number; to?: number } = {};
    if (appliedQuery.trim()) filters.q = appliedQuery.trim();
    // <input type="date"> yields YYYY-MM-DD — expand to full-day ms bounds.
    if (from) {
      const ms = Date.parse(`${from}T00:00:00`);
      if (Number.isFinite(ms)) filters.from = ms;
    }
    if (to) {
      const ms = Date.parse(`${to}T23:59:59.999`);
      if (Number.isFinite(ms)) filters.to = ms;
    }
    adminApi.auditLog(page, action === "all" ? undefined : action, pageSize, filters)
      .then((r) => { setEntries(r.items); setTotal(r.total); setFailed(false); })
      .catch((err) => {
        setFailed(true);
        toast({ title: t("admin.toast.failedLoadAuditLog"), description: String(err), variant: "destructive" });
      })
      .finally(() => setLoading(false));
  }, [page, action, appliedQuery, from, to, pageSize]);

  useEffect(() => {
    if (!primed) return;
    load();
  }, [load, primed]);

  const resetPage = useCallback(() => setPage(1), []);

  const exportCsv = useCallback(async () => {
    if (exporting) return;
    haptic("light");
    setExporting(true);
    try {
      const filters: { q?: string; from?: number; to?: number } = {};
      if (appliedQuery.trim()) filters.q = appliedQuery.trim();
      if (from) {
        const ms = Date.parse(`${from}T00:00:00`);
        if (Number.isFinite(ms)) filters.from = ms;
      }
      if (to) {
        const ms = Date.parse(`${to}T23:59:59.999`);
        if (Number.isFinite(ms)) filters.to = ms;
      }
      // Walk every page under the current filters (capped) so the CSV
      // matches the filtered table, not just the visible page.
      const rows: AdminAuditEntry[] = [];
      const per = 100;
      let p = 1;
      for (;;) {
        const r = await adminApi.auditLog(p, action === "all" ? undefined : action, per, filters);
        rows.push(...r.items);
        if (rows.length >= r.total || r.items.length === 0 || rows.length >= 2000) break;
        p += 1;
      }
      const esc = (v: unknown) => {
        // Prefix spreadsheet formula starters so a crafted actor name or
        // detail string cannot execute when the CSV is opened in Excel/Sheets.
        const raw = String(v ?? "");
        // Same starter/blank rule as the other CSV writers (\s covers
        // CR/LF, VT, FF, NBSP, BOM — all trimmed by some reader).
        const safe = /^\s*[=+\-@|%]/.test(raw) && !/^-\d+(\.\d+)?$/.test(raw) ? `'${raw}` : raw;
        return `"${safe.replace(/"/g, '""')}"`;
      };
      const lines = ["when,actor,action,target,detail"];
      for (const e of rows) {
        lines.push(
          [
            new Date(e.createdAt).toISOString(),
            e.actorUsername ?? e.actorDisplayName ?? "",
            e.action,
            e.targetId ?? "",
            e.detail ? JSON.stringify(e.detail) : "",
          ].map(esc).join(","),
        );
      }
      const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" });
      downloadBlob(blob, `osler-audit-${new Date().toISOString().slice(0, 10)}.csv`);
      toast({ title: t("admin.audit.exported", { n: String(rows.length) }) });
    } catch (err) {
      toast({ title: t("admin.audit.exportFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setExporting(false);
    }
  }, [exporting, appliedQuery, from, to, action, toast, t]);

  // "No results" is almost always the filters, not an empty log — so the
  // empty state offers the way back instead of stating a falsehood.
  const filtersActive = !!appliedQuery || action !== "all" || !!from || !!to;
  const clearAllFilters = () => {
    haptic("selection");
    setQuery("");
    setAppliedQuery("");
    setAction("all");
    setFrom("");
    setTo("");
    resetPage();
  };

  // Deferred gate — after every hook so hook order never changes between
  // the prompt and the table renders.
  useAutoPrime(() => setPrimed(true));
  if (!primed || failed) {
    return (
      <OptInBlock
        icon={ClipboardList}
        title={t("admin.nav.audit")}
        busy={loading}
        failed={primed}
        onAction={() => (primed ? load() : setPrimed(true))}
      />
    );
  }

  return (
    <div className="space-y-4">
      {/* Filter row. Explicit responsive columns rather than auto-fit tracks:
          the auto-fit version paired `w-56` / `w-auto` controls with a 9rem
          minimum track, so on a wide screen the search box and the two date
          inputs rendered wider than their own column and visually collided
          with the next control. Everything here is `w-full` inside a track
          that is sized to hold it. */}
      {/* The date tracks are explicit widths, never `auto`: an empty native
          date input on iPad Safari reports a near-zero intrinsic width, so
          `auto` tracks collapsed both fields into one blank, overlapping
          strip next to Export. The entry count lives below the row — as a
          sixth grid child it wrapped under the select and looked displaced. */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-[13rem_minmax(0,1fr)_10.5rem_10.5rem] xl:grid-cols-[13rem_minmax(0,1fr)_10.5rem_10.5rem_auto] lg:items-center">
        <Select aria-label={t("admin.audit.filterBy")} value={action} onValueChange={(v) => { setAction(v); resetPage(); }}>
          <SelectTrigger id="audit-filter" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ACTION_FILTERS.map((f) => (
              <SelectItem key={f.value} value={f.value}>
                {t(f.labelKey as any) ?? f.value}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <form
          className="min-w-0"
          onSubmit={(e) => {
            e.preventDefault();
            haptic("selection");
            setAppliedQuery(query);
            resetPage();
          }}
        >
          <div className="relative">
            <Search className="absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground pointer-events-none" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("admin.audit.searchPlaceholder")}
              aria-label={t("admin.audit.searchPlaceholder")}
              maxLength={100}
              className="w-full ps-8 pe-7 h-9"
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  setAppliedQuery("");
                  resetPage();
                }}
                className="absolute end-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                aria-label={t("admin.audit.clearSearch")}
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>
        </form>
        {([
          { value: from, set: setFrom, labelKey: "admin.audit.from", min: undefined, max: to || undefined },
          { value: to, set: setTo, labelKey: "admin.audit.to", min: from || undefined, max: undefined },
        ] as const).map((field) => (
          <div key={field.labelKey} className="relative min-w-0">
            <Input
              type="date"
              value={field.value}
              min={field.min}
              max={field.max}
              onChange={(e) => { field.set(e.target.value); resetPage(); }}
              aria-label={t(field.labelKey)}
              title={t(field.labelKey)}
              className={cn("peer w-full min-w-0 h-9", !field.value && "text-transparent focus:text-foreground")}
            />
            {/* iOS Safari renders an empty date input as a blank box with no
                placeholder, so name the field until a date is picked. The
                input's own mm/dd/yyyy segments are transparent while empty
                (desktop browsers draw them) and both return on focus, so
                keyboard entry stays visible. */}
            {!field.value && (
              <span aria-hidden="true" className="pointer-events-none absolute start-3 end-3 rtl:start-10 top-1/2 -translate-y-1/2 truncate text-sm text-muted-foreground peer-focus:hidden">
                {t(field.labelKey)}
              </span>
            )}
          </div>
        ))}
        <Button
          size="sm"
          variant="outline"
          className="h-9 w-full xl:w-auto"
          disabled={exporting || total === 0}
          onClick={() => void exportCsv()}
        >
          {exporting ? (
            <Loader2 className="me-1.5 size-3.5 animate-spin" />
          ) : (
            <Download className="me-1.5 size-3.5" />
          )}
          {t("admin.audit.export")}
        </Button>
      </div>
      <p className="text-sm text-muted-foreground">
        {t("admin.audit.total", { n: String(total) })}
      </p>

      <AdminTable
        columns={[
          {
            key: "when",
            label: t("admin.audit.col.when"),
            render: (entry) => (
              <span className="text-muted-foreground whitespace-nowrap text-xs">
                <bdi>{new Date(entry.createdAt).toLocaleString(dateLocale(lang))}</bdi>
              </span>
            ),
          },
          {
            key: "actor",
            label: t("admin.audit.col.actor"),
            render: (entry) =>
              entry.actorDisplayName ? (
                <div>
                  <div className="font-medium text-sm">{entry.actorDisplayName}</div>
                  {entry.actorUsername && (
                    <div className="text-xs text-muted-foreground"><bdi>@{entry.actorUsername}</bdi></div>
                  )}
                </div>
              ) : (
                <span className="text-muted-foreground italic text-sm">{t("admin.audit.unknownActor")}</span>
              ),
          },
          {
            key: "action",
            label: t("admin.audit.col.action"),
            render: (entry) => (
              <span className={cn(
                "inline-flex items-center rounded-full border px-2 py-0.5 text-2xs font-medium font-mono",
                ACTION_COLORS[entry.action] ?? "bg-muted text-muted-foreground border-border",
              )}>
                {/* The filter dropdown above already translates these; the
                    table showing raw snake_case next to translated labels
                    read as two different vocabularies for one column. */}
                {actionLabel(t, entry.action)}
              </span>
            ),
          },
          {
            key: "target",
            label: t("admin.audit.col.target"),
            hideOnMobile: true,
            render: (entry) => (
              <span className="text-muted-foreground font-mono text-xs">{entry.targetId ?? "—"}</span>
            ),
          },
          {
            key: "detail",
            label: t("admin.audit.col.detail"),
            hideOnMobile: true,
            render: (entry) =>
              entry.detail && typeof entry.detail === "object" ? (
                <div
                  className="max-w-[14rem] space-y-0.5 text-xs"
                  title={JSON.stringify(entry.detail)}
                >
                  {Object.entries(entry.detail as Record<string, unknown>).slice(0, 3).map(([k, v]) => (
                    <div key={k} className="flex gap-1.5 min-w-0">
                      <span className="text-muted-foreground shrink-0 font-mono">{k}:</span>
                      <span className="truncate font-mono">{String(v ?? "—")}</span>
                    </div>
                  ))}
                </div>
              ) : entry.detail ? (
                <code className="block max-w-[12rem] overflow-x-auto rounded-xs bg-muted/60 px-2 py-1 font-mono text-xs">
                  {JSON.stringify(entry.detail)}
                </code>
              ) : (
                <span className="text-muted-foreground">—</span>
              ),
          },
        ]}
        data={entries}
        total={total}
        page={page}
        pageSize={pageSize}
        loading={loading}
        emptyIcon={ScrollText}
        emptyTitle={filtersActive ? t("admin.audit.emptyFiltered") : undefined}
        emptyActions={
          filtersActive ? (
            <Button variant="outline" size="sm" onClick={clearAllFilters}>
              <X className="size-3.5 me-1.5" />
              {t("admin.audit.clearFilters")}
            </Button>
          ) : undefined
        }
        onPageChange={setPage}
        rowKey={(e) => e.id}
      />
    </div>
  );
}
