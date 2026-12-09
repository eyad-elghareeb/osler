/**
 * Pairing secret, key derivation and authenticated payloads for P2P sync.
 *
 * Nothing here touches the network. A device generates a pairing secret
 * (160 bits), shows it as a code/QR, and the other device types it in. Both
 * derive, with HKDF-SHA256, a room id (the broker topic, unguessable) and an
 * AES-GCM key. Every payload is sealed with that key, so a forged or tampered
 * payload fails authentication before anything is parsed.
 *
 * The broker stays dumb transport. It still sees the topic name (a hash of the
 * secret, not the secret), message sizes and timing, and who connects.
 */
import { assertSaneTimestamps } from "./p2p-guard";

export const MAX_PAYLOAD_BYTES = 5 * 1024 * 1024;
/** A sealed message older or newer than this is not accepted (replay window). */
export const FRESHNESS_WINDOW_MS = 10 * 60 * 1000;

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const enc = new TextEncoder();
const dec = new TextDecoder();

const toB32 = (bytes: Uint8Array): string => {
  let bits = 0, value = 0, out = "";
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
};
const fromB32 = (s: string): Uint8Array => {
  let bits = 0, value = 0; const out: number[] = [];
  for (const ch of s) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error("Invalid pairing code");
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
};
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
// Chunked: spreading a whole buffer into String.fromCharCode throws RangeError
// once it passes the engine's argument limit (about 100k bytes).
const B64_CHUNK = 0x8000;
const b64 = (b: Uint8Array): string => {
  let bin = "";
  for (let i = 0; i < b.length; i += B64_CHUNK) {
    bin += String.fromCharCode.apply(null, b.subarray(i, i + B64_CHUNK) as unknown as number[]);
  }
  return btoa(bin);
};
const unb64 = (s: string): Uint8Array => {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

/** 20 random bytes = 160 bits, as 32 base32 characters. */
export function generatePairingSecret(): string {
  return toB32(crypto.getRandomValues(new Uint8Array(20)));
}

export function normalizePairingSecret(input: string): string {
  const s = input.replace(/[\s-]/g, "").toUpperCase();
  if (!/^[A-Z2-7]{32}$/.test(s) || fromB32(s).length < 16) throw new Error("Invalid pairing code");
  return s;
}

export interface PairingKeys { roomId: string; key: CryptoKey; }

export async function derivePairingKeys(secret: string): Promise<PairingKeys> {
  const raw = fromB32(normalizePairingSecret(secret));
  const base = await crypto.subtle.importKey("raw", raw as BufferSource, "HKDF", false, ["deriveBits", "deriveKey"]);
  const salt = enc.encode("osler-p2p-v1");
  const roomBits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info: enc.encode("room") }, base, 128);
  const key = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: enc.encode("aes-key") }, base,
    { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  return { roomId: `osler/p2p/${hex(new Uint8Array(roomBits))}`, key };
}

/** Encrypt and authenticate a payload. The timestamp and nonce ride inside the ciphertext. */
export async function sealPayload(key: CryptoKey, payload: unknown, now = Date.now()): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
  const plain = enc.encode(JSON.stringify({ ts: now, nonce, payload }));
  if (plain.length > MAX_PAYLOAD_BYTES) throw new Error("Payload too large");
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode("osler-p2p-v1") }, key, plain));
  return JSON.stringify({ v: 1, iv: b64(iv), ct: b64(ct) });
}

/**
 * Authenticate, then parse. Order matters: size cap, then decrypt (wrong key or
 * tampering throws here, before any payload JSON is parsed), then freshness,
 * replay and timestamp ceiling. `seen` is the caller's nonce set.
 */
export async function openPayload(
  key: CryptoKey,
  envelope: string,
  opts: { seen: Set<string>; now?: number },
): Promise<unknown> {
  const now = opts.now ?? Date.now();
  if (envelope.length > MAX_PAYLOAD_BYTES * 1.4) throw new Error("Payload too large");
  let env: { v?: number; iv?: string; ct?: string };
  try { env = JSON.parse(envelope); } catch { throw new Error("Rejected: malformed"); }
  if (env.v !== 1 || typeof env.iv !== "string" || typeof env.ct !== "string") throw new Error("Rejected: malformed");
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: unb64(env.iv) as BufferSource, additionalData: enc.encode("osler-p2p-v1") },
      key, unb64(env.ct) as BufferSource);
  } catch { throw new Error("Rejected: not authentic"); }
  const msg = JSON.parse(dec.decode(plain)) as { ts: number; nonce: string; payload: unknown };
  if (typeof msg.ts !== "number" || Math.abs(now - msg.ts) > FRESHNESS_WINDOW_MS) throw new Error("Rejected: stale");
  if (typeof msg.nonce !== "string" || opts.seen.has(msg.nonce)) throw new Error("Rejected: replay");
  assertSaneTimestamps(msg.payload, now);
  opts.seen.add(msg.nonce);
  return msg.payload;
}
