"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Keyboard } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { useShortcutBindings } from "@/hooks/use-shortcuts";
import { useImmersiveMode } from "@/components/osler/immersive-mode";
import {
  SHORTCUT_ACTIONS, describeBinding, isTextInput,
  type ShortcutScope,
} from "@/lib/osler/shortcuts";
import type { StringKey } from "@/lib/osler/i18n";

/**
 * ShortcutCheatsheet — app-wide `?` reference.
 *
 * Every surface that advertises keys does it for its own scope (the quiz help
 * panel, the search footer, the admin palette); nothing told a user that `?`
 * exists, and the Settings remapper is buried two levels down. The sheet reads
 * the user's CURRENT bindings rather than the defaults, so a remapped key is
 * never documented wrong.
 */
export function ShortcutCheatsheet() {
  const { t } = useI18n();
  const router = useRouter();
  const bindings = useShortcutBindings();
  const [open, setOpen] = React.useState(false);
  const immersive = useImmersiveMode();

  React.useEffect(() => {
    if (immersive) setOpen(false);
  }, [immersive]);

  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "?" || e.ctrlKey || e.metaKey || e.altKey) return;
      // Never steal the key from a field the user is typing into — `?` is a
      // normal character in search boxes, filters, and the answer notes.
      if (isTextInput(e.target) || immersive || e.defaultPrevented) return;
      e.preventDefault();
      haptic("selection");
      setOpen((o) => !o);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [immersive]);

  // Group by scope, dropping anything the user disabled (empty binding).
  const byScope = React.useMemo(() => {
    const map = new Map<ShortcutScope, Array<{ id: string; label: string; keys: string }>>();
    for (const action of SHORTCUT_ACTIONS) {
      const binding = bindings[action.id] ?? "";
      if (!binding.trim()) continue;
      const rows = map.get(action.scope) ?? [];
      rows.push({ id: action.id, label: t(action.labelKey as StringKey), keys: describeBinding(binding, { then: t("settings.shortcuts.then") }) });
      map.set(action.scope, rows);
    }
    return map;
  }, [bindings, t]);

  const openSettings = () => {
    haptic("selection");
    setOpen(false);
    router.push("/settings?section=shortcuts");
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-xl max-h-[85dvh] overflow-y-auto osler-scroll-y">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Keyboard className="size-4 text-primary" />
            {t("shortcuts.sheet.title")}
          </DialogTitle>
          <DialogDescription>{t("shortcuts.sheet.desc")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          {[...byScope.entries()].map(([scope, rows]) => (
            <section key={scope}>
              <h3 className="osler-section-heading">{t(`settings.shortcuts.scope.${scope}` as StringKey)}</h3>
              <dl className="space-y-1.5">
                {rows.map((row) => (
                  <div key={row.id} className="flex items-center justify-between gap-3 text-sm">
                    <dt className="text-muted-foreground min-w-0 truncate">{row.label}</dt>
                    <dd className="shrink-0">
                      <kbd className="px-2 py-0.5 rounded-xs border border-border bg-muted/50 text-xs font-mono tabular-nums">
                        {row.keys}
                      </kbd>
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
          {byScope.size === 0 && (
            <p className="text-sm text-muted-foreground">{t("shortcuts.sheet.none")}</p>
          )}
        </div>

        <div className="flex justify-end border-t border-border pt-4">
          <Button variant="outline" size="sm" onClick={openSettings}>
            {t("shortcuts.sheet.customize")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
