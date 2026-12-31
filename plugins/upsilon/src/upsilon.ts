/**
 * Upsilon graphing calculator — package handling for `osler.upsilon`.
 *
 * The simulator itself is NOT part of Osler: Upsilon/Omega/Epsilon are
 * CC BY-NC-SA, so the compiled package is never bundled, hosted or
 * uploaded. The student loads their own `simulator.zip` in the plugin
 * settings (like the scientific calculator's firmware); it is stored
 * only in this browser's IndexedDB, bound to the signed-in account on
 * this device, and deleted on uninstall / local reset.
 *
 * The loaded package is code, so it never runs in the Osler page:
 * `buildSimulatorDocument` wraps it in a standalone document that the
 * surface mounts in an opaque-origin sandboxed frame whose CSP allows
 * no network connections at all.
 */

import {
  inflateZipEntryCapped, isSafePackagePath, parseZipCentralDirectory,
} from "@plugins/_host/local-package";
import { readLocal } from "@/lib/osler/local";

export const UPSILON_PLUGIN_ID = "osler.upsilon";
export const UPSILON_DB_NAME = "osler-upsilon-simulator";
/** Body artwork aspect from the upstream package (1160×2221). */
export const UPSILON_ASPECT = 2221 / 1160;

export const SIMULATOR_ZIP_MAX_BYTES = 8 * 1024 * 1024;
const EPSILON_MAX_BYTES = 16 * 1024 * 1024;
const BACKGROUND_MAX_BYTES = 2 * 1024 * 1024;
const HTML_MAX_BYTES = 256 * 1024;
const TOTAL_MAX_BYTES = 18 * 1024 * 1024;
const MAX_RATIO = 20;

export interface UpsilonSettings {
  language: string;
  haptic: boolean;
}

const LANGUAGES = new Set(["en", "fr", "de", "es", "it", "nl", "pt"]);

export function upsilonSettings(raw: Record<string, unknown> | null | undefined): UpsilonSettings {
  const language = typeof raw?.language === "string" && LANGUAGES.has(raw.language)
    ? raw.language
    : "en";
  return { language, haptic: raw?.haptic !== false };
}

export interface SimulatorPackage {
  fileName: string;
  /** epsilon.js source text. */
  epsilon: string;
  /** background.jpg bytes. */
  background: Uint8Array;
  storedAt: number;
}

export type SimulatorVerdict =
  | { ok: true; pkg: SimulatorPackage }
  | { ok: false; reason: "tooLarge" | "notZip" | "missing" | "extra" | "invalid" };

const ALLOWED = new Map<string, number>([
  ["epsilon.js", EPSILON_MAX_BYTES],
  ["background.jpg", BACKGROUND_MAX_BYTES],
  ["simulator.html", HTML_MAX_BYTES],
]);

/**
 * Validate a student-supplied simulator.zip. The central directory is
 * checked before anything inflates (duplicates, symlinks, encryption,
 * declared sizes, ratio), entries must be exactly the upstream
 * package shape at the root or inside one top-level folder, inflation
 * is capped per entry, and both required files must carry their
 * content markers. Nothing is stored on any refusal.
 */
export async function inspectSimulatorZip(file: File): Promise<SimulatorVerdict> {
  if (file.size > SIMULATOR_ZIP_MAX_BYTES) return { ok: false, reason: "tooLarge" };
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    return { ok: false, reason: "notZip" };
  }
  const central = parseZipCentralDirectory(bytes);
  if (!central) return { ok: false, reason: "notZip" };
  const files = central.filter((entry) => !entry.path.endsWith("/"));
  if (!files.length || files.length > 8) return { ok: false, reason: "extra" };

  const seen = new Set<string>();
  let total = 0;
  const byBasename = new Map<string, (typeof files)[number]>();
  for (const entry of files) {
    if (!isSafePackagePath(entry.path)) return { ok: false, reason: "invalid" };
    const lower = entry.path.toLowerCase();
    if (seen.has(lower)) return { ok: false, reason: "invalid" };
    seen.add(lower);
    if (entry.flags & 0x0001) return { ok: false, reason: "invalid" };
    if (((entry.externalAttrs >>> 16) & 0o170000) === 0o120000) {
      return { ok: false, reason: "invalid" };
    }
    const parts = entry.path.split("/");
    if (parts.length > 2) return { ok: false, reason: "extra" };
    const basename = parts[parts.length - 1].toLowerCase();
    const cap = ALLOWED.get(basename);
    if (cap === undefined) return { ok: false, reason: "extra" };
    if (byBasename.has(basename)) return { ok: false, reason: "invalid" };
    if (entry.uncompressed > cap) return { ok: false, reason: "tooLarge" };
    if (entry.compressed > 0 && entry.uncompressed / entry.compressed > MAX_RATIO) {
      return { ok: false, reason: "invalid" };
    }
    total += entry.uncompressed;
    if (total > TOTAL_MAX_BYTES) return { ok: false, reason: "tooLarge" };
    byBasename.set(basename, entry);
  }
  const epsilonEntry = byBasename.get("epsilon.js");
  const backgroundEntry = byBasename.get("background.jpg");
  if (!epsilonEntry || !backgroundEntry) return { ok: false, reason: "missing" };

  try {
    const [epsilonBytes, background] = await Promise.all([
      inflateZipEntryCapped(bytes, epsilonEntry, EPSILON_MAX_BYTES),
      inflateZipEntryCapped(bytes, backgroundEntry, BACKGROUND_MAX_BYTES),
    ]);
    // JPEG magic; the body artwork is the only image the frame shows.
    if (background.length < 3 || background[0] !== 0xff || background[1] !== 0xd8) {
      return { ok: false, reason: "invalid" };
    }
    const epsilon = new TextDecoder().decode(epsilonBytes);
    if (
      !epsilon.includes("var Epsilon")
      || !epsilon.includes("_IonSimulatorKeyboardKeyDown")
      || !epsilon.includes("onEpsilonIdle")
    ) {
      return { ok: false, reason: "invalid" };
    }
    return {
      ok: true,
      pkg: {
        fileName: file.name.split(/[\\/]/).pop() ?? file.name,
        epsilon,
        background,
        storedAt: Date.now(),
      },
    };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

/* ── Browser-only storage, bound to the signed-in account ─────────── */

function currentUserId(): string | null {
  try {
    const raw = readLocal("osler-cloud-session-v1");
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { user?: { id?: string } };
    return parsed.user?.id ?? null;
  } catch {
    return null;
  }
}

interface StoredPackage extends SimulatorPackage {
  userId: string | null;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(UPSILON_DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("package");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idb<T>(run: (store: IDBObjectStore) => IDBRequest<T>, mode: IDBTransactionMode): Promise<T> {
  return openDb().then((db) => new Promise<T>((resolve, reject) => {
    const tx = db.transaction("package", mode);
    const req = run(tx.objectStore("package"));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => db.close();
    tx.onerror = () => { db.close(); reject(tx.error); };
  }));
}

export async function storeSimulatorPackage(pkg: SimulatorPackage): Promise<boolean> {
  try {
    const record: StoredPackage = { ...pkg, userId: currentUserId() };
    await idb((store) => store.put(record, "current"), "readwrite");
    return true;
  } catch {
    return false;
  }
}

/**
 * The stored package, or null. A package stored under a different
 * account on this device is not handed to the current one.
 */
export async function loadSimulatorPackage(): Promise<SimulatorPackage | null> {
  try {
    const record = await idb<StoredPackage | undefined>(
      (store) => store.get("current") as IDBRequest<StoredPackage | undefined>,
      "readonly",
    );
    if (!record || typeof record.epsilon !== "string") return null;
    if (record.userId && record.userId !== currentUserId()) return null;
    return record;
  } catch {
    return null;
  }
}

export function clearStoredSimulator(): Promise<boolean> {
  return new Promise((resolve) => {
    const req = indexedDB.deleteDatabase(UPSILON_DB_NAME);
    req.onsuccess = () => resolve(true);
    req.onerror = () => resolve(false);
    req.onblocked = () => resolve(false);
  });
}

/* ── The sandboxed simulator document ─────────────────────────────── */

/**
 * Key hit areas over the body artwork, as [key, left, top, width,
 * height] in percent — the upstream package's own key map (the
 * `data-key` ids the simulator's keyboard handlers expect).
 */
const KEYS: Array<[number, number, number, number, number]> = [
  [0, 11.47, 44.28, 12.07, 3.92], [1, 19.91, 39.91, 7.5, 6.31],
  [2, 19.91, 46.22, 7.5, 6.31], [3, 23.71, 44.28, 12.07, 3.92],
  [4, 64.22, 43.38, 11.12, 5.81], [5, 77.41, 43.38, 11.12, 5.81],
  [6, 43.28, 40.9, 13.45, 4.55], [7, 43.28, 47.03, 13.45, 4.55],
  [12, 11.47, 54.5, 11.12, 3.92], [13, 24.66, 54.5, 11.12, 3.92],
  [14, 37.84, 54.5, 11.12, 3.92], [15, 51.03, 54.5, 11.12, 3.92],
  [16, 64.22, 54.5, 11.12, 3.92], [17, 77.41, 54.5, 11.12, 3.92],
  [18, 11.47, 60, 11.12, 3.92], [19, 24.66, 60, 11.12, 3.92],
  [20, 37.84, 60, 11.12, 3.92], [21, 51.03, 60, 11.12, 3.92],
  [22, 64.22, 60, 11.12, 3.92], [23, 77.41, 60, 11.12, 3.92],
  [24, 11.47, 65.54, 11.12, 3.92], [25, 24.66, 65.54, 11.12, 3.92],
  [26, 37.84, 65.54, 11.12, 3.92], [27, 51.03, 65.54, 11.12, 3.92],
  [28, 64.22, 65.54, 11.12, 3.92], [29, 77.41, 65.54, 11.12, 3.92],
  [30, 11.47, 71.08, 13.45, 4.55], [31, 27.33, 71.08, 13.45, 4.55],
  [32, 43.28, 71.08, 13.45, 4.55], [33, 59.14, 71.08, 13.45, 4.55],
  [34, 75.09, 71.08, 13.45, 4.55],
  [36, 11.47, 77.25, 13.45, 4.55], [37, 27.33, 77.25, 13.45, 4.55],
  [38, 43.28, 77.25, 13.45, 4.55], [39, 59.14, 77.25, 13.45, 4.55],
  [40, 75.09, 77.25, 13.45, 4.55],
  [42, 11.47, 83.38, 13.45, 4.55], [43, 27.33, 83.38, 13.45, 4.55],
  [44, 43.28, 83.38, 13.45, 4.55], [45, 59.14, 83.38, 13.45, 4.55],
  [46, 75.09, 83.38, 13.45, 4.55],
  [48, 11.47, 89.55, 13.45, 4.55], [49, 27.33, 89.55, 13.45, 4.55],
  [50, 43.28, 89.55, 13.45, 4.55], [51, 59.14, 89.55, 13.45, 4.55],
  [52, 75.09, 89.55, 13.45, 4.55],
];

function base64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * A standalone document for the sandboxed frame: body artwork, screen
 * canvas and key hit areas, then the student's epsilon.js. The CSP
 * allows no connections, no forms, no navigation; the only channel
 * back to Osler is postMessage (ready / key press for haptics), and
 * the parent only accepts it from this exact frame.
 */
export function buildSimulatorDocument(pkg: SimulatorPackage, language: string): string {
  const spans = KEYS.map(([key, left, top, width, height]) =>
    `<span data-key="${key}" style="left:${left}%;top:${top}%;width:${width}%;height:${height}%"></span>`,
  ).join("");
  const epsilon = pkg.epsilon.replace(/<\/script/gi, "<\\/script");
  return `<!DOCTYPE html><html lang="${language}"><head><meta charset="utf-8">`
    + `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; img-src data:; media-src data: blob:; worker-src blob:; connect-src data:; font-src data:; base-uri 'none'; form-action 'none'">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<style>html,body{margin:0;padding:0;height:100%;background:transparent;overflow:hidden}`
    + `.calc{position:relative;width:100%;height:100%}`
    + `.calc>img{position:absolute;inset:0;width:100%;height:100%;display:block;pointer-events:none;user-select:none;-webkit-user-select:none}`
    + `.calc canvas{position:absolute;left:16.55%;top:8.60%;width:66.90%;height:26.22%;outline:none;image-rendering:pixelated}`
    + `.calc span{position:absolute;display:block;border-radius:999px;cursor:pointer;touch-action:none;-webkit-tap-highlight-color:transparent}`
    + `.calc span:active{background-color:rgba(0,0,0,0.18)}</style></head><body>`
    + `<div class="calc"><img alt="" draggable="false" src="data:image/jpeg;base64,${base64(pkg.background)}">`
    + `<canvas tabindex="1" width="320" height="240"></canvas>${spans}</div>`
    + `<script>${epsilon}</script>`
    + `<script>(function(){`
    + `var canvas=document.querySelector("canvas");`
    + `var mod={canvas:canvas,arguments:["--language",${JSON.stringify(language)}],`
    + `onEpsilonIdle:function(){parent.postMessage({type:"osler-upsilon-ready"},"*");}};`
    + `var ready=Epsilon(mod);`
    + `function bind(){document.querySelectorAll("span[data-key]").forEach(function(span){`
    + `var key=span.getAttribute("data-key");`
    + `var down=function(ev){ev.preventDefault();canvas.focus();`
    + `if(mod._IonSimulatorKeyboardKeyDown)mod._IonSimulatorKeyboardKeyDown(key);`
    + `parent.postMessage({type:"osler-upsilon-key"},"*");};`
    + `var up=function(ev){ev.preventDefault();`
    + `if(mod._IonSimulatorKeyboardKeyUp)mod._IonSimulatorKeyboardKeyUp(key);};`
    + `span.addEventListener("pointerdown",down);`
    + `span.addEventListener("pointerup",up);`
    + `span.addEventListener("pointercancel",up);`
    + `span.addEventListener("pointerleave",up);});`
    + `canvas.focus();}`
    + `if(ready&&ready.then)ready.then(bind);else bind();`
    + `window.addEventListener("error",function(){parent.postMessage({type:"osler-upsilon-error"},"*");});`
    + `})();</script></body></html>`;
}
