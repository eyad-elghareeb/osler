"use client";

import * as React from "react";
import dynamic from "next/dynamic";
import type { StructuredEditorProps } from "./structured/shared";

/**
 * Per-engine structured editors, each in its own chunk under ./structured/.
 * The admin content route only ever renders ONE editor at a time, so every
 * other editor's dependencies stay out of its initial bundle until selected.
 */
const mk = (loader: () => Promise<{ default: React.ComponentType<StructuredEditorProps> }>) =>
  dynamic(loader, { ssr: false, loading: () => <div className="h-40 rounded-lg bg-muted/40 animate-pulse" /> });

export const QuizEditor = mk(() => import("./structured/quiz-editor").then((m) => ({ default: m.QuizEditor })));
export const FlashcardEditor = mk(() => import("./structured/flashcard-editor").then((m) => ({ default: m.FlashcardEditor })));
export const OsceEditor = mk(() => import("./structured/osce-editor").then((m) => ({ default: m.OsceEditor })));
export const VideoEditor = mk(() => import("./structured/video-editor").then((m) => ({ default: m.VideoEditor })));
export const WrittenEditor = mk(() => import("./structured/written-editor").then((m) => ({ default: m.WrittenEditor })));
export const BankEditor = mk(() => import("./structured/bank-editor").then((m) => ({ default: m.BankEditor })));
export const MixedEditor = mk(() => import("./structured/mixed-editor").then((m) => ({ default: m.MixedEditor })));
export const LibraryArticleEditor = mk(() => import("./structured/library-article-editor").then((m) => ({ default: m.LibraryArticleEditor })));
export type { StructuredEditorProps } from "./structured/shared";
