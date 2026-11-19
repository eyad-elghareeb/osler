/**
 * Pure data → CardSpec builders.
 *
 * Admin surfaces that already have data (exam scores, top learners, student
 * progress) use these to pre-fill the card composer in place. Following the
 * prefill.ts contract, callers pass ALREADY TRANSLATED copy — the card engine
 * never imports i18n and never guesses a label's language.
 */

import type { CardChip, CardPaletteId, CardSizeId, CardSpec, CardStatRow } from "./types";

export interface BaseCardInput {
  siteName: string;
  eyebrow?: string;
  title: string;
  accent: string;
  support?: string;
  chips?: CardChip[];
  statRows?: CardStatRow[];
  size?: CardSizeId;
  palette?: CardPaletteId;
}

export function baseSpec(input: BaseCardInput): CardSpec {
  return {
    size: input.size ?? "square",
    direction: "ltr",
    directionMode: "auto",
    palette: input.palette ?? "brand",
    brand: { name: input.siteName, showMark: true },
    headline: {
      eyebrow: input.eyebrow ?? "",
      title: input.title,
      accent: input.accent,
      support: input.support,
    },
    chips: input.chips ?? [],
    devices: [],
    showEcg: false,
    statRows: input.statRows ?? [],
  };
}

export interface ExamTop3Input {
  siteName: string;
  examTitle: string;
  top3: Array<{ name: string; score: number }>;
  labels: {
    eyebrow: string;
    title: string;
    support: string;
    unknown: string;
  };
}

/** Top three exam scores — deduped best-per-student by the caller. */
export function specFromExamTop3(input: ExamTop3Input): CardSpec {
  const statRows: CardStatRow[] = input.top3.slice(0, 3).map((row, index) => ({
    rank: index + 1,
    label: row.name || input.labels.unknown,
    value: `${Math.round(row.score)}%`,
    accent: index === 0,
  }));
  return baseSpec({
    siteName: input.siteName,
    eyebrow: input.labels.eyebrow,
    title: input.labels.title,
    accent: input.examTitle,
    support: input.labels.support,
    chips: [{ id: "chip-exam", label: input.labels.eyebrow }],
    statRows,
    size: "square",
    palette: "brand",
  });
}

export interface TopUsersInput {
  siteName: string;
  users: Array<{ name: string; attempts: number; accuracy?: number }>;
  labels: {
    eyebrow: string;
    title: string;
    support: string;
    unknown: string;
    attemptUnit: string;
  };
}

export function specFromTopUsers(input: TopUsersInput): CardSpec {
  const statRows: CardStatRow[] = input.users.slice(0, 5).map((user, index) => ({
    rank: index + 1,
    label: user.name || input.labels.unknown,
    value: input.labels.attemptUnit.replace("{n}", String(user.attempts)),
    accent: index === 0,
  }));
  return baseSpec({
    siteName: input.siteName,
    eyebrow: input.labels.eyebrow,
    title: input.labels.title,
    accent: input.labels.support,
    statRows,
    size: "slide",
    palette: "midnight",
  });
}

export interface ProgressInput {
  siteName: string;
  attempted: number;
  correct: number;
  streak: number;
  labels: {
    eyebrow: string;
    title: string;
    support: string;
    attempted: string;
    accuracy: string;
    streak: string;
  };
}

export function specFromProgress(input: ProgressInput): CardSpec {
  const accuracy = input.attempted > 0 ? Math.round((input.correct / input.attempted) * 100) : 0;
  return baseSpec({
    siteName: input.siteName,
    eyebrow: input.labels.eyebrow,
    title: input.labels.title,
    accent: input.labels.support,
    chips: [],
    statRows: [
      { label: input.labels.attempted, value: String(input.attempted), accent: true },
      { label: input.labels.accuracy, value: `${accuracy}%` },
      { label: input.labels.streak, value: String(input.streak) },
    ],
    size: "square",
    palette: "light",
  });
}
