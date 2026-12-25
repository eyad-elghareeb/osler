/**
 * Experimental features — one place that answers "is this on?".
 *
 * The site ships to students; a half-finished feature must not appear in
 * their app because a flag defaulted the wrong way. So the default is off,
 * twice over: a feature is off unless its name is in the device's own list,
 * and off unless the build asked for it. Turning one on is a deliberate act
 * on one device, which is exactly what an experiment needs.
 *
 * Kept out of `config.ts` on purpose: that file is the instance
 * configuration an admin publishes, and an experiment is not something one
 * student's browser should be able to change for everyone.
 */
import { readLocal, writeLocal } from "@/lib/osler/local";

export type ExperimentalFeature = "annotations" | "embedpdf";

export const EXPERIMENTAL_FEATURES: ExperimentalFeature[] = ["annotations", "embedpdf"];

const STORAGE_KEY = "osler-experimental";

/** Fired on the window when the list changes, so an open view re-reads it. */
export const EXPERIMENTAL_CHANGED = "osler-experimental-changed";

function buildDefaults(): string[] {
  const raw =
    typeof process !== "undefined" ? process.env.NEXT_PUBLIC_EXPERIMENTAL : undefined;
  if (!raw) return [];
  return raw
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
}

/** The device's own list, as stored. Never throws. */
function readList(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = readLocal(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((name) => typeof name === "string") : [];
  } catch {
    return [];
  }
}

/** Enabled on this device, in this build. Never throws: private browsing
 *  makes localStorage throw on read, and a failed flag read must leave the
 *  feature off rather than break the page it is on. */
export function isExperimentalOn(feature: ExperimentalFeature): boolean {
  if (typeof window === "undefined") return false;
  if (buildDefaults().includes(feature)) return true;
  try {
    const raw = readLocal(STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.includes(feature);
  } catch {
    return false;
  }
}

/**
 * The experiment link: `?exp=annotations` turns that feature on for THIS
 * device, `?exp=` turns the device's experiments off again. Nothing happens
 * without the parameter, so a normal visit never changes the flag, and a name
 * the build does not know is ignored rather than guessed at.
 *
 * Returns the search string with `exp` removed, so the caller can take the
 * parameter out of the address bar before reloading: a reload that kept it
 * would be a loop.
 */
export function applyExperimentFromUrl(search: string): { changed: boolean; search: string } {
  if (typeof window === "undefined") return { changed: false, search };
  const params = new URLSearchParams(search);
  if (!params.has("exp")) return { changed: false, search };

  const raw = (params.get("exp") ?? "").trim();
  const before = readList().join(",");
  if (raw) {
    for (const name of raw.split(",").map((part) => part.trim())) {
      if ((EXPERIMENTAL_FEATURES as string[]).includes(name)) {
        setExperimentalOn(name as ExperimentalFeature, true);
      }
    }
  } else {
    for (const feature of EXPERIMENTAL_FEATURES) setExperimentalOn(feature, false);
  }
  const changed = readList().join(",") !== before;

  params.delete("exp");
  const rest = params.toString();
  return { changed, search: rest ? `?${rest}` : "" };
}

export function setExperimentalOn(feature: ExperimentalFeature, on: boolean): void {
  if (typeof window === "undefined") return;
  let list: string[] = [];
  try {
    const raw = readLocal(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) list = parsed.filter((name) => typeof name === "string");
  } catch {
    list = [];
  }
  const next = new Set(list);
  if (on) next.add(feature);
  else next.delete(feature);
  try {
    writeLocal(STORAGE_KEY, JSON.stringify([...next]));
  } catch {
    return;
  }
  window.dispatchEvent(
    new CustomEvent(EXPERIMENTAL_CHANGED, { detail: { feature, on } })
  );
}
