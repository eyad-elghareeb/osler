"use client";

/**
 * Single mount point for the active QBank session. Reads the user's saved
 * interface preference and renders either the standard Osler view or the
 * UrWorld runner, passing the exact same session props to both.
 *
 * NBME is a theme of that runner, not a second runner: `interfaceMode:
 * "nbme"` mounts the same UrWorldQuizView with `theme="nbme"`, so the
 * session state, answer/mark/navigator/timer behaviour, tutor-vs-timed
 * reveal rules and the two-step End Test flow are UrWorld's in both skins.
 * Switching UrWorld <-> NBME only changes a prop on the mounted component,
 * so nothing about the attempt in progress is reset. (The standalone
 * `/nbme` route stays as a capture-comparison preview of the original
 * frame; it is not where a real session runs.)
 */
import * as React from "react";
import { QuizView } from "@/components/osler/qbank/quiz-view";
import { useQuizSettings } from "@/hooks/use-quiz-settings";
import { UrWorldQuizView } from "./urworld-view";
import { usePluginSurfaces } from "@plugins/_host/surfaces";
import type { OklchToken, PluginQuizTheme } from "@plugins/_host/types";
import "@plugins/_host/quiz-theme.css";

type Props = React.ComponentProps<typeof QuizView>;

const oklch = (token: OklchToken) => `oklch(${token.l} ${token.c} ${token.h})`;

/** Host mapping from validated numeric tokens to the semantic colour
 *  variables the runners already consume. No plugin string reaches CSS. */
function themeStyle(theme: PluginQuizTheme): React.CSSProperties {
  const t = theme.tokens;
  const vars: Record<string, string> = {};
  if (t.background) vars["--color-background"] = oklch(t.background);
  if (t.surface) {
    vars["--color-card"] = oklch(t.surface);
    vars["--color-popover"] = oklch(t.surface);
    vars["--color-muted"] = oklch(t.surface);
  }
  if (t.text) {
    vars["--color-foreground"] = oklch(t.text);
    vars["--color-card-foreground"] = oklch(t.text);
    vars["--color-popover-foreground"] = oklch(t.text);
  }
  if (t.mutedText) vars["--color-muted-foreground"] = oklch(t.mutedText);
  if (t.accent) {
    vars["--color-primary"] = oklch(t.accent);
    vars["--primary"] = oklch(t.accent);
    vars["--color-primary-bright"] = oklch(t.accent);
    vars["--color-ring"] = oklch(t.accent);
    // The validator judged the accent against this exact
    // primary-foreground (AA); pin the pair so a palette whose
    // foreground is dark cannot strand labels on the accent fill.
    vars["--color-primary-foreground"] = "oklch(0.99 0 0)";
    vars["--primary-foreground"] = "oklch(0.99 0 0)";
  }
  if (t.border) vars["--color-border"] = oklch(t.border);
  if (t.correct) vars["--color-success"] = oklch(t.correct);
  if (t.incorrect) vars["--color-destructive"] = oklch(t.incorrect);
  return vars as React.CSSProperties;
}

export function UrWorldQuizRouter(props: Props) {
  const { settings } = useQuizSettings();
  const pluginSurfaces = usePluginSurfaces();
  // Snapshot pinned at session start: installing, updating or selecting a
  // theme mid-session never restyles the attempt in progress. The pinned
  // key is captured on mount; the theme object freezes once resolved.
  const [pinnedKey] = React.useState(() => settings.pluginQuizTheme);
  const pinnedThemeRef = React.useRef<PluginQuizTheme | null>(null);
  if (!pinnedThemeRef.current && pinnedKey) {
    pinnedThemeRef.current = pluginSurfaces.quizThemes.find(
      (theme) => `${theme.pluginId}:${theme.id}` === pinnedKey,
    ) ?? null;
  }
  const pluginTheme = pinnedThemeRef.current;
  const known = pluginSurfaces.enabledPluginIds;
  const pluginOn = (id: string) => known === null || known.includes(id);
  const isExamAttempt = !!(props as { session?: { examAttempt?: unknown } }).session?.examAttempt;
  let base = pluginTheme?.base
    ?? (settings.interfaceMode === "nbme" ? "nbme" : settings.interfaceMode);
  // Official exams always run the official (core) player.
  if (isExamAttempt) base = "osler";
  // UrWorld and its NBME theme are ONE plugin (osler.urworld): disabling
  // it falls back to the Osler player for both skins.
  else if ((base === "urworld" || base === "nbme") && !pluginOn("osler.urworld")) base = "osler";
  const runner = base === "urworld" || base === "nbme"
    ? <UrWorldQuizView {...props} theme={base} />
    : <QuizView {...props} />;
  if (!pluginTheme || isExamAttempt) return runner;
  return (
    <div
      data-plugin-quiz-theme={`${pluginTheme.pluginId}:${pluginTheme.id}`}
      data-density={pluginTheme.layout.density}
      data-choices={pluginTheme.layout.choices}
      data-width={pluginTheme.layout.width}
      data-header={pluginTheme.layout.header}
      data-font={pluginTheme.layout.font}
      data-radius={pluginTheme.layout.radius}
      style={themeStyle(pluginTheme)}
      className="flex min-h-0 flex-1 flex-col"
    >
      {runner}
    </div>
  );
}
