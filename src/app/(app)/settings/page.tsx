"use client";

import * as React from "react";
import { Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Settings, resolveSettingsSection } from "@/components/osler/settings";
import { LoadingState } from "@/components/osler/ui-primitives";
import { useI18n } from "@/components/osler/i18n-provider";
import { RouteReady } from "@/components/osler/route-ready";

/**
 * Settings hub + sections, driven by `?section=<section>`.
 * Every section is statically generated, so no dynamic route / `_redirects`
 * fallback is needed. `useSearchParams` is wrapped in `<Suspense>` so the
 * page prerenders cleanly.
 */

export default function SettingsPage() {
  return (
    <Suspense fallback={null}>
      <RouteReady />
      <SettingsView />
    </Suspense>
  );
}

function SettingsView() {
  const params = useSearchParams();
  const section = params.get("section");
  return <SettingsSectionView section={section} />;
}

function SettingsSectionView({ section }: { section: string | null }) {
  const router = useRouter();
  const { t } = useI18n();
  const resolved = section ? resolveSettingsSection(section) : { section: "account" as const, aiTab: undefined };
  const [isValid, setIsValid] = React.useState<boolean>(() => resolved !== null);

  // Redirect invalid sections to /settings. Done in an effect (not during
  // render) to avoid the React warning "Cannot update a component while
  // rendering a different component" and to ensure the redirect actually
  // fires after the page has mounted.
  React.useEffect(() => {
    if (section && !resolveSettingsSection(section)) {
      setIsValid(false);
      router.replace("/settings");
    } else {
      setIsValid(true);
    }
  }, [section, router]);

  if (!isValid || !resolved) {
    return <LoadingState label={t("loading.redirecting")} />;
  }

  return <Settings initialSection={resolved.section} initialAiTab={resolved.aiTab} />;
}
