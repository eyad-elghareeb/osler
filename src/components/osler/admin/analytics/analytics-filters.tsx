"use client";

import { RefreshCw } from "lucide-react";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import type { AnalyticsRange } from "@/components/osler/admin/admin-api";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";

interface AnalyticsFiltersProps {
  range: AnalyticsRange;
  onRangeChange: (r: AnalyticsRange) => void;
  onRefresh: () => void;
  refreshing: boolean;
  /** All-time themes (student progress) have no time range to pick. */
  showRange?: boolean;
}

export function AnalyticsFilters({
  range,
  onRangeChange,
  onRefresh,
  refreshing,
  showRange = true,
}: AnalyticsFiltersProps) {
  const { t } = useI18n();
  return (
    <div className="flex w-full items-center gap-2 sm:w-auto">
      {showRange && (
        <Select aria-label={t("admin.analytics.rangeLabel")} value={range} onValueChange={(v) => onRangeChange(v as AnalyticsRange)}>
          <SelectTrigger id="analytics-range" className="h-11 min-w-0 flex-1 sm:h-9 sm:w-40 sm:flex-none">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="24h">{t("admin.analytics.range.24h")}</SelectItem>
            <SelectItem value="7d">{t("admin.analytics.range.7d")}</SelectItem>
            <SelectItem value="30d">{t("admin.analytics.range.30d")}</SelectItem>
          </SelectContent>
        </Select>
      )}
      <Button
        variant="outline"
        size="sm"
        onClick={() => { haptic("light"); onRefresh(); }}
        disabled={refreshing}
        className="h-11 shrink-0 gap-2 sm:h-8"
      >
        <RefreshCw className={cn("size-4", refreshing && "animate-spin")} />
        {t("admin.analytics.refresh")}
      </Button>
    </div>
  );
}
