"use client";

/**
 * Single mount point for the active QBank session. Reads the user's saved
 * interface preference and renders either the standard Osler view or the
 * UrWorld runner, passing the exact same session props to both.
 */
import * as React from "react";
import { QuizView } from "../quiz-view";
import { useQuizSettings } from "@/hooks/use-quiz-settings";
import { UrWorldQuizView } from "./urworld-view";

type Props = React.ComponentProps<typeof QuizView>;

export function UrWorldQuizRouter(props: Props) {
  const { settings } = useQuizSettings();
  return settings.interfaceMode === "urworld" ? (
    <UrWorldQuizView {...props} />
  ) : (
    <QuizView {...props} />
  );
}
