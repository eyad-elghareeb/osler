/**
 * The Anki plugin's server API and device-local link state. Owned by
 * this plugin folder; the host re-exports it so core surfaces mount the
 * export dialog without owning Anki shapes.
 */

import { cloudApiBlob, cloudApiRequest } from "@/lib/osler/cloud";
import { readLocal, removeLocal, writeLocal } from "@/lib/osler/local";

const jsonInit = (method: string, body?: unknown): RequestInit => ({
  method,
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

export interface AnkiLimits {
  enabled: boolean;
  timezone: string;
  freeDaily: number;
  freeBatch: number;
  paidDaily: number;
  paidBatch: number;
  batchBytes: number;
  imageBytes: number;
  imagesPerCard: number;
  cardTextBytes: number;
}

export type AnkiRef =
  | { kind: "question"; uid: string; path?: string; id: string }
  | { kind: "flashcard"; uid: string; path?: string; id: string }
  | { kind: "bank-question"; bankId: string; id: string };

export interface AnkiMediaDescriptor {
  filename: string;
  key: string;
  bytes: number;
  hash: string;
  contentType: string;
  alt?: string;
}

export interface AnkiNote {
  identity: string;
  guidSeed: string;
  model: "mcq" | "written" | "basic" | "cloze";
  fields: string[];
  tags: string[];
  defaultDeck: string;
  category: "free" | "paid";
  title: string;
  sourceUrl: string;
  contentHash: string;
  media: AnkiMediaDescriptor[];
  bytes: number;
  clozeOrds?: number[];
}

export interface AnkiModelDef {
  id: number;
  name: string;
  fields: string[];
  css: string;
  templates: Array<{ name: string; qfmt: string; afmt: string }>;
}

export interface AnkiUsage {
  day: string;
  resetAt: number;
  freeUsed: number;
  paidUsed: number;
  freeHeld: number;
  paidHeld: number;
  freeRemaining: number;
  paidRemaining: number;
}

export interface AnkiPreview {
  ok: boolean;
  count: number;
  freeCount: number;
  paidCount: number;
  bytes: number;
  excluded: Array<{ ref: unknown; reason: string }>;
  batches: Array<{ refs: AnkiRef[]; freeCount: number; paidCount: number; bytes: number }>;
  limits: AnkiLimits;
  usage: AnkiUsage;
  decks: string[];
  notesMeta: Array<{
    identity: string; title: string; model: string; category: string;
    defaultDeck: string; contentHash: string;
  }>;
  refusal?: string | null;
}

export interface AnkiReservation extends AnkiPreview {
  reservationId: string;
  expiresAt: number;
  notes: AnkiNote[];
  models: { mcq: AnkiModelDef; written: AnkiModelDef };
}

export interface AnkiStatus {
  ok: boolean;
  pluginsEnabled: boolean;
  enabled: boolean;
  installed: boolean;
  limits: AnkiLimits;
  usage: AnkiUsage | null;
  models: { mcq: AnkiModelDef; written: AnkiModelDef };
}

/* ── Anki ──────────────────────────────────────────────────────────────── */

export function getAnkiStatus(): Promise<AnkiStatus> {
  return cloudApiRequest<AnkiStatus>("/v1/anki/status");
}

export interface AnkiExportRequest {
  refs: AnkiRef[];
  verifyTracker?: boolean;
  resolution?: "override" | "accumulate";
  existingIdentities?: string[];
  existingPolicy?: "update" | "copy" | "skip";
}

export function previewAnkiExport(input: AnkiExportRequest): Promise<AnkiPreview> {
  return cloudApiRequest<AnkiPreview>("/v1/anki/preview", jsonInit("POST", input));
}
export function reserveAnkiExport(input: AnkiExportRequest): Promise<AnkiReservation> {
  return cloudApiRequest<AnkiReservation>("/v1/anki/reserve", jsonInit("POST", input));
}
export function completeAnkiExport(
  reservationId: string,
  outcomes: Array<{ identity: string; outcome: string }>,
  final = true,
): Promise<any> {
  return cloudApiRequest(`/v1/anki/reservations/${encodeURIComponent(reservationId)}/complete`, jsonInit("POST", { outcomes, final }));
}
export function downloadAnkiApkg(
  reservationId: string,
  deckMode: "structure" | "single",
  deckName?: string,
): Promise<Blob> {
  return cloudApiBlob(`/v1/anki/reservations/${encodeURIComponent(reservationId)}/apkg`, jsonInit("POST", { deckMode, deckName }));
}
export function fetchAnkiMedia(reservationId: string, filename: string): Promise<Blob> {
  return cloudApiBlob(`/v1/anki/reservations/${encodeURIComponent(reservationId)}/media/${encodeURIComponent(filename)}`, { method: "GET" });
}

/* ── Device-local Anki link state ────────────────────────────────────────
 * Deck names and the connection test live on this device only; they are
 * never uploaded. This state only remembers the desktop connection and
 * deck choice: .apkg export is independent of AnkiConnect, so it must
 * never decide whether an export entry is visible. */
export interface AnkiLinkState {
  enabled: boolean;
  desktopVerifiedAt: number | null;
  mobileEnabled: boolean;
  lastDeck: string | null;
}

const ANKI_LINK_KEY = "osler-anki-link-v1";
const DEFAULT_LINK: AnkiLinkState = { enabled: false, desktopVerifiedAt: null, mobileEnabled: false, lastDeck: null };

export function readAnkiLink(): AnkiLinkState {
  try {
    const raw = readLocal(ANKI_LINK_KEY);
    if (!raw) return { ...DEFAULT_LINK };
    const parsed = JSON.parse(raw) as Partial<AnkiLinkState>;
    return {
      enabled: parsed.enabled === true,
      desktopVerifiedAt: typeof parsed.desktopVerifiedAt === "number" ? parsed.desktopVerifiedAt : null,
      mobileEnabled: parsed.mobileEnabled === true,
      lastDeck: typeof parsed.lastDeck === "string" ? parsed.lastDeck : null,
    };
  } catch {
    return { ...DEFAULT_LINK };
  }
}

export function writeAnkiLink(state: AnkiLinkState): void {
  writeLocal(ANKI_LINK_KEY, JSON.stringify(state));
}

export function clearAnkiLink(): void {
  removeLocal(ANKI_LINK_KEY);
}

/**
 * Export entries are always visible where the content itself may be
 * exported (never in an exam, only after reveal in a quiz). Gating them
 * on a successful AnkiConnect test hid the .apkg path from exactly the
 * students who do not use AnkiConnect. The dialog offers .apkg without
 * any local connection and tests AnkiConnect only for the desktop send;
 * if the official plugin is not installed yet, the dialog installs and
 * enables it inline instead of sending the student to Settings first.
 */
export function ankiExportVisible(): boolean {
  return true;
}

