"use client";

/**
 * Single mount point for the active QBank session. Reads the user's saved
 * interface preference and renders either the standard Osler view or the
 * UWorld-style runner, passing the exact same session props to both.
 */
import * as React from "react";
import { QuizView } from "../quiz-view";
import { useQuizSettings } from "@/hooks/use-quiz-settings";
import { UWorldQuizView } from "./uworld-view";

type Props = React.ComponentProps<typeof QuizView>;

export function UWorldQuizRouter(props: Props) {
  const { settings } = useQuizSettings();
  return settings.interfaceMode === "uworld" ? (
    <UWorldQuizView {...props} />
  ) : (
    <QuizView {...props} />
  );
}
