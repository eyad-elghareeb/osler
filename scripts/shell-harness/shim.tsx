import { translate } from "@/lib/osler/i18n";
export function useI18n() {
  return { t: (key: string, params?: Record<string, string | number>) => translate("en", key as never, params), lang: "en" };
}
