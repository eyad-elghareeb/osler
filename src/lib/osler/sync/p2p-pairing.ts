/** Persistence for the P2P pairing secret. Unpair removes it. */
import { readLocal, writeLocal, removeLocal } from "@/lib/osler/local";
const KEY = "osler_p2p_pairing";

export function loadPairingSecret(): string | null {
  try { return typeof localStorage === "undefined" ? null : readLocal(KEY); } catch { return null; }
}
export function savePairingSecret(secret: string): void {
  try { writeLocal(KEY, secret); } catch { /* storage unavailable: pairing lasts this session only */ }
}
export function clearPairingSecret(): void {
  try { removeLocal(KEY); } catch { /* ignore */ }
}
export const PAIRING_STORAGE_KEY = KEY;
