/**
 * Scientific calculator logic for the official `osler.calculator` plugin
 * (Eyad, 2026-12-30): a firmware-accurate fx-991ES PLUS C emulator. The
 * Rust nX-U8/100 core (crates/fx991es-core, GPL-3.0-or-later) ships as
 * same-origin WASM and is lazy-loaded only when the calculator first
 * opens. The firmware itself is never bundled and never reaches the
 * server: the student supplies their own .bin in the plugin settings,
 * it is validated by size + self-test stamp, and it lives only in this
 * browser's IndexedDB (deleted on uninstall).
 *
 * One engine per session: the navigation page and the floating widget
 * are two surfaces over the same WASM instance, so closing and
 * reopening the floating widget keeps the calculation, while a fresh
 * session starts from a clean calculator memory.
 */

import { currentCloudUserId } from "@/lib/osler/cloud/session-store";

export const CALCULATOR_PLUGIN_ID = "osler.calculator";
// Content-hashed filenames (first 12 hex of the file's SHA-256):
// /assets/* is cached for a day fresh plus a week stale-while-
// revalidate in _headers, and the service worker serves /assets/*
// stale-while-revalidate from its own 30-day cache, so a same-URL
// WASM update never reached devices that had the old core cached —
// Eyad's clean-room showed a stale MODE menu/fractions after deploys
// whose WASM was byte-identical on the server. A new hash is a new
// URL, which misses every cache layer. `npm run test:calculator`
// recomputes the hash and fails if a WASM changes without its
// filename (and this URL) changing with it.
export const CALCULATOR_WASM_URL = "/assets/calculator/fx991es-cleanroom-d6a0cb4c8ac4.wasm";
export const CALCULATOR_ROM_WASM_URL = "/assets/calculator/fx991es-core-01f6b4adda1c.wasm";
// Versioned filename, same reason as above: a same-URL artwork fix
// never reached devices that had the old body cached — Eyad kept
// seeing the pre-fix corner wedges after three deploys. Bump the
// suffix whenever the artwork changes.
export const CALCULATOR_BODY_URL = "/assets/calculator/body-v2.png";

export type CalculatorCopyFormat = "result" | "expression";

export type CalculatorEngineMode = "wasm" | "rom";

export interface CalculatorSettings {
  /** Clean-room WASM by default; "rom" runs the student's own firmware. */
  engine: CalculatorEngineMode;
  /** Emulation speed multiplier; 32 is the settled default. */
  speed: 1 | 4 | 8 | 32;
  haptic: boolean;
  /** Reversed LCD colours (dark paper, light dots). */
  darkMode: boolean;
  copyFormat: CalculatorCopyFormat;
}

export const CALCULATOR_DEFAULTS: CalculatorSettings = {
  engine: "wasm",
  speed: 32,
  haptic: true,
  darkMode: false,
  copyFormat: "result",
};

/** Settings from the plugin install record, clamped to declared values. */
export function calculatorSettings(
  raw: Record<string, unknown> | null | undefined,
): CalculatorSettings {
  const src = raw ?? {};
  // Select settings round-trip as strings ("32"); accept both shapes.
  const speedNum = typeof src.speed === "string" ? Number(src.speed) : src.speed;
  const speed = [1, 4, 8, 32].includes(speedNum as number)
    ? (speedNum as CalculatorSettings["speed"])
    : CALCULATOR_DEFAULTS.speed;
  return {
    engine: src.engine === "rom" ? "rom" : "wasm",
    speed,
    haptic: src.haptic !== false,
    darkMode: src.darkMode === true,
    copyFormat: src.copyFormat === "expression" ? "expression" : "result",
  };
}

/* ── Firmware validation ─────────────────────────────────────────────── */

export const FIRMWARE_SIZE = 131072;

export interface FirmwareInfo {
  stamp: string;
  /** Core model code fx_init() must agree with. */
  code: number;
  model: string;
  build: string;
}

const KNOWN_FIRMWARE: Record<string, Omit<FirmwareInfo, "stamp">> = {
  "CY-847A": { code: 2, model: "fx-991ES PLUS C 2nd edition", build: "v5.00.0022" },
  LY727XA: { code: 1, model: "fx-991ES PLUS C", build: "v4.00" },
};

export type FirmwareVerdict =
  | { ok: true; info: FirmwareInfo }
  | { ok: false; reason: "size" | "stamp"; stamp: string };

function stampOf(bytes: Uint8Array): string {
  // Same check as the core's model detection: the 7-char stamp sits at
  // 0x1FFF4 in both known images.
  let stamp = "";
  for (let i = 0; i < 7; i += 1) {
    const b = bytes[0x1fff4 + i];
    stamp += b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : "·";
  }
  return stamp;
}

/** Accept only the two known fx-991ES PLUS images, by size + stamp. */
export function inspectFirmware(bytes: Uint8Array): FirmwareVerdict {
  if (bytes.length !== FIRMWARE_SIZE) return { ok: false, reason: "size", stamp: "" };
  const stamp = stampOf(bytes);
  const known = KNOWN_FIRMWARE[stamp];
  if (!known) return { ok: false, reason: "stamp", stamp };
  return { ok: true, info: { stamp, ...known } };
}

/* ── Firmware storage (browser only) ─────────────────────────────────── */

// A dedicated database, deliberately outside the Osler storage layer:
// the firmware must never enter sync, backups or exports, and
// uninstalling the plugin deletes this database outright.
const FIRMWARE_DB = "osler-calculator-firmware";
const FIRMWARE_STORE = "kv";
const FIRMWARE_KEY = "rom";

function openFirmwareDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(FIRMWARE_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(FIRMWARE_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    // Another tab holding the database (e.g. mid-uninstall delete)
    // must not leave boot waiting on a promise that never settles.
    req.onblocked = () => reject(new Error("firmware database blocked"));
  });
}

async function firmwareTx<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openFirmwareDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(FIRMWARE_STORE, mode);
      const req = run(tx.objectStore(FIRMWARE_STORE));
      let result: T;
      req.onsuccess = () => { result = req.result; };
      req.onerror = () => reject(req.error);
      // Settle on transaction completion, not request success: a quota
      // abort can land after the request succeeds, and resolving early
      // would report a firmware write that never persisted. Without
      // onabort the promise would hang forever on that path.
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("Firmware transaction aborted"));
    });
  } finally {
    db.close();
  }
}

/** The signed-in account this device copy belongs to (the per-tab
 *  session the install snapshot binds to). */

interface StoredFirmware {
  userId: string | null;
  bytes: Uint8Array;
}

export async function loadStoredFirmware(): Promise<Uint8Array | null> {
  try {
    const value = await firmwareTx<StoredFirmware | Uint8Array | undefined>(
      "readonly", (s) => s.get(FIRMWARE_KEY),
    );
    // Account-bound like the Upsilon package and the install snapshot:
    // a ROM one student loaded on a shared device is not handed to the
    // next account. A legacy unbound record (raw bytes, pre-binding)
    // cannot prove whose it is, so it is not handed to anyone — the
    // owner re-loads the file once in settings.
    if (!value || value instanceof Uint8Array) return null;
    if (!value.userId || value.userId !== currentCloudUserId()) return null;
    return value.bytes instanceof Uint8Array ? value.bytes : null;
  } catch {
    return null;
  }
}

export async function storeFirmware(bytes: Uint8Array): Promise<void> {
  const record: StoredFirmware = { userId: currentCloudUserId(), bytes };
  await firmwareTx("readwrite", (s) => s.put(record, FIRMWARE_KEY));
}

export async function clearStoredFirmware(): Promise<boolean> {
  const deleted = await new Promise<boolean>((resolve) => {
    const req = indexedDB.deleteDatabase(FIRMWARE_DB);
    req.onsuccess = () => resolve(true);
    req.onerror = () => resolve(false);
    req.onblocked = () => resolve(false);
  });
  resetCalculatorEngine();
  return deleted;
}

/* ── Body artwork geometry ───────────────────────────────────────────── */

// Measured hit areas over body.png (548×1041, top cropped and rounded).
// Each row: [mailbox key code, x, y, width, height, label].
export const CALCULATOR_BODY = { width: 548, height: 1041 } as const;
export const CALCULATOR_LCD = {
  left: "10.7664%",
  top: "5.7637%",
  width: "78.2847%",
  height: "16.5226%",
  canvasWidth: 858,
  canvasHeight: 344,
  dot: 8.5353,
  originY: 36,
  paper: "#d6e3d6",
} as const;

/** LCD palettes: normal paper/ink and the reversed dark-mode pair. */
export const CALCULATOR_LCD_COLORS = {
  light: { paper: CALCULATOR_LCD.paper, ink: "#1d2620" },
  dark: { paper: "#141a16", ink: "#cfe3cf" },
} as const;

export const CALCULATOR_KEYS: ReadonlyArray<
  readonly [number, number, number, number, number, string]
> = [
  [39, 254, 296, 39, 58, "dpad_up"],
  [7, 59, 305, 43, 43, "shift"],
  [23, 131, 305, 43, 43, "alpha"],
  [71, 373, 305, 43, 43, "mode"],
  [255, 445, 305, 43, 43, "on"],
  [38, 190, 343, 59, 39, "dpad_left"],
  [55, 299, 343, 58, 39, "dpad_right"],
  [54, 254, 371, 39, 55, "dpad_down"],
  [6, 51, 397, 63, 39, "calc"],
  [22, 127, 397, 64, 39, "integral"],
  [70, 356, 397, 64, 39, "reciprocal_x_inv"],
  [86, 433, 397, 64, 39, "log_base_n"],
  [5, 51, 463, 63, 39, "fraction_ab_c"],
  [21, 127, 463, 64, 39, "sqrt"],
  [37, 203, 463, 64, 39, "square_x2"],
  [53, 280, 463, 64, 39, "power_xy"],
  [69, 356, 463, 64, 39, "log"],
  [85, 433, 463, 64, 39, "ln"],
  [4, 51, 528, 63, 39, "negate"],
  [20, 127, 528, 64, 39, "deg_min_sec"],
  [36, 203, 528, 64, 39, "hyp"],
  [52, 280, 528, 64, 39, "sin"],
  [68, 356, 528, 64, 39, "cos"],
  [84, 433, 528, 64, 39, "tan"],
  [3, 51, 594, 63, 39, "rcl"],
  [19, 127, 594, 64, 39, "eng"],
  [35, 203, 594, 64, 39, "paren_open"],
  [51, 280, 594, 64, 39, "paren_close"],
  [67, 356, 594, 64, 39, "s_d"],
  [83, 433, 594, 64, 39, "m_plus"],
  [2, 51, 670, 77, 55, "key_7"],
  [18, 143, 670, 77, 55, "key_8"],
  [34, 235, 670, 77, 55, "key_9"],
  [50, 327, 670, 77, 55, "del"],
  [66, 419, 670, 78, 55, "ac"],
  [1, 51, 749, 77, 56, "key_4"],
  [17, 143, 749, 77, 56, "key_5"],
  [33, 235, 749, 77, 56, "key_6"],
  [49, 327, 749, 77, 56, "multiply"],
  [65, 419, 749, 78, 56, "divide"],
  [0, 51, 829, 77, 56, "key_1"],
  [16, 143, 829, 77, 56, "key_2"],
  [32, 235, 829, 77, 56, "key_3"],
  [48, 327, 829, 77, 56, "plus"],
  [64, 419, 829, 78, 56, "minus"],
  [100, 51, 909, 77, 55, "key_0"],
  [99, 143, 909, 77, 55, "decimal_point"],
  [98, 235, 909, 77, 55, "exp_x10x"],
  [97, 327, 909, 77, 55, "ans"],
  [96, 419, 909, 78, 55, "equals"],
];

/** Physical-keyboard map, active only while the calculator is focused. */
export const CALCULATOR_KEYBOARD: Record<string, number> = {
  "0": 0x64, "1": 0x00, "2": 0x10, "3": 0x20, "4": 0x01, "5": 0x11, "6": 0x21,
  "7": 0x02, "8": 0x12, "9": 0x22, "+": 0x30, "-": 0x40, "*": 0x31, "/": 0x41,
  "=": 0x60, ".": 0x63, Enter: 0x60, Backspace: 0x32, Escape: 0x42, Delete: 0x42,
  ArrowUp: 0x27, ArrowDown: 0x36, ArrowLeft: 0x26, ArrowRight: 0x37,
  e: 0x62, a: 0x61, f: 0x05, q: 0x15, w: 0x25, k: 0x35, x: 0x46, l: 0x45,
  L: 0x55, s: 0x34, c: 0x44, t: 0x54, h: 0x24, p: 0x23, o: 0x33, y: 0x43,
  m: 0x53, r: 0x03, g: 0x13, n: 0x04, j: 0x14, i: 0x06, I: 0x16, G: 0x56,
  d: 0x36, u: 0x27, b: 0x26, B: 0x37, S: 0x07, A: 0x17, C: 0x42, M: 0x47,
};

/** Status-indicator row: [label, VRAM row-0 byte, mask]. ▼▲/Disp bits
 *  are not mapped yet, so they are not faked. */
export const CALCULATOR_STATUS: ReadonlyArray<readonly [string, number, number]> = [
  ["S", 0, 0x10], ["A", 0, 0x04], ["M", 1, 0x10], ["STO", 1, 0x02],
  ["RCL", 2, 0x40], ["STAT", 3, 0x40], ["CMPLX", 4, 0x80], ["MAT", 5, 0x40],
  ["VCT", 5, 0x01], ["D", 7, 0x20], ["R", 7, 0x02], ["G", 8, 0x10],
  ["FIX", 8, 0x01], ["SCI", 9, 0x20], ["Math", 10, 0x40],
];

/* ── Engine (one per session) ────────────────────────────────────────── */

interface CoreExports {
  memory: WebAssembly.Memory;
  fx_rom_ptr?: () => number;
  fx_init(): number;
  fx_run(instructions: number): void;
  fx_press_code(code: number): void;
  fx_reset(): void;
  fx_screen_ptr(): number;
  fx_screen_len(): number;
  fx_result_ptr?: () => number;
  fx_result_len?: () => number;
  fx_ram_ptr?: () => number;
  fx_ram_len?: () => number;
}

export type CalculatorEngineState = "idle" | "loading" | "ready" | "no-firmware" | "error";

const KEY_GAP = 40000; // instructions between mailbox deliveries (20k verified, 2× margin)
const BASE_IPS = 300000; // instruction budget per wall second at 1×

/** Cursor blink half-period: the device toggles at 2 Hz. */
export const CALCULATOR_BLINK_HALF_PERIOD_MS = 500;

/**
 * Double-buffered LCD frame: the surfaces paint `disp`, never raw VRAM.
 *
 * The raw cursor phase cannot be presented as sampled. The clean-room
 * toggles it every 20k instructions and the clock runs
 * BASE_IPS * speed instructions per wall second, so at the default
 * 32x the raw cursor toggles ~480 times a second; a 60 Hz frame
 * samples that at an effectively random phase each tick (frame-time
 * jitter decides which phase lands), and holding lit dots through
 * the sampled off-phases made the presented blink slow and irregular
 * — mostly on, off for random stretches. The ROM engine aliases the
 * same way at speed.
 *
 * So a rapidly toggling dot (the text cursor: three or more raw
 * transitions close together, still toggling recently) is presented
 * through a wall-clock blink gate instead: exactly
 * CALCULATOR_BLINK_HALF_PERIOD_MS on, the same off, anchored at the
 * last key press so the cursor is visible the moment a key lands.
 * The presented phase is the gate alone, never the sampled raw
 * phase: at 30 fps the aliased samples can sit in the raw off-phase
 * for a whole gate half-period, and requiring a lit sample (or a
 * recent hold) delayed the on-phase and shortened it irregularly.
 * The clock also samples VRAM between execution slices (below), so
 * rapid toggling is observed inside every frame at any display
 * rate instead of aliasing to a constant sampled phase. The blink
 * is therefore regular at every speed setting and frame rate.
 *
 * Every other dot is presented as-is in the same update, so a
 * wholesale switch (SHIFT+9's clear menu) swaps directly — old and
 * new are never composited together — and a slowly blinking
 * indicator (transitions further apart than the window) blinks as
 * the firmware intends instead of being gated.
 */
export class CalculatorDisplayStabilizer {
  /** Presented VRAM (512 bytes) the surfaces paint from. */
  readonly disp = new Uint8Array(512);

  private readonly prevRaw = new Uint8Array(512);
  private readonly lastToggleAt = new Float64Array(512 * 8);
  private readonly toggleStreak = new Uint8Array(512 * 8);
  private blinkEpoch = 0;

  reset(): void {
    this.disp.fill(0);
    this.prevRaw.fill(0);
    this.lastToggleAt.fill(0);
    this.toggleStreak.fill(0);
    this.blinkEpoch = 0;
  }

  /** A key landed: restart the blink in its on-phase, like the device. */
  noteKey(now: number): void {
    this.blinkEpoch = now;
  }

  /**
   * Present one raw frame; returns whether the presented frame
   * changed, so the clock can skip emitting (and the surfaces skip
   * repainting the whole LCD) on the ~60fps ticks where nothing
   * presented moved. The blink gate flipping is a change, so the
   * cursor's on/off transitions repaint on the first tick at or
   * after each exact half-period boundary.
   */
  update(raw: Uint8Array, now: number): boolean {
    const TOGGLE_WINDOW_MS = 200;
    // A dot that stopped toggling this long ago is steady content
    // again (a menu animation settling), not the cursor: the gate
    // must not keep blinking it.
    const RAPID_RECENCY_MS = 250;
    const phase = Math.floor((now - this.blinkEpoch) / CALCULATOR_BLINK_HALF_PERIOD_MS);
    const blinkOn = ((phase % 2) + 2) % 2 === 0;
    let changed = false;
    for (let i = 0; i < 512; i += 1) {
      for (let bit = 0; bit < 8; bit += 1) {
        const mask = 0x80 >> bit;
        const index = i * 8 + bit;
        const rawOn = (raw[i] & mask) !== 0;
        if (rawOn !== ((this.prevRaw[i] & mask) !== 0)) {
          this.toggleStreak[index] =
            now - this.lastToggleAt[index] < TOGGLE_WINDOW_MS
              ? Math.min(this.toggleStreak[index] + 1, 255)
              : 1;
          this.lastToggleAt[index] = now;
        }
        const rapid =
          this.toggleStreak[index] >= 3 && now - this.lastToggleAt[index] <= RAPID_RECENCY_MS;
        const presented = rapid ? blinkOn : rawOn;
        if (presented !== ((this.disp[i] & mask) !== 0)) {
          if (presented) this.disp[i] |= mask;
          else this.disp[i] &= ~mask;
          changed = true;
        }
      }
    }
    this.prevRaw.set(raw.subarray(0, 512));
    return changed;
  }
}

class CalculatorEngine {
  state: CalculatorEngineState = "idle";
  mode: CalculatorEngineMode = "wasm";
  firmware: FirmwareInfo | null = null;
  speed: number = CALCULATOR_DEFAULTS.speed;

  private readonly stabilizer = new CalculatorDisplayStabilizer();
  /** Presented VRAM (512 bytes) the surfaces paint from. */
  get disp(): Uint8Array {
    return this.stabilizer.disp;
  }

  private ex: CoreExports | null = null;
  /** Which engine `ex` belongs to; the two cores are not interchangeable. */
  private exMode: CalculatorEngineMode | null = null;
  private queue: number[] = [];
  private dispatchedAt = 0;
  private instructions = 0;
  private acc = 0;
  private last = 0;
  private raf = 0;
  private surfaces = 0;
  private listeners = new Set<() => void>();
  private booting: Promise<void> | null = null;
  private generation = 0;

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  private clearEx(): void {
    this.ex = null;
    this.exMode = null;
  }

  /** A surface mounted: boot if needed and run the clock while visible. */
  attach(): () => void {
    this.surfaces += 1;
    void this.boot();
    this.startClock();
    return () => {
      this.surfaces -= 1;
      if (this.surfaces <= 0) this.stopClock();
    };
  }

  /** Settings chose the engine; WASM is the default, ROM is opt-in. */
  setEngine(mode: CalculatorEngineMode): void {
    if (mode === this.mode && this.state !== "idle") return;
    this.mode = mode;
    this.generation += 1;
    this.clearEx();
    this.queue = [];
    this.state = "idle";
    this.stabilizer.reset();
    if (this.surfaces > 0) void this.boot();
    this.emit();
  }

  private boot(): Promise<void> {
    if (this.state === "ready") return Promise.resolve();
    if (this.state === "no-firmware" && this.mode === "rom") return Promise.resolve();
    if (!this.booting) {
      const generation = this.generation;
      const mode = this.mode;
      this.state = "loading";
      this.booting = (async () => {
        try {
          if (mode === "rom") {
            const rom = await loadStoredFirmware();
            if (generation !== this.generation) return;
            const verdict = rom ? inspectFirmware(rom) : null;
            if (!rom || !verdict?.ok) {
              this.state = "no-firmware";
              return;
            }
            await this.startWithRom(rom, verdict.info, generation);
          } else {
            await this.startCleanRoom(generation);
          }
        } catch {
          if (generation === this.generation) this.state = "error";
        } finally {
          this.booting = null;
          this.emit();
          // The engine was switched (or a retry requested) while this
          // boot was in flight: its boot() call saw `booting` set and
          // returned this promise, so nothing ever booted the new
          // engine — the surface sat at "idle"/loading forever, and
          // the stale instance this boot fetched was left in `ex` for
          // the next boot to misuse. Boot the current generation now.
          if (
            generation !== this.generation &&
            this.state === "idle" &&
            this.surfaces > 0
          ) {
            void this.boot();
          }
        }
      })();
    }
    return this.booting;
  }

  /** Error-state retry: fresh instance, boot again from stored firmware. */
  retry(): void {
    this.generation += 1;
    this.clearEx();
    this.state = "idle";
    void this.boot();
    this.emit();
  }

  /**
   * Fetch + instantiate one engine's core. The instance is adopted as
   * `this.ex` only if this generation/mode is still current when the
   * fetch lands: a switch mid-fetch used to leave the wrong core in
   * `ex`, and the next boot reused it for the other engine (ROM boot
   * on the clean-room core -> fx_init() !== model code -> "error",
   * clean-room boot on the ROM core likewise). Callers re-check the
   * generation before touching the returned instance.
   */
  private async instantiate(
    mode: CalculatorEngineMode,
    generation: number,
  ): Promise<CoreExports> {
    if (this.ex && this.exMode === mode) return this.ex;
    const response = await fetch(
      mode === "rom" ? CALCULATOR_ROM_WASM_URL : CALCULATOR_WASM_URL,
    );
    if (!response.ok) throw new Error(`calculator core ${response.status}`);
    const bytes = await response.arrayBuffer();
    const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
    const ex = instance.exports as unknown as CoreExports;
    if (generation === this.generation && mode === this.mode) {
      this.ex = ex;
      this.exMode = mode;
    }
    return ex;
  }

  private async startCleanRoom(generation = this.generation): Promise<void> {
    const ex = await this.instantiate("wasm", generation);
    if (generation !== this.generation) return;
    if (ex.fx_init() !== 3) throw new Error("clean-room core rejected init");
    this.firmware = null;
    this.queue = [];
    this.stabilizer.reset();
    this.stabilize(performance.now());
    this.state = "ready";
  }

  private async startWithRom(
    rom: Uint8Array,
    info: FirmwareInfo,
    generation = this.generation,
  ): Promise<void> {
    const ex = await this.instantiate("rom", generation);
    if (generation !== this.generation) return;
    if (!ex.fx_rom_ptr) throw new Error("ROM core missing fx_rom_ptr");
    new Uint8Array(ex.memory.buffer).set(rom, ex.fx_rom_ptr());
    if (ex.fx_init() !== info.code) throw new Error("core rejected firmware");
    this.firmware = info;
    this.queue = [];
    this.instructions = 0;
    this.dispatchedAt = -KEY_GAP;
    ex.fx_run(1000000);
    this.instructions += 1000000;
    this.stabilizer.reset();
    this.stabilize(performance.now());
    this.state = "ready";
  }

  /** Settings supplied a new firmware file: validate and store it in
   *  this browser only. It runs only when the student selects the ROM
   *  engine; the clean-room WASM stays the default. */
  async offerFirmware(bytes: Uint8Array): Promise<FirmwareVerdict> {
    const verdict = inspectFirmware(bytes);
    if (!verdict.ok) return verdict;
    try {
      await storeFirmware(bytes);
    } catch {
      return { ok: false, reason: "stamp", stamp: verdict.info.stamp };
    }
    if (this.mode === "rom") {
      const generation = ++this.generation;
      this.clearEx();
      this.state = "loading";
      this.emit();
      try {
        await this.startWithRom(bytes, verdict.info, generation);
      } catch {
        if (generation === this.generation) this.state = "error";
      }
    }
    this.emit();
    return verdict;
  }

  /** Firmware removed in settings / uninstall: back to no-firmware. */
  forget(): void {
    this.generation += 1;
    this.clearEx();
    this.state = this.mode === "rom" ? "no-firmware" : "idle";
    this.firmware = null;
    this.queue = [];
    this.stabilizer.reset();
    this.emit();
  }

  press(code: number): void {
    if (this.state !== "ready" || !this.ex) return;
    this.stabilizer.noteKey(performance.now());
    if (this.mode === "rom") {
      if (code === 0xff) {
        try { this.ex.fx_reset(); } catch { this.trap(); }
        this.queue = [];
        return;
      }
      if (this.queue.length > 32) return;
      this.queue.push(code);
      this.pump();
      return;
    }
    try {
      if (code === 0xff) this.ex.fx_reset();
      else this.ex.fx_press_code(code);
    } catch {
      this.trap();
      return;
    }
    this.stabilize(performance.now());
    this.emit();
  }

  resultText(): string {
    if (!this.ex?.fx_result_len || !this.ex.fx_result_ptr || this.state !== "ready") return "";
    const len = this.ex.fx_result_len();
    const bytes = new Uint8Array(this.ex.memory.buffer, this.ex.fx_result_ptr(), len);
    return new TextDecoder().decode(bytes);
  }

  private pump(): void {
    if (!this.ex || !this.queue.length) return;
    if (this.instructions - this.dispatchedAt < KEY_GAP) return;
    const code = this.queue.shift() as number;
    try {
      this.ex.fx_press_code(code);
    } catch {
      this.trap();
      return;
    }
    this.dispatchedAt = this.instructions;
  }

  private screenView(): Uint8Array {
    const ex = this.ex as CoreExports;
    return new Uint8Array(ex.memory.buffer, ex.fx_screen_ptr(), ex.fx_screen_len());
  }

  // Present raw VRAM through the double buffer (see
  // CalculatorDisplayStabilizer): wholesale frame switches swap
  // directly, only the rapidly toggling cursor is held steady.
  private stabilize(now: number): boolean {
    if (!this.ex) return false;
    return this.stabilizer.update(this.screenView(), now);
  }

  /** A WASM trap bricks the instance; surface error, retry rebuilds. */
  private trap(): void {
    this.generation += 1;
    this.clearEx();
    this.queue = [];
    this.state = "error";
    this.emit();
  }

  private startClock(): void {
    if (this.raf) return;
    this.last = performance.now();
    const frame = (now: number) => {
      this.raf = requestAnimationFrame(frame);
      const dt = Math.min(now - this.last, 120);
      this.last = now;
      if (this.state !== "ready" || !this.ex) return;
      let frameChanged = false;
      if (this.mode === "rom") {
        this.acc += (dt * BASE_IPS * this.speed) / 1000;
        let budget = Math.floor(this.acc);
        this.acc -= budget;
        const deadline = performance.now() + 12;
        while (budget > 0) {
          this.pump();
          const slice = Math.min(budget, 7000);
          try {
            this.ex.fx_run(slice);
          } catch {
            this.trap();
            return;
          }
          this.instructions += slice;
          if (this.stabilize(now)) frameChanged = true;
          budget -= slice;
          if (performance.now() > deadline) {
            this.acc = 0;
            break;
          }
        }
        this.pump();
      } else {
        // Clean-room time still advances (TABLE AC Break counts
        // down in fx_run), at the same instruction rate as ROM.
        this.acc += (dt * BASE_IPS * this.speed) / 1000;
        let budget = Math.floor(this.acc);
        this.acc -= budget;
        // Run in slices and sample VRAM between them, like the ROM
        // path: one fx_run per display frame advances the raw cursor
        // by a near-constant number of blink toggles, so the sampled
        // phase aliases (at 32x/60fps almost exactly 8 toggles per
        // frame) and rapid toggling goes unobserved for stretches —
        // the presented blink then follows the aliased samples and
        // turns slow and irregular, worst at 30 fps. Slices of 10k
        // instructions (half a raw blink toggle) make the toggling
        // observable inside every frame. Same 12ms frame deadline as
        // the ROM path: at 32x after a 120ms stall the budget is
        // ~115 slices plus a VRAM scan each, so past the deadline the
        // rest of the budget and the accumulator are dropped rather
        // than janking the frame (time then runs slow, never late).
        const deadline = performance.now() + 12;
        while (budget > 0) {
          const slice = Math.min(budget, 10000);
          try {
            this.ex.fx_run(slice);
          } catch {
            this.trap();
            return;
          }
          this.instructions += slice;
          if (this.stabilize(now)) frameChanged = true;
          budget -= slice;
          if (performance.now() > deadline) {
            this.acc = 0;
            break;
          }
        }
        if (!frameChanged) frameChanged = this.stabilize(now);
      }
      // Only repaint when the presented frame actually changed: a
      // static screen (or a cursor in its held phase) costs no
      // canvas work at all instead of a full LCD repaint per rAF.
      if (frameChanged) this.emit();
    };
    this.raf = requestAnimationFrame(frame);
  }

  private stopClock(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.acc = 0;
  }

  /** Raw calculator RAM (Ans / variables), for copy-result extraction. */
  ramView(): Uint8Array | null {
    if (this.mode !== "rom" || !this.ex?.fx_ram_ptr || !this.ex.fx_ram_len || this.state !== "ready") return null;
    return new Uint8Array(this.ex.memory.buffer, this.ex.fx_ram_ptr(), this.ex.fx_ram_len());
  }
}

let engine: CalculatorEngine | null = null;

export function calculatorEngine(): CalculatorEngine {
  if (!engine) engine = new CalculatorEngine();
  return engine;
}

export function resetCalculatorEngine(): void {
  engine?.forget();
}