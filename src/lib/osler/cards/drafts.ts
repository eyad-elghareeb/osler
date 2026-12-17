import { readLocal, writeLocal } from "@/lib/osler/local";
import type { CardDraft } from "./types";

/**
 * Card drafts.
 *
 * These live in this browser only, on purpose: a draft is an admin's
 * half-finished post, not study progress, so it never joins the sync kinds
 * and never leaves the machine it was written on. Like the other local
 * preferences in the app (motion, blur effects), it is a small typed wrapper
 * around localStorage so no component touches the API directly.
 */
const DRAFTS_KEY = "osler-card-drafts-v1";
const MAX_DRAFTS = 20;

function readAll(): CardDraft[] {
  try {
    const raw = readLocal(DRAFTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as CardDraft[]) : [];
  } catch {
    return [];
  }
}

/** True when the write landed. A full or unavailable store must not break the
 *  studio, but the caller still has to know: a "Draft saved" toast over a
 *  rejected write is a claim the store never made. */
function writeAll(drafts: CardDraft[]): boolean {
  try {
    writeLocal(DRAFTS_KEY, JSON.stringify(drafts));
    return true;
  } catch {
    return false;
  }
}

/** Every saved draft, newest first. */
export function listCardDrafts(): CardDraft[] {
  return readAll().sort((a, b) => b.updatedAt - a.updatedAt);
}

/** One draft by id. */
export function getCardDraft(id: string): CardDraft | null {
  return readAll().find((draft) => draft.id === id) ?? null;
}

/** Insert or update a draft, keeping the list short. Returns false when the
 *  store refused the write. */
export function saveCardDraft(draft: CardDraft): boolean {
  const others = readAll().filter((existing) => existing.id !== draft.id);
  return writeAll([draft, ...others].slice(0, MAX_DRAFTS));
}

/** Forget a draft. */
export function deleteCardDraft(id: string): void {
  writeAll(readAll().filter((draft) => draft.id !== id));
}
