/**
 * Upsilon graphing calculator — package handling for `osler.upsilon`.
 *
 * The simulator itself is NOT part of Osler: Upsilon/Omega/Epsilon are
 * CC BY-NC-SA, so the compiled simulator is never bundled, hosted or
 * uploaded. Osler provides the shell — the calculator body, screen
 * bezel and key labels are drawn by Osler's own CSS below, no upstream
 * artwork — and the student loads only their own `epsilon.js` in the
 * plugin settings (like the scientific calculator's firmware; a
 * `simulator.zip` is still accepted, but only its `epsilon.js` is
 * taken and the rest is ignored). It is stored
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
import { currentCloudUserId } from "@/lib/osler/cloud/session-store";
import { UPSILON_LEGEND_FONT_CSS } from "@plugins/upsilon/src/font";

export const UPSILON_PLUGIN_ID = "osler.upsilon";
export const UPSILON_DB_NAME = "osler-upsilon-simulator";
/** Body artwork aspect from the upstream package (1160×2221). */
export const UPSILON_ASPECT = 2221 / 1160;

export const SIMULATOR_ZIP_MAX_BYTES = 8 * 1024 * 1024;
const EPSILON_MAX_BYTES = 16 * 1024 * 1024;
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
  /** epsilon.js source text — the only student-supplied part. */
  epsilon: string;
  storedAt: number;
}

export type SimulatorVerdict =
  | { ok: true; pkg: SimulatorPackage }
  | { ok: false; reason: "tooLarge" | "notZip" | "missing" | "extra" | "invalid" };

const ALLOWED = new Map<string, number>([
  ["epsilon.js", EPSILON_MAX_BYTES],
  // Ignored if present in a legacy simulator.zip: Osler draws its own
  // body, so the upstream artwork/page are never used or stored.
  ["background.jpg", 2 * 1024 * 1024],
  ["simulator.html", HTML_MAX_BYTES],
]);

function epsilonVerdict(fileName: string, epsilon: string): SimulatorVerdict {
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
      fileName: fileName.split(/[\\/]/).pop() ?? fileName,
      epsilon,
      storedAt: Date.now(),
    },
  };
}

/**
 * Validate a student-supplied `epsilon.js` on its own — the normal
 * route now that Osler provides the shell and body. Size-capped and
 * checked for the simulator's content markers; nothing is stored on
 * any refusal.
 */
export async function inspectEpsilonJs(file: File): Promise<SimulatorVerdict> {
  if (file.size > EPSILON_MAX_BYTES) return { ok: false, reason: "tooLarge" };
  try {
    return epsilonVerdict(file.name, await file.text());
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

/** Either route: a bare `epsilon.js`, or a legacy `simulator.zip`. */
export function inspectSimulatorFile(file: File): Promise<SimulatorVerdict> {
  return /\.zip$/i.test(file.name) ? inspectSimulatorZip(file) : inspectEpsilonJs(file);
}

/**
 * Validate a legacy student-supplied simulator.zip. The central
 * directory is checked before anything inflates (duplicates,
 * symlinks, encryption, declared sizes, ratio), entries must be the
 * upstream package shape at the root or inside one top-level folder,
 * and only `epsilon.js` is inflated, marker-checked and kept — the
 * upstream background/page are ignored, Osler draws its own shell.
 * Nothing is stored on any refusal.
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
  if (!epsilonEntry) return { ok: false, reason: "missing" };

  try {
    const epsilonBytes = await inflateZipEntryCapped(bytes, epsilonEntry, EPSILON_MAX_BYTES);
    return epsilonVerdict(file.name, new TextDecoder().decode(epsilonBytes));
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

/* ── Browser-only storage, bound to the signed-in account ─────────── */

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
    // Another tab holding an older version would otherwise leave this
    // open pending forever.
    req.onblocked = () => reject(new Error("Simulator database blocked by another tab"));
  });
}

function idb<T>(run: (store: IDBObjectStore) => IDBRequest<T>, mode: IDBTransactionMode): Promise<T> {
  return openDb().then((db) => new Promise<T>((resolve, reject) => {
    const tx = db.transaction("package", mode);
    const req = run(tx.objectStore("package"));
    let result: T;
    req.onsuccess = () => { result = req.result; };
    req.onerror = () => { db.close(); reject(req.error); };
    // Settle on completion: a quota abort after request success must
    // not report a stored package that never persisted, and without
    // onabort that path hangs forever.
    tx.oncomplete = () => { db.close(); resolve(result); };
    tx.onerror = () => { db.close(); reject(tx.error); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error("Simulator transaction aborted")); };
  }));
}

export async function storeSimulatorPackage(pkg: SimulatorPackage): Promise<boolean> {
  try {
    const record: StoredPackage = { ...pkg, userId: currentCloudUserId() };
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
    // Unbound (legacy / stored signed-out) records prove no owner, so
    // they are not handed to the signed-in account either.
    if (!record.userId || record.userId !== currentCloudUserId()) return null;
    // Legacy records also carried the student's background.jpg; the
    // shell is Osler's now, so hand back only the simulator itself.
    return { fileName: record.fileName, epsilon: record.epsilon, storedAt: record.storedAt };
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
 * Key hit areas over the Osler-drawn body, as [key, left, top, width,
 * height] in percent — the `data-key` ids the simulator's keyboard
 * handlers expect, on the same geometry the shell has always used.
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

/**
 * Osler's own key legends: [main, shift, alpha] per key id. Functional
 * labels only — the body, colours and lettering are drawn by the CSS
 * in `buildSimulatorDocument`, not taken from any upstream artwork.
 */
const LEGENDS: Record<number, [string, string, string]> = {
  0: ['<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5 L8 12 L15 19 Z"/></svg>', "", ""], 1: ['<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 16 L12 8 L19 16 Z"/></svg>', "", ""],
  2: ['<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 8 L12 16 L19 8 Z"/></svg>', "", ""], 3: ['<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5 L16 12 L9 19 Z"/></svg>', "", ""],
  4: ["OK", "", ""], 5: ['<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6 L4 11 L9 16"/><path d="M4 11 H15 a5 5 0 0 1 0 10 h-3"/></svg>', "", ""],
  6: ['<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4 11 L12 4 L20 11"/><path d="M6.5 9.5 V20 H17.5 V9.5"/><path d="M10 20 v-5 h4 v5"/></svg>', "", ""],
  7: ['<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 v8"/><path d="M6.3 6.5 a8 8 0 1 0 11.4 0"/></svg>', "", ""],
  12: ["shift", "", ""], 13: ["alpha", "ALPHA", ""],
  14: ["x,n,t", "cut", ":"], 15: ["var", "copy", ";"],
  // Paste is a wide clipboard (board, clip tab on top, centre dash),
  // matching the original key glyph — not a handled bag/toolbox outline.
  16: ['<svg data-icon="paste-clipboard" viewBox="0 0 26 16" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="6.5" width="21" height="8" rx="2"/><rect x="8.5" y="2" width="9" height="5.5" rx="2" fill="#e2e2e2"/><path d="M10.5 10.5 H15.5" stroke-width="2.6"/></svg>', "paste", '"'],
  17: ['<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5 H20 a1 1 0 0 1 1 1 v12 a1 1 0 0 1 -1 1 H9 L3 12 Z"/><path d="m12 9 6 6 M18 9 l-6 6"/></svg>', "clear", "%"],
  18: ["eˣ", "[", "A"], 19: ["ln", "]", "B"], 20: ["log", "{", "C"],
  21: ["i", "}", "D"], 22: [",", "−", "E"], 23: ["xʸ", "→", "F"],
  24: ["sin", "asin", "G"], 25: ["cos", "acos", "H"],
  26: ["tan", "atan", "I"], 27: ["π", "=", "J"],
  28: ["√", "&lt;", "K"], 29: ["x²", "&gt;", "L"],
  30: ["7", "μ", "m"], 31: ["8", "", "N"], 32: ["9", "Ω", "O"],
  33: ["(", "", "P"], 34: [")", "", "Q"],
  36: ["4", "", "R"], 37: ["5", "", "S"], 38: ["6", "", "T"],
  39: ["×", "", "U"], 40: ["÷", "", "V"],
  42: ["1", "", "W"], 43: ["2", "", "X"], 44: ["3", "", "Y"],
  45: ["+", "", "Z"], 46: ["−", "", "␣"],
  48: ["0", "", "?"], 49: [".", "", "!"], 50: ["x10ˣ", "", "\\"],
  51: ["ANS", "", "@"], 52: ["EXE", "", ""],
};

/**
 * A standalone document for the sandboxed frame: Osler's own shell
 * (body, screen bezel and key legends drawn in CSS — no upstream
 * artwork), the screen canvas and key hit areas, then the student's
 * epsilon.js. The CSP allows no connections, no forms, no
 * navigation; the only channel back to Osler is postMessage (ready /
 * key press for haptics), and the parent only accepts it from this
 * exact frame.
 */
export function buildSimulatorDocument(pkg: SimulatorPackage, language: string): string {
  const spans = KEYS.map(([key, left, top, width, height]) => {
    const [main, shift, alpha] = LEGENDS[key] ?? ["", "", ""];
    const cls = key === 12 ? "key shiftkey" : key === 13 ? "key alphakey" : key <= 3 ? "key dpad" : key === 6 ? "key home" : key === 7 ? "key power"
      : key <= 5 ? "key round" : key >= 50 ? "key big wide" : key >= 30 ? "key big" : "key";
    return `<span data-key="${key}" class="${cls}" style="left:${left}%;top:${top}%;width:${width}%;height:${height}%">`
      + (shift ? `<i>${shift}</i>` : "")
      + (alpha ? `<u>${alpha}</u>` : "")
      + `<b>${main}</b></span>`;
  }).join("");
  const epsilon = pkg.epsilon.replace(/<\/script/gi, "<\\/script");
  return `<!DOCTYPE html><html lang="${language}"><head><meta charset="utf-8">`
    + `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; img-src data:; media-src data: blob:; worker-src blob:; connect-src data:; font-src data:; base-uri 'none'; form-action 'none'">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<style>${UPSILON_LEGEND_FONT_CSS}html,body{margin:0;padding:0;height:100%;background:#c2c2c2;overflow:hidden}
.calc{position:relative;width:100%;height:100%;container-type:size;background:#c2c2c2;font-family:"OslerNunito","Nunito","Quicksand",system-ui,sans-serif;color:#333}
.body{position:absolute;left:3.3%;right:3.3%;top:.65%;bottom:.65%;background:#fff;border-radius:4.6cqw;box-shadow:inset 0 0 0 .38cqw #b9b9b9,0 .4cqw 1.2cqw rgba(0,0,0,.18)}
.bezel{position:absolute;left:11.3%;top:5.8%;width:77.4%;height:32%;border-radius:5cqw;background:#e9e9e9}
.calc canvas{position:absolute;left:16.55%;top:8.60%;width:66.90%;height:26.22%;outline:none;image-rendering:pixelated;background:#212121;box-shadow:0 0 0 .48cqw #2b2b2b;border-radius:.9cqw}
.dpadbg{position:absolute;left:11.47%;top:39.91%;width:24.31%;height:12.62%}
.calc .key{position:absolute;display:block;border-radius:999px;cursor:pointer;touch-action:none;-webkit-tap-highlight-color:transparent;user-select:none;-webkit-user-select:none;background:#e2e2e2;box-shadow:inset 0 0 0 .62cqw #d1d1d1}
.calc .key:active{background:#d3d3d3}
.calc .key b{position:absolute;left:0;right:0;bottom:13%;text-align:center;font-size:2.85cqw;font-weight:700;line-height:1}
.calc .key b svg{height:3cqw;width:auto;vertical-align:top}
.calc .key i{position:absolute;left:13%;top:14%;font-size:1.85cqw;font-style:normal;font-weight:700;color:#6b9bd1;line-height:1}
.calc .key u{position:absolute;right:11%;top:14%;font-size:1.85cqw;font-weight:700;text-decoration:none;color:#8a8a8a;line-height:1}
.calc .shiftkey b{color:#6b9bd1;font-size:2.7cqw}
.calc .alphakey i{left:50%;transform:translateX(-50%);font-size:1.55cqw}
.calc .dpad{background:transparent;box-shadow:none;border-radius:3cqw;color:#333}
.calc .dpad:active{background:rgba(0,0,0,.08)}
.calc .dpad b{bottom:auto;top:50%;transform:translateY(-50%)}
.calc .dpad b svg{height:3.4cqw}
.calc .home{background:#7da2ce;box-shadow:inset 0 0 0 .78cqw #4172aa;color:#fff}
.calc .home b,.calc .power b{bottom:auto;top:50%;transform:translateY(-50%)}
.calc .home b svg{height:5.6cqw}
.calc .power{background:#303030;box-shadow:inset 0 0 0 .78cqw #000;color:#fff}
.calc .power b svg{height:5.2cqw}
.calc .round{border-radius:50%}
.calc .round b{bottom:auto;top:50%;transform:translateY(-50%);font-size:3.4cqw}
.calc .round b svg{height:3.8cqw}
.calc .big b{font-size:4.7cqw;bottom:15%}
.calc .big.wide b{font-size:3.55cqw;bottom:19%}
</style></head><body>`
    + `<div class="calc"><div class="body"></div><div class="bezel"></div>`
    + `<svg class="dpadbg" viewBox="0 0 282 280"><rect x="98" y="4" width="86" height="272" rx="43" fill="#e2e2e2" stroke="#d1d1d1" stroke-width="7"/><rect x="4" y="97" width="274" height="86" rx="43" fill="#e2e2e2" stroke="#d1d1d1" stroke-width="7"/><rect x="102" y="8" width="78" height="264" rx="39" fill="#e2e2e2"/><rect x="8" y="101" width="266" height="78" rx="39" fill="#e2e2e2"/></svg>`
    + `<canvas tabindex="1" width="320" height="240"></canvas>${spans}</div>`
    + `<script>${epsilon}</script>`
    + `<script>(function(){`
    + `window.addEventListener("error",function(){parent.postMessage({type:"osler-upsilon-error"},"*");});`
    + `parent.postMessage({type:"osler-upsilon-started"},"*");`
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
    + `})();</script></body></html>`;
}
