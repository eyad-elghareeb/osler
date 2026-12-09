/** Persistence for the P2P pairing secret. Unpair removes it. */
const KEY = "osler_p2p_pairing";

export function loadPairingSecret(): string | null {
  try { return typeof localStorage === "undefined" ? null : localStorage.getItem(KEY); } catch { return null; }
}
export function savePairingSecret(secret: string): void {
  try { localStorage.setItem(KEY, secret); } catch { /* storage unavailable: pairing lasts this session only */ }
}
export function clearPairingSecret(): void {
  try { localStorage.removeItem(KEY); } catch { /* ignore */ }
}
export const PAIRING_STORAGE_KEY = KEY;
