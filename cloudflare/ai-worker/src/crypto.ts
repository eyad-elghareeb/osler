// Field-level encryption for provider keys, in the same envelope the main
// worker already uses for its own secrets: [version=1][salt16][iv12][ciphertext]
// as base64url, HKDF-SHA256 derived from a 32-byte key with a per-record salt.
//
// The AI worker has its OWN secret (AI_KEY_ENCRYPTION_KEY) and its own HKDF
// info string, so a key encrypted here cannot be decrypted by the main worker
// even if the two ever shared a database row. That is the point of moving the
// keys: the main worker's compromise stops being a provider-key compromise.

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HKDF_INFO = "osler-ai-provider-key-v1";

function b64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64url(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function deriveKey(rawKey: string, salt: Uint8Array): Promise<CryptoKey> {
  const keyBytes = unb64url(rawKey);
  if (keyBytes.length < 32) throw new Error("AI_KEY_ENCRYPTION_KEY must be at least 32 bytes (base64url)");
  const baseKey = await crypto.subtle.importKey("raw", keyBytes.slice(0, 32), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: encoder.encode(HKDF_INFO) },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function encryptKey(plaintext: string, encryptionKey: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(encryptionKey, salt);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(plaintext));
  const combined = new Uint8Array(1 + salt.length + iv.length + ciphertext.byteLength);
  combined[0] = 1;
  combined.set(salt, 1);
  combined.set(iv, 1 + salt.length);
  combined.set(new Uint8Array(ciphertext), 1 + salt.length + iv.length);
  return b64url(combined);
}

/** Returns null when the record cannot be read with this key: a rotated or
 *  missing secret must surface as "no usable key", never as a garbage bearer
 *  token sent to a provider. */
export async function decryptKey(stored: string | null | undefined, encryptionKey: string): Promise<string | null> {
  if (!stored) return null;
  let raw: Uint8Array;
  try {
    raw = unb64url(stored);
  } catch {
    return null;
  }
  if (raw.length < 1 + 16 + 12 + 1 || raw[0] !== 1) return null;
  const salt = raw.slice(1, 1 + 16);
  const iv = raw.slice(1 + 16, 1 + 16 + 12);
  const ciphertext = raw.slice(1 + 16 + 12);
  try {
    const key = await deriveKey(encryptionKey, salt);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
    return decoder.decode(plain);
  } catch {
    return null;
  }
}
