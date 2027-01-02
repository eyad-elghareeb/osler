"use client";

import * as React from "react";
import { Search, ChevronLeft, ChevronRight, X, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { useI18n } from "@/components/osler/i18n-provider";
import { EmptyState } from "@/components/osler/ui-primitives";
import { haptic } from "@/lib/osler/native";

interface Column<T> {
  key: string;
  label: string;
  render: (item: T, index: number) => React.ReactNode;
  className?: string;
  hideOnMobile?: boolean;
}

interface AdminTableProps<T> {
  columns: Column<T>[];
  data: T[];
  total: number;
  page: number;
  pageSize: number;
  loading?: boolean;
  search?: string;
  searchable?: boolean;
  placeholder?: string;
  emptyIcon?: LucideIcon;
  emptyTitle?: string;
  emptyDesc?: string;
  /** Recovery affordance for the empty state — e.g. "Clear filters" on a
   *  filtered table, which otherwise reads as "there is no data at all". */
  emptyActions?: React.ReactNode;
  onSearch?: (q: string) => void;
  onPageChange?: (page: number) => void;
  rowKey: (item: T) => string;
  className?: string;
}

export function AdminTable<T>({
  columns,
  data,
  total,
  page,
  pageSize,
  loading,
  search,
  searchable = false,
  placeholder,
  emptyIcon,
  emptyTitle,
  emptyDesc,
  emptyActions,
  onSearch,
  onPageChange,
  rowKey,
  className,
}: AdminTableProps<T>) {
  const { t, rtl } = useI18n();
  const totalPages = Math.ceil(total / pageSize);

  return (
    <div className={className}>
      {searchable && (
        <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2">
          <div className="relative min-w-[12rem] flex-1 sm:max-w-xs">
            <Search className="absolute start-3 top-1/2 -translate-y-1/2 size-4 text-muted-foreground" />
            <Input
              placeholder={placeholder ?? t("admin.table.search")}
              aria-label={placeholder ?? t("admin.table.search")}
              value={search ?? ""}
              onChange={(e) => onSearch?.(e.target.value)}
              className={cn("ps-9", search && "pe-11 sm:pe-9")}
            />
            {search && (
              <button
                type="button"
                aria-label={t("admin.table.clearSearch")}
                onClick={() => { haptic("selection"); onSearch?.(""); }}
                className="absolute end-0 top-1/2 flex size-11 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:size-9"
              >
                <X className="size-4" aria-hidden />
              </button>
            )}
          </div>
          <span className="ms-auto text-sm text-muted-foreground whitespace-nowrap tabular-nums">
            {t("admin.table.total", { n: String(total) })}
          </span>
        </div>
      )}

      {loading ? (
        /* Shimmer row loading — mirrors the real table layout (header +
         * N rows × columns) so the transition to populated content is
         * seamless. 21st.dev-inspired skeleton pattern. */
        <div className="osler-card overflow-hidden" aria-busy="true">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border bg-muted/40">
                {columns.map((col) => (
                  <th
                    scope="col"
                    key={col.key}
                    className={cn(
                      "px-3 py-2.5 text-start sm:px-4 text-xs font-semibold uppercase tracking-wider text-muted-foreground whitespace-nowrap",
                      col.hideOnMobile && "hidden sm:table-cell",
                      col.className,
                    )}
                  >
                    {col.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Array.from({ length: 6 }).map((_, i) => (
                <tr key={i} className="border-b border-border last:border-0">
                  {columns.map((col, ci) => (
                    <td
                      key={ci}
                      className={cn(
                        "px-3 py-3 sm:px-4",
                        col.hideOnMobile && "hidden sm:table-cell",
                      )}
                    >
                      <Skeleton className={cn("h-4", ci === 0 ? "w-32" : "w-20")} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : data.length === 0 ? (
        <EmptyState
          icon={emptyIcon ?? Search}
          title={emptyTitle ?? t("admin.table.empty")}
          description={emptyDesc}
          actions={emptyActions}
        />
      ) : (
        <div className="osler-card overflow-hidden overflow-x-auto osler-scroll-x">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border bg-muted/40">
                {columns.map((col) => (
                  <th
                    scope="col"
                    key={col.key}
                    className={cn(
                      "px-3 py-2.5 text-start sm:px-4 text-xs font-semibold uppercase tracking-wider text-muted-foreground whitespace-nowrap",
                      col.hideOnMobile && "hidden sm:table-cell",
                      col.className,
                    )}
                  >
                    {col.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.map((item, i) => (
                <tr
                  key={rowKey(item)}
                  className="border-b border-border last:border-0 hover:bg-muted/30 transition-colors"
                >
                  {columns.map((col) => (
                    <td
                      key={`${rowKey(item)}-${col.key}`}
                      className={cn(
                        "px-3 py-3 sm:px-4",
                        col.hideOnMobile && "hidden sm:table-cell",
                        col.className,
                      )}
                    >
                      {col.render(item, i)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {totalPages > 1 && (
        <div className="mt-4 flex items-center justify-center gap-2">
          <Button
            variant="outline"
            size="iconSm"
            className="size-11 sm:size-9"
            onClick={() => { haptic("selection"); onPageChange?.(Math.max(1, page - 1)); }}
            disabled={page === 1}
            aria-label={t("common.previous")}
          >
            <ChevronLeft className={cn("size-4", rtl && "rtl-flip-x")} />
          </Button>
          <span className="text-sm text-muted-foreground tabular-nums">
            {t("admin.table.showing", {
              from: String(total === 0 ? 0 : (page - 1) * pageSize + 1),
              to: String(Math.min(page * pageSize, total)),
              n: String(total),
            })}
            {" · "}
            {t("admin.table.page", { page: String(page), total: String(totalPages) })}
          </span>
          <Button
            variant="outline"
            size="iconSm"
            className="size-11 sm:size-9"
            onClick={() => { haptic("selection"); onPageChange?.(Math.min(totalPages, page + 1)); }}
            disabled={page === totalPages}
            aria-label={t("common.next")}
          >
            <ChevronRight className={cn("size-4", rtl && "rtl-flip-x")} />
          </Button>
        </div>
      )}
    </div>
  );
}
