"use client";

import { settingLockedDuringExam } from "@/lib/osler/exam-settings";
import * as React from "react";
import { m as Motion, AnimatePresence } from "framer-motion";
import { springSoft } from "@/lib/osler/motion";
import {
  X,
  AlignLeft,
  AlignCenter,
  AlignRight,
  RotateCcw,
  Sliders,
  BookOpenText,
  ScrollText,
  MousePointer2,
  Zap,
  History,
  Sun,
  Moon,
  GraduationCap,
  LayoutTemplate,
  Sparkles,
  Scale,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/osler/native";
import { usePlatform } from "@/hooks/use-platform";
import { useEscapeLayer } from "@/lib/osler/escape-stack";
import { useModalFocus } from "@/lib/osler/use-modal-focus";
import { useQuizSettings } from "@/hooks/use-quiz-settings";
import { useOslerTheme } from "./theme-provider";
import { useI18n } from "./i18n-provider";
import type { StringKey } from "@/lib/osler/i18n";
import {
  useResizableSidebar,
  SidebarResizeHandle,
} from "@/hooks/use-resizable-sidebar";
import {
  SettingsSection as Section,
  SettingsField as Field,
  SettingsSwitch,
  TypographyControls,
  TypographyIcon as TypeIcon,
} from "./settings-controls";
import { useSwipeBackDismiss } from "@/hooks/use-swipe-back-dismiss";
import type {
  QuestionAlign,
} from "@/lib/osler/storage";
import { localizedText, usePluginSurfaces } from "@plugins/_host/surfaces";
import { Blocks } from "lucide-react";

const FONT_SIZE_MIN = 12;
const FONT_SIZE_MAX = 24;
const FONT_SIZE_STEP = 1;

const LINE_HEIGHT_MIN = 1.2;
const LINE_HEIGHT_MAX = 2.5;
const LINE_HEIGHT_STEP = 0.1;

const ALIGN_OPTIONS: Array<{
  id: QuestionAlign;
  key: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: "left", key: "qbank.settings.align.left", icon: AlignLeft },
  { id: "center", key: "qbank.settings.align.center", icon: AlignCenter },
  { id: "right", key: "qbank.settings.align.right", icon: AlignRight },
];

interface QuizSettingsPanelProps {
  open: boolean;
  onClose: () => void;
  /** A timed attempt is running: lock the settings that would change it
   *  mid-flight (see src/lib/osler/exam-settings.ts). */
  examMode?: boolean;
  /** Tone: "header" when invoked from the navy QBank header bar, "surface" otherwise */
  tone?: "header" | "surface";
}

export function QuizSettingsPanel({
  open,
  onClose,
  tone = "header",
  examMode = false,
}: QuizSettingsPanelProps) {
  const platform = usePlatform();
  const { t, rtl, lang } = useI18n();
  const pluginSurfaces = usePluginSurfaces();
  const { isDark, setVariant } = useOslerTheme();
  const { settings, update, reset } = useQuizSettings();
  const isPhone = platform.isPhone;
  // One list decides what an exam attempt locks (src/lib/osler/exam-settings.ts).
  const locked = (key: string) => examMode && settingLockedDuringExam(key);

  const resizable = useResizableSidebar({
    storageKey: "osler-quiz-settings-width",
    defaultWidth: 384,
    minWidth: 320,
    maxWidth: 560,
    disabled: isPhone,
  });
  // ── Swipe-to-dismiss (mirrors Settings NavigationStack pattern) ──────
  // Phones slide up from the bottom → vertical drag-down to dismiss.
  // Desktop sidebar slides in from the inline-end side → horizontal drag
  // toward that edge to dismiss. RTL flips the horizontal direction.
  const dismissProps = useSwipeBackDismiss({
    onDismiss: () => onClose(),
    direction: isPhone ? "vertical" : "horizontal",
    rtl,
  });

  // Phone fullscreen is a real modal (trap + aria-modal); desktop dock
  // shares the screen (aria-modal=false, no trap). Escape goes through
  // the shared stack either way, peeling one surface at a time.
  const modalRef = useModalFocus<HTMLDivElement>(open && isPhone, {
    initialFocus: "container",
    restoreFocus: !open,
  });
  useEscapeLayer(open, () => { onClose(); return true; }, modalRef);

  const headerTone =
    tone === "header"
      ? "bg-primary text-primary-foreground border-primary-foreground/10"
      : "bg-card text-foreground border-border";

  const isSplitMode = settings.explanationMode === "split";
  // With no other player enabled (UrWorld off and no plugin quiz theme),
  // the Test interface section would offer only Osler — the player the
  // student is already in — so it disappears entirely. `null` means the
  // plugin state has not loaded yet; keep the section then, matching the
  // entries below, rather than flashing it in once the state lands.
  const hasAlternativeInterface =
    pluginSurfaces.enabledPluginIds === null ||
    pluginSurfaces.enabledPluginIds.includes("osler.urworld") ||
    pluginSurfaces.quizThemes.length > 0;

  const content = (
    <div className="flex flex-col h-full bg-card text-foreground">
      {/* Header */}
      <div
        className={cn(
          "flex items-center gap-3 px-4 md:px-6 py-3 border-b shrink-0",
          headerTone
        )}
      >
        <div
          className={cn(
            "size-9 rounded-full flex items-center justify-center",
            tone === "header"
              ? "bg-primary-foreground/15"
              : "bg-primary/15 text-primary-bright"
          )}
        >
          <Sliders className="size-4" />
        </div>
        <div className="flex-1 min-w-0">
          <h3 className="text-sm font-semibold">{t("qbank.settings.title")}</h3>
          <p
            className={cn(
              "text-2xs",
              tone === "header" ? "text-primary-foreground/70" : "text-muted-foreground"
            )}
          >
            {t("qbank.settings.subtitle")}
          </p>
        </div>
        <button
          onClick={onClose}
          className={cn(
            "size-7 rounded-lg flex items-center justify-center transition-colors",
            tone === "header"
              ? "hover:bg-primary-foreground/15"
              : "hover:bg-muted text-muted-foreground"
          )}
          aria-label={t("qbank.settings.close")}
        >
          <X className="size-4" />
        </button>
      </div>

      {/* Scrollable settings body — the data-walkthrough anchors let the
          session tour spotlight each section (auto-opening this panel via
          the consumer's onEnterAction). */}
      <div className="flex-1 overflow-y-auto osler-scroll px-4 md:px-6 py-5 space-y-7">
        {/* Theme switcher — dark/light variant of the current theme family */}
        <div data-walkthrough="quiz-settings-theme">
          <Section
            icon={isDark ? Moon : Sun}
            title={t("settings.theme.title")}
          >
            <div className="grid grid-cols-2 gap-2">
              <button
                onClick={() => { haptic("selection"); setVariant("light"); }}
                className={cn(
                  "flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg border transition-colors",
                  !isDark
                    ? "border-primary bg-primary/5 text-primary"
                    : "border-border hover:border-primary/40 text-muted-foreground"
                )}
              >
                <Sun className="size-4" />
                <span className="text-xs font-medium">{t("settings.theme.light")}</span>
              </button>
              <button
                onClick={() => { haptic("selection"); setVariant("dark"); }}
                className={cn(
                  "flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg border transition-colors",
                  isDark
                    ? "border-primary bg-primary/5 text-primary"
                    : "border-border hover:border-primary/40 text-muted-foreground"
                )}
              >
                <Moon className="size-4" />
                <span className="text-xs font-medium">{t("settings.theme.dark")}</span>
              </button>
            </div>
          </Section>
        </div>

        {/* Test interface: standard Osler view, the UrWorld runner, or the
            NBME theme inside that runner. Locked during a timed attempt:
            it swaps the mounted runner. */}
        {!locked("interfaceMode") && hasAlternativeInterface && (
        <div data-walkthrough="quiz-settings-interface">
          <Section
            icon={LayoutTemplate}
            title={t("qbank.settings.interfaceMode")}
            description={t("qbank.settings.interfaceMode.desc")}
          >
            <div className="grid grid-cols-3 gap-2">
              <LayoutOption
                active={settings.interfaceMode === "osler" && !settings.pluginQuizTheme}
                onClick={() => { haptic("selection"); update({ interfaceMode: "osler", pluginQuizTheme: null }); }}
                icon={BookOpenText}
                label={t("qbank.settings.interfaceMode.osler")}
                description={t("qbank.settings.interfaceMode.osler.desc")}
              />
              {(pluginSurfaces.enabledPluginIds === null || pluginSurfaces.enabledPluginIds.includes("osler.urworld")) && (
              <LayoutOption
                active={settings.interfaceMode === "urworld" && !settings.pluginQuizTheme}
                onClick={() => { haptic("selection"); update({ interfaceMode: "urworld", pluginQuizTheme: null }); }}
                icon={GraduationCap}
                label={t("qbank.settings.interfaceMode.urworld")}
                description={t("qbank.settings.interfaceMode.urworld.desc")}
              />)}
              {(pluginSurfaces.enabledPluginIds === null || (pluginSurfaces.enabledPluginIds.includes("osler.urworld") && pluginSurfaces.enabledPluginIds.includes("osler.nbme"))) && (
              <LayoutOption
                active={settings.interfaceMode === "nbme" && !settings.pluginQuizTheme}
                onClick={() => { haptic("selection"); update({ interfaceMode: "nbme", pluginQuizTheme: null }); }}
                icon={LayoutTemplate}
                label={t("qbank.settings.interfaceMode.nbme")}
                description={t("qbank.settings.interfaceMode.nbme.desc")}
              />)}
            </div>
            {pluginSurfaces.quizThemes.length ? (
              <div className="mt-3 space-y-2">
                <div className="text-xs font-medium">{t("qbank.settings.pluginThemes")}</div>
                <p className="text-xs text-muted-foreground">{t("qbank.settings.pluginThemes.desc")}</p>
                <div className="grid grid-cols-1 gap-2.5">
                  {pluginSurfaces.quizThemes.map((theme) => {
                    const key = `${theme.pluginId}:${theme.id}`;
                    return (
                      <LayoutOption
                        key={key}
                        active={settings.pluginQuizTheme === key}
                        onClick={() => {
                          haptic("selection");
                          update({ interfaceMode: theme.base, pluginQuizTheme: key });
                        }}
                        icon={Blocks}
                        label={localizedText(theme.label, lang)}
                        description={localizedText(theme.description, lang)
                          || t("plugins.themeBy", { name: localizedText(theme.pluginName, lang) })}
                      />
                    );
                  })}
                </div>
              </div>
            ) : null}
          </Section>
        </div>
        )}

        {/* Written grading: decisions is the default for essay answers
            (owner decision, 2026-12-23); fast and full stay available. */}
        <div data-walkthrough="quiz-settings-written-grade">
          <Section
            icon={Zap}
            title={t("qbank.settings.writtenGradeMode")}
            description={t("qbank.settings.writtenGradeMode.desc")}
          >
            {/* Stacked full-width rows: three side-by-side cards read
                crammed, especially with the longer fast (manual) label. */}
            <div className="grid grid-cols-1 gap-2.5">
              <LayoutOption
                active={settings.writtenGradeMode === "decisions"}
                onClick={() => { haptic("selection"); update({ writtenGradeMode: "decisions" }); }}
                icon={Scale}
                label={t("qbank.settings.writtenGradeMode.decisions")}
                description={t("qbank.settings.writtenGradeMode.decisions.desc")}
              />
              <LayoutOption
                active={settings.writtenGradeMode === "fast"}
                onClick={() => { haptic("selection"); update({ writtenGradeMode: "fast" }); }}
                icon={Zap}
                label={t("qbank.settings.writtenGradeMode.fast")}
                description={t("qbank.settings.writtenGradeMode.fast.desc")}
              />
              <LayoutOption
                active={settings.writtenGradeMode === "full"}
                onClick={() => { haptic("selection"); update({ writtenGradeMode: "full" }); }}
                icon={Sparkles}
                label={t("qbank.settings.writtenGradeMode.full")}
                description={t("qbank.settings.writtenGradeMode.full.desc")}
              />
            </div>
          </Section>
        </div>

        {/* Typography */}
        <div data-walkthrough="quiz-settings-typography">
          <Section
            icon={TypeIcon}
            title={t("qbank.settings.section.typography")}
            description={t("qbank.settings.section.typography.desc")}
          >
            <TypographyControls
              fontFamily={settings.fontFamily}
              fontSize={settings.fontSize}
              fontWeight={settings.fontWeight}
              lineHeight={settings.lineHeight}
              fontSizeMin={FONT_SIZE_MIN}
              fontSizeMax={FONT_SIZE_MAX}
              fontSizeStep={FONT_SIZE_STEP}
              lineHeightMin={LINE_HEIGHT_MIN}
              lineHeightMax={LINE_HEIGHT_MAX}
              lineHeightStep={LINE_HEIGHT_STEP}
              labels={{
                fontFamily: t("qbank.settings.fontFamily"),
                family: {
                  system: t("qbank.settings.fontFamily.system"),
                  serif: t("qbank.settings.fontFamily.serif"),
                  sans: t("qbank.settings.fontFamily.sans"),
                  mono: t("qbank.settings.fontFamily.mono"),
                },
                fontSize: t("qbank.settings.fontSize"),
                fontWeight: t("qbank.settings.fontWeight"),
                weight: {
                  400: t("qbank.settings.weight.400"),
                  500: t("qbank.settings.weight.500"),
                  600: t("qbank.settings.weight.600"),
                  700: t("qbank.settings.weight.700"),
                },
                lineHeight: t("qbank.settings.lineHeight"),
              }}
              onFontFamily={(v) => update({ fontFamily: v })}
              onFontSize={(v) => update({ fontSize: v })}
              onFontWeight={(v) => update({ fontWeight: v })}
              onLineHeight={(v) => update({ lineHeight: v })}
            />

            {/* Apply to choices */}
            <Field
              label={t("qbank.settings.applyToChoices")}
              description={t("qbank.settings.applyToChoices.desc")}
              row
            >
              <SettingsSwitch
                checked={settings.textAffectsChoices}
                onCheckedChange={(v) => update({ textAffectsChoices: v })}
              />
            </Field>
          </Section>
        </div>

        {/* Behavior */}
        <div data-walkthrough="quiz-settings-behavior">
          <Section
            icon={Zap}
            title={t("qbank.settings.section.behavior")}
            description={t("qbank.settings.section.behavior.desc")}
          >
            {!locked("autoSubmit") && (
            <Field
              label={t("qbank.settings.autoSubmit")}
              description={t("qbank.settings.autoSubmit.desc")}
              row
            >
              <SettingsSwitch
                checked={settings.autoSubmit}
                onCheckedChange={(v) => update({ autoSubmit: v })}
              />
            </Field>
            )}

            {!locked("autoAdvance") && (
            <Field
              label={t("qbank.settings.autoAdvance")}
              description={t("qbank.settings.autoAdvance.desc")}
              row
            >
              <SettingsSwitch
                checked={settings.autoAdvance ?? false}
                onCheckedChange={(v) => update({ autoAdvance: v })}
              />
            </Field>
            )}

            {!locked("allowRetry") && (
            <Field
              label={t("qbank.settings.allowRetry")}
              description={t("qbank.settings.allowRetry.desc")}
              row
            >
              <SettingsSwitch
                checked={settings.allowRetry ?? false}
                onCheckedChange={(v) => update({ allowRetry: v })}
              />
            </Field>
            )}

            {!locked("confirmFinish") && (
            <Field
              label={t("qbank.settings.confirmFinish")}
              description={t("qbank.settings.confirmFinish.desc")}
              row
            >
              <SettingsSwitch
                checked={settings.confirmFinish ?? true}
                onCheckedChange={(v) => update({ confirmFinish: v })}
              />
            </Field>
            )}

            <Field
              label={t("qbank.settings.scrolling")}
              description={t("qbank.settings.scrolling.desc")}
              row
            >
              <SettingsSwitch
                checked={settings.scrolling ?? false}
                onCheckedChange={(v) => update({ scrolling: v })}
              />
            </Field>

            {!locked("timerWarnSec") && (
            <Field
              label={t("qbank.settings.timerWarn")}
              description={t("qbank.settings.timerWarn.desc")}
              hint={t("qbank.settings.timerWarn.minutes", { n: Math.round((settings.timerWarnSec ?? 300) / 60) })}
            >
              <div className="grid grid-cols-4 gap-2">
                {[60, 120, 300, 600].map((sec) => (
                  <button
                    key={sec}
                    onClick={() => update({ timerWarnSec: sec })}
                    className={cn(
                      "px-2 py-2 rounded-lg border text-xs transition-colors tabular-nums",
                      (settings.timerWarnSec ?? 300) === sec
                        ? "border-primary bg-primary/5 text-primary"
                        : "border-border hover:border-primary/40 text-muted-foreground"
                    )}
                  >
                    {t("qbank.settings.timerWarn.minutes", { n: Math.round(sec / 60) })}
                  </button>
                ))}
              </div>
            </Field>
            )}

            <Field
              label={t("qbank.settings.explanationLayout")}
              description={t("qbank.settings.explanationLayout.desc")}
            >
              <div className="grid grid-cols-2 gap-2">
                <LayoutOption
                  active={settings.explanationMode === "split"}
                  onClick={() => update({ explanationMode: "split" })}
                  icon={BookOpenText}
                  label={t("qbank.settings.explanation.split")}
                  description={t("qbank.settings.explanation.split.desc")}
                />
                <LayoutOption
                  active={settings.explanationMode === "continuous"}
                  onClick={() => update({ explanationMode: "continuous" })}
                  icon={ScrollText}
                  label={t("qbank.settings.explanation.continuous")}
                  description={t("qbank.settings.explanation.continuous.desc")}
                />
              </div>
              {settings.explanationMode === "split" && (
                <button
                  onClick={() => { haptic("selection"); update({ proximitySidebar: !settings.proximitySidebar }); }}
                  className={cn(
                    "mt-2 flex w-full items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-start transition-colors",
                    settings.proximitySidebar
                      ? "border-primary bg-primary/5"
                      : "border-border hover:border-primary/40"
                  )}
                  aria-pressed={settings.proximitySidebar}
                >
                  <span className="flex items-start gap-2.5">
                    <MousePointer2 className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    <span>
                      <span className={cn("block text-xs font-medium", settings.proximitySidebar && "text-primary")}>
                        {t("qbank.settings.proximitySidebar")}
                      </span>
                      <span className="block text-2xs text-muted-foreground">
                        {t("qbank.settings.proximitySidebar.desc")}
                      </span>
                    </span>
                  </span>
                  <span
                    className={cn(
                      "mt-0.5 flex h-5 w-9 shrink-0 items-center rounded-full border px-0.5 transition-colors",
                      settings.proximitySidebar ? "border-primary/40 bg-primary" : "border-border bg-muted"
                    )}
                  >
                    <span className={cn("size-4 rounded-full bg-background shadow-e1 transition-transform", settings.proximitySidebar && "translate-x-4")} />
                  </span>
                </button>
              )}
            </Field>

            <Field
              label={t("qbank.progressResolution")}
              description={t("qbank.progressResolutionHint")}
            >
              <div className="grid grid-cols-2 gap-2">
                <button
                  onClick={() => update({ progressResolution: "override" })}
                  className={cn(
                    "px-2 py-2.5 rounded-lg border transition-colors text-start",
                    (settings.progressResolution ?? "override") === "override"
                      ? "border-primary bg-primary/5 text-primary"
                      : "border-border hover:border-primary/40 text-muted-foreground"
                  )}
                >
                  <Zap className="size-4 mb-1" />
                  <span className="block text-xs font-medium">{t("qbank.progressResolutionOverride")}</span>
                </button>
                <button
                  onClick={() => update({ progressResolution: "accumulate" })}
                  className={cn(
                    "px-2 py-2.5 rounded-lg border transition-colors text-start",
                    settings.progressResolution === "accumulate"
                      ? "border-primary bg-primary/5 text-primary"
                      : "border-border hover:border-primary/40 text-muted-foreground"
                  )}
                >
                  <History className="size-4 mb-1" />
                  <span className="block text-xs font-medium">{t("qbank.progressResolutionAccumulate")}</span>
                </button>
              </div>
            </Field>
          </Section>
        </div>

        {/* Alignment — hidden in 2-page (split) mode since alignment is forced to left there.
            Only shown in continuous mode where the alignment choice actually takes effect. */}
        {!isSplitMode && (
          <div data-walkthrough="quiz-settings-alignment">
          <Section
            icon={AlignLeft}
            title={t("qbank.settings.section.alignment")}
            description={t("qbank.settings.section.alignment.desc")}
          >
            <div className="grid grid-cols-3 gap-2">
              {ALIGN_OPTIONS.map((opt) => {
                const Icon = opt.icon;
                const active = settings.questionAlign === opt.id;
                return (
                  <button
                    key={opt.id}
                    onClick={() => update({ questionAlign: opt.id })}
                    className={cn(
                      "flex flex-col items-center gap-1.5 px-2 py-3 rounded-lg border transition-colors",
                      active
                        ? "border-primary bg-primary/5 text-primary"
                        : "border-border hover:border-primary/40 text-muted-foreground"
                    )}
                  >
                    <Icon className="size-4" />
                    <span className="text-2xs font-medium">{t(opt.key as StringKey)}</span>
                  </button>
                );
              })}
            </div>
          </Section>
          </div>
        )}

        {/* Reset */}
        <div className="pt-2 border-t border-border">
          <Button
            variant="outline"
            size="sm"
            onClick={() => reset(examMode)}
            className="w-full h-9 rounded-lg"
          >
            <RotateCcw className="size-3.5 me-1.5" />
            {t("qbank.settings.reset")}
          </Button>
        </div>
      </div>
    </div>
  );

  return (
    <AnimatePresence>
      {open && (
        <Motion.div
          ref={modalRef}
          initial={isPhone ? { y: "100%", opacity: 0 } : { x: rtl ? -360 : 360, opacity: 0 }}
          animate={isPhone ? { y: 0, opacity: 1 } : { x: 0, opacity: 1 }}
          exit={isPhone ? { y: "100%", opacity: 0 } : { x: rtl ? -360 : 360, opacity: 0 }}
          transition={springSoft}
          {...dismissProps}
          className={
            isPhone
              ? "fixed inset-0 z-50 bg-card flex flex-col safe-screen"
              : cn(
                  // Docked root starts below the grown session header (3rem +
                  // top inset) so the two never overlap on inset devices.
                  "fixed top-[calc(3rem+var(--osler-top-inset,0px))] bottom-0 z-50 border-s border-border bg-card shadow-e4 flex flex-col safe-pb",
                  "end-0",
                )
          }
          style={
            isPhone
              ? undefined
              : {
                  width: resizable.width ? `${resizable.width}px` : "24rem",
                }
          }
          role="dialog"
          aria-modal={isPhone ? true : false}
          tabIndex={-1}
          aria-label={t("qbank.settings.title")}
        >
          {/* Resize handle (desktop only — sits on the inner edge) */}
          {!isPhone && (
            <SidebarResizeHandle
              onPointerDown={resizable.onHandlePointerDown}
              active={resizable.isResizing}
              ariaLabel={t("sidebar.resize")}
            />
          )}
          {content}
        </Motion.div>
      )}
    </AnimatePresence>
  );
}


function LayoutOption({
  active,
  onClick,
  icon: Icon,
  label,
  description,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  description: string;
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        "flex flex-col items-start gap-1 px-3 py-2.5 rounded-lg border text-start transition-colors",
        active
          ? "border-primary bg-primary/5 text-primary"
          : "border-border hover:border-primary/40 text-muted-foreground"
      )}
    >
      <Icon className="size-4" />
      <div>
        <div className="text-xs font-semibold text-foreground">{label}</div>
        <div className="text-2xs text-muted-foreground">{description}</div>
      </div>
    </button>
  );
}
