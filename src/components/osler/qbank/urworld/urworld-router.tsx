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

type Props = React.ComponentProps<typeof QuizView>;

export function UrWorldQuizRouter(props: Props) {
  const { settings } = useQuizSettings();
  if (settings.interfaceMode === "urworld" || settings.interfaceMode === "nbme") {
    return <UrWorldQuizView {...props} theme={settings.interfaceMode} />;
  }
  return <QuizView {...props} />;
}
