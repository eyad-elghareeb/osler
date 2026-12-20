/**
 * Boolean preferences stored in localStorage, kept coherent when storage
 * refuses the write.
 *
 * The tempting shape — `try { setItem(k, v) } catch {}` followed by applying
 * the new value to the DOM — splits the preference in two. The caller applies
 * the value it was handed, while every reader re-reads storage and gets the old
 * one back. In a private window or on a full quota that means the switch moves,
 * the flag it controls flips, and then the next reader disagrees with both:
 * either the toggle snaps back to where it was while the DOM keeps the new
 * setting, or (when nothing applied the value locally) the toggle does nothing
 * at all and says nothing about why.
 *
 * Each preference here keeps the last value it was given in memory for the life
 * of the page, so the writer and every reader agree, and `set` reports whether
 * the value was persisted so the surface can tell the user the choice will not
 * survive a reload. A storage event from another tab drops the in-memory value,
 * so a change made elsewhere still wins.
 */
import { readLocal, removeLocal, writeLocal } from "@/lib/osler/local";

export interface BooleanPref {
  /** The in-memory choice if one was made, otherwise what storage holds. */
  get(): boolean;
  /**
   * Store and apply a value. Returns false when storage refused it; the value
   * still applies for this session.
   */
  set(value: boolean): boolean;
  /** Forget the in-memory choice, e.g. after another tab changed the value. */
  resetSession(): void;
  /**
   * True when a value exists — chosen this session or stored by an earlier one.
   * Lets a caller tell "the user said on" apart from "nobody has said
   * anything", which a boolean alone cannot express.
   */
  isStored(): boolean;
  /** True when the last `set` could not be persisted. */
  isSessionOnly(): boolean;
}

export interface BooleanPrefOptions {
  /** localStorage key. */
  key: string;
  /** What an unset key means. */
  fallback: boolean;
  /** Stored form of a value; `null` removes the key instead of writing. */
  encode?: (value: boolean) => string | null;
}

export function createBooleanPref(options: BooleanPrefOptions): BooleanPref {
  const { key, fallback, encode = (value: boolean) => String(value) } = options;
  let session: boolean | null = null;
  let sessionOnly = false;

  const readStored = (): boolean => {
    if (typeof window === "undefined") return fallback;
    const raw = readLocal(key);
    return raw === null ? fallback : raw === "true";
  };

  return {
    get: () => (session === null ? readStored() : session),
    set(value: boolean) {
      session = value;
      sessionOnly = false;
      if (typeof window !== "undefined") {
        const raw = encode(value);
        sessionOnly = raw === null ? !removeLocal(key) : !writeLocal(key, raw);
      }
      return !sessionOnly;
    },
    resetSession() {
      session = null;
      sessionOnly = false;
    },
    isStored() {
      if (session !== null) return true;
      if (typeof window === "undefined") return false;
      return readLocal(key) !== null;
    },
    isSessionOnly: () => sessionOnly,
  };
}
