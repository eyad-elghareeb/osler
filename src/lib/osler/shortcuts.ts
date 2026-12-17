import { readLocal, writeLocal, removeLocal } from "@/lib/osler/local";
import type { StringKey } from "@/lib/osler/i18n";

export type ShortcutScope = "global" | "qbank" | "flashcard" | "reader" | "videos" | "admin";

export interface ShortcutAction {
  id: string;
  labelKey: StringKey;
  descriptionKey: StringKey;
  scope: ShortcutScope;
  defaultBinding: string;
}

export interface ShortcutBinding {
  actionId: string;
  binding: string;
}

function action(id: string, scope: ShortcutScope, defaultBinding: string): ShortcutAction {
  return {
    id,
    labelKey: `settings.shortcuts.action.${id}` as StringKey,
    descriptionKey: `settings.shortcuts.action.${id}.desc` as StringKey,
    scope,
    defaultBinding,
  };
}

export const SHORTCUT_ACTIONS: readonly ShortcutAction[] = [
  action("global.search", "global", "mod+k"),
  action("global.theme", "global", "mod+j"),
  action("global.dashboard", "global", "g d"),
  action("global.library", "global", "g l"),
  action("global.pdfs", "global", "g b"),
  action("global.qbank", "global", "g q"),
  action("global.flashcards", "global", "g f"),
  action("global.tracker", "global", "g t"),
  action("global.notes", "global", "g n"),
  action("global.osce", "global", "g o"),
  action("global.settings", "global", "g s"),
  action("global.profile", "global", "g p"),
  action("qbank.next", "qbank", "arrowright"),
  action("qbank.prev", "qbank", "arrowleft"),
  action("qbank.submit", "qbank", "mod+enter"),
  action("qbank.flag", "qbank", "f"),
  action("qbank.retry", "qbank", "r"),
  action("qbank.answer1", "qbank", "1"),
  action("qbank.answer2", "qbank", "2"),
  action("qbank.answer3", "qbank", "3"),
  action("qbank.answer4", "qbank", "4"),
  action("qbank.answer5", "qbank", "5"),
  action("qbank.calculator", "qbank", "mod+b"),
  action("qbank.labValues", "qbank", "mod+l"),
  action("qbank.aiAssistant", "qbank", "a"),
  action("qbank.notes", "qbank", "n"),
  action("qbank.notesNew", "qbank", "mod+shift+n"),
  action("qbank.highlight", "qbank", "h"),
  action("qbank.eraser", "qbank", "e"),
  action("qbank.strike", "qbank", "x"),
  action("qbank.quizSettings", "qbank", ","),
  action("qbank.shortcutsHelp", "qbank", "shift+/"),
  action("qbank.pause", "qbank", "space"),
  action("qbank.endTest", "qbank", "mod+shift+e"),
  action("qbank.goHome", "qbank", "escape"),
  action("flashcard.flip", "flashcard", "space"),
  action("flashcard.again", "flashcard", "1"),
  action("flashcard.hard", "flashcard", "2"),
  action("flashcard.good", "flashcard", "3"),
  action("flashcard.easy", "flashcard", "4"),
  action("flashcard.next", "flashcard", "arrowright"),
  action("flashcard.prev", "flashcard", "arrowleft"),
  action("flashcard.exit", "flashcard", "escape"),
  action("flashcard.restart", "flashcard", "r"),
  action("flashcard.settings", "flashcard", ","),
  // Report a problem with the current card. "edit in admin" deliberately has NO
  // key: it is a conditional affordance (admin role AND a card whose source file
  // resolves) rather than a fixed binding, and `e` is taken by the global search.
  action("flashcard.report", "flashcard", "mod+shift+r"),
  action("flashcard.notes", "flashcard", "mod+shift+n"),
  action("reader.close", "reader", "escape"),
  action("reader.notes", "reader", "n"),
  action("reader.bookmark", "reader", "mod+d"),
  action("reader.zoomIn", "reader", "mod+="),
  action("reader.zoomOut", "reader", "mod+-"),
  action("reader.zoomReset", "reader", "mod+0"),
  action("videos.next", "videos", "n"),
  action("videos.prev", "videos", "p"),
  action("videos.fullscreen", "videos", "f"),
  action("videos.mute", "videos", "m"),
  action("videos.exit", "videos", "escape"),
  action("videos.speedUp", "videos", "]"),
  action("videos.speedDown", "videos", "["),
  action("videos.speedReset", "videos", "\\"),
  action("admin.palette", "admin", "mod+k"),
  action("admin.save", "admin", "mod+s"),
  action("admin.reviewNext", "admin", "j"),
  action("admin.reviewPrev", "admin", "k"),
  action("admin.reviewApprove", "admin", "a"),
  action("admin.reviewReject", "admin", "x"),
  action("admin.reviewOpen", "admin", "enter"),
];

const STORAGE_KEY = "osler_shortcuts_v1";

export function defaultBindings(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of SHORTCUT_ACTIONS) out[a.id] = a.defaultBinding;
  return out;
}

export function loadBindings(): Record<string, string> {
  if (typeof window === "undefined") return defaultBindings();
  try {
    const raw = readLocal(STORAGE_KEY);
    if (!raw) return defaultBindings();
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const merged = defaultBindings();
    let migrated = false;
    for (const a of SHORTCUT_ACTIONS) {
      const v = parsed[a.id];
      if (typeof v === "string") {
        // Repair bindings saved by the old capture input, which stored a
        // literal "ctrl" the matcher doesn't understand (degraded to bare
        // key). "mod" is Ctrl on Win/Linux, ⌘ on macOS.
        const fixed = v.replace(/(^|\s)ctrl\+/g, "$1mod+");
        if (fixed !== v) migrated = true;
        merged[a.id] = fixed;
      }
    }
    if (migrated) {
      try {
        writeLocal(STORAGE_KEY, JSON.stringify(merged));
      } catch {}
    }
    return merged;
  } catch {
    return defaultBindings();
  }
}

/** Returns false when the store refused the write, so the caller does not
 *  show a "Saved" affordance the browser never confirmed. */
export function saveBindings(bindings: Record<string, string>): boolean {
  if (typeof window === "undefined") return false;
  try {
    writeLocal(STORAGE_KEY, JSON.stringify(bindings));
    window.dispatchEvent(new CustomEvent("osler:shortcuts-changed"));
    return true;
  } catch {
    return false;
  }
}

export function resetBindings(): Record<string, string> {
  const d = defaultBindings();
  if (typeof window !== "undefined") {
    try {
      removeLocal(STORAGE_KEY);
      window.dispatchEvent(new CustomEvent("osler:shortcuts-changed"));
    } catch {}
  }
  return d;
}

export interface ParsedChord {
  mod: boolean;
  shift: boolean;
  alt: boolean;
  key: string;
}

export function parseBinding(binding: string): ParsedChord[] {
  if (!binding || !binding.trim()) return [];
  return binding
    .trim()
    .split(/\s+/)
    .map((chordStr) => {
      const parts = chordStr.split("+").map((p) => p.trim().toLowerCase());
      // Normalize here, not only when matching: the matcher compares against
      // `normalizeKey(e.key)`, so a chord that kept `esc`, `?`, `del`, `plus`
      // or a bare space could never fire. Bindings saved by the old capture
      // input (a literal `?`, `+`, `shift++`) start matching again.
      const key = normalizeKey(parts[parts.length - 1] || "");
      const mods = parts.slice(0, -1);
      return {
        mod: mods.includes("mod"),
        shift: mods.includes("shift"),
        alt: mods.includes("alt"),
        key,
      };
    });
}

const PLATFORM_MAC =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");

export function chordMatches(e: KeyboardEvent, chord: ParsedChord): boolean {
  const key = normalizeKey(e.key);
  if (!key) return false;
  const isMac = PLATFORM_MAC;
  const mod = isMac ? e.metaKey : e.ctrlKey;
  if (chord.mod !== mod) return false;
  if (chord.shift !== e.shiftKey) return false;
  if (chord.alt !== e.altKey) return false;
  if (chord.key !== key) return false;
  return true;
}

function normalizeKey(k: string): string {
  if (!k) return "";
  const lower = k.toLowerCase();
  if (lower === "esc") return "escape";
  if (lower === "del") return "delete";
  if (lower === " ") return "space";
  if (lower === "spacebar") return "space";
  if (lower === "ctrl") return "control";
  if (lower === "cmd") return "meta";
  if (lower === "command") return "meta";
  if (lower === "opt") return "alt";
  if (lower === "option") return "alt";
  if (lower === "plus" || lower === "+") return "+";
  if (lower === "minus" || lower === "-") return "-";
  if (lower === "=" || lower === "equal") return "=";
  if (lower === "?") return "/";
  if (lower.startsWith("arrow")) return lower;
  return lower;
}

export function captureChord(e: KeyboardEvent): string | null {
  const k = e.key.toLowerCase();
  if (k === "control" || k === "ctrl" || k === "shift" || k === "alt" ||
    k === "meta" || k === "cmd" || k === "command" || k === "option" || k === "opt" ||
    k === "fn" || k === "capslock" || k === "tab") {
    return null;
  }
  const isMac = PLATFORM_MAC;
  const mod = isMac ? e.metaKey : e.ctrlKey;
  const parts: string[] = [];
  if (mod) parts.push("mod");
  if (e.shiftKey) parts.push("shift");
  if (e.altKey) parts.push("alt");
  const key = normalizeKey(e.key);
  if (!key) return null;
  // The parser splits a chord on "+", so the plus key has to be written by
  // name or the chord falls apart into empty parts.
  parts.push(key === "+" ? "plus" : key);
  return parts.join("+");
}

export function describeBinding(
  binding: string,
  /** Localized words for the pieces that are prose rather than keys. The key
   *  names themselves stay Latin so a chord reads the same everywhere. */
  words?: { then?: string; disabled?: string },
): string {
  if (!binding || !binding.trim()) return words?.disabled ?? "Disabled";
  const isMac = PLATFORM_MAC;
  const chords = parseBinding(binding);
  return chords
    .map((chord) => {
      const parts: string[] = [];
      if (chord.mod) parts.push(isMac ? "⌘" : "Ctrl");
      if (chord.shift) parts.push(isMac ? "⇧" : "Shift");
      if (chord.alt) parts.push(isMac ? "⌥" : "Alt");
      parts.push(prettyKey(chord.key));
      return parts.join(isMac ? "" : "+");
    })
    .join(isMac ? " " : ` ${words?.then ?? "then"} `);
}

function prettyKey(k: string): string {
  if (!k) return "";
  const map: Record<string, string> = {
    arrowup: "↑", arrowdown: "↓", arrowleft: "←", arrowright: "→",
    escape: "Esc", enter: "Enter", backspace: "⌫", delete: "Del",
    space: "Space", home: "Home", end: "End", pageup: "PgUp", pagedown: "PgDn",
    "+": "+", "-": "-", "=": "=",
  };
  if (map[k]) return map[k];
  if (k.length === 1) return k.toUpperCase();
  return k;
}

export type ShortcutListener = (bindings: Record<string, string>) => void;

export function subscribeShortcuts(listener: ShortcutListener): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = () => listener(loadBindings());
  window.addEventListener("osler:shortcuts-changed", handler);
  window.addEventListener("storage", handler);
  return () => {
    window.removeEventListener("osler:shortcuts-changed", handler);
    window.removeEventListener("storage", handler);
  };
}

export interface ShortcutMatchOptions {
  ignoreInputs?: boolean;
  allowRepeat?: boolean;
  /** Only complete actions in these scopes. Out-of-scope matches are
   *  ignored WITHOUT preventDefault, so a reader never swallows quiz keys
   *  (arrows/space matched qbank.prev/next/pause and died there instead of
   *  scrolling). Omit for the legacy match-everything behavior. */
  scopes?: ShortcutScope | ShortcutScope[];
}

export function isTextInput(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === "input") {
    const t = (target as HTMLInputElement).type.toLowerCase();
    return t !== "checkbox" && t !== "radio" && t !== "button" && t !== "submit" && t !== "reset";
  }
  if (tag === "textarea") return true;
  if (target.isContentEditable) return true;
  if (tag === "iframe") return false;
  return false;
}

/**
 * Shortcuts that may fire while the user is typing in a text field or
 * contenteditable (e.g. the Markdown editor). All other modifier shortcuts
 * are suppressed in inputs — Ctrl+B / Ctrl+I / Ctrl+K / Ctrl+L etc. are
 * editor bindings (bold / italic / insert link / insert image), not app
 * chrome, and must not hijack the keystroke. Ctrl+Enter ("qbank.submit")
 * is the exception: it submits the current answer and never collides with
 * a text-editing binding.
 */
const TYPING_SAFE_ACTIONS: ReadonlySet<string> = new Set(["qbank.submit"]);

interface SequenceState {
  matched: ParsedChord[];
  candidates: Set<string>;
  deadline: number;
  /** Listeners that don't pass a scope share one key; a scoped listener
   *  gets its own slot, so a half-typed `g` in a quiz can't be consumed by
   *  (or block) the global nav sequence. */
  slot: string;
}

let seqState: SequenceState | null = null;
const seqBySlot = new Map<string, SequenceState>();

/** 1s: long enough to press the second chord deliberately, short enough that
 *  a stale prefix doesn't fire minutes later. */
const SEQ_TIMEOUT_MS = 1000;

function slotKey(options: ShortcutMatchOptions): string {
  if (options.scopes === undefined) return "*";
  return (Array.isArray(options.scopes) ? options.scopes : [options.scopes]).slice().sort().join("+");
}

function readSeq(slot: string): SequenceState | null {
  const own = seqBySlot.get(slot);
  if (own) return own;
  if (slot === "*") return seqState;
  return null;
}

function writeSeq(next: SequenceState, slot: string): void {
  if (slot === "*") seqState = next;
  seqBySlot.set(slot, next);
  notifySeqListeners();
}

function resetSequence(slot = "*"): void {
  if (slot === "*") seqState = null;
  if (seqBySlot.delete(slot)) notifySeqListeners();
}

export function matchShortcut(
  e: KeyboardEvent,
  bindings: Record<string, string>,
  options: ShortcutMatchOptions = {},
): string | null {
  if (!bindings) return null;
  let typingSafe: ReadonlySet<string> | null = null;
  if (options.ignoreInputs !== false && isTextInput(e.target)) {
    const hasMod = PLATFORM_MAC ? e.metaKey : e.ctrlKey;
    if (!hasMod) return null;
    typingSafe = TYPING_SAFE_ACTIONS;
  }

  // Scope gate — resolved once per keystroke, not per candidate.
  let scopeSet: Set<string> | null = null;
  if (options.scopes !== undefined) {
    const list = Array.isArray(options.scopes) ? options.scopes : [options.scopes];
    scopeSet = new Set(list);
  }

  // Held keys must not re-enter a chord sequence — auto-repeat of the first
  // chord would otherwise reset it before the second chord arrives.
  if (e.repeat && !options.allowRepeat) return null;
  const slot = slotKey(options);
  const existing = readSeq(slot);
  const now = Date.now();
  if (existing && now > existing.deadline) resetSequence(slot);

  let candidates: Set<string>;
  let matchedSoFar: ParsedChord[];

  if (existing && now <= existing.deadline) {
    candidates = existing.candidates;
    matchedSoFar = existing.matched;
  } else {
    candidates = new Set<string>();
    matchedSoFar = [];
    for (const actionId of Object.keys(bindings)) {
      const binding = bindings[actionId];
      if (!binding || !binding.trim()) continue;
      candidates.add(actionId);
    }
  }

  const stillAlive: Set<string> = new Set();
  let completed: string | null = null;

  for (const actionId of candidates) {
    if (typingSafe && !typingSafe.has(actionId)) continue;
    if (scopeSet) {
      const scope = SHORTCUT_ACTIONS.find((a) => a.id === actionId)?.scope;
      if (!scope || !scopeSet.has(scope)) continue;
    }
    const binding = bindings[actionId];
    if (!binding) continue;
    const chords = parseBinding(binding);
    if (chords.length === 0) continue;
    const nextIdx = matchedSoFar.length;
    if (nextIdx >= chords.length) continue;
    const nextChord = chords[nextIdx];
    if (!chordMatches(e, nextChord)) continue;
    if (nextIdx + 1 === chords.length) {
      if (completed === null) completed = actionId;
    } else {
      stillAlive.add(actionId);
    }
  }

  if (completed) {
    resetSequence(slot);
    return completed;
  }

  if (stillAlive.size > 0) {
    const nextChordMatched: ParsedChord = {
      mod: PLATFORM_MAC ? e.metaKey : e.ctrlKey,
      shift: e.shiftKey,
      alt: e.altKey,
      key: normalizeKey(e.key),
    };
    writeSeq(
      {
        matched: [...matchedSoFar, nextChordMatched],
        candidates: stillAlive,
        deadline: now + SEQ_TIMEOUT_MS,
        slot,
      },
      slot,
    );
    return null;
  }

  resetSequence(slot);
  return null;
}

type SeqListener = (pending: string | null) => void;
const seqListeners = new Set<SeqListener>();

function notifySeqListeners(): void {
  if (typeof window === "undefined" || seqListeners.size === 0) return;
  const next: string[] = [];
  for (const st of seqBySlot.values()) {
    if (st.matched.length === 0) continue;
    next.push(st.matched.map((c) => describeParsedChord(c)).join(" then "));
  }
  if (seqState && seqState.slot === "*") {
    next.push(seqState.matched.map((c) => describeParsedChord(c)).join(" then "));
  }
  const label = next.length > 0 ? next.join(" · ") : null;
  for (const l of seqListeners) l(label);
}

function describeParsedChord(c: ParsedChord): string {
  const parts: string[] = [];
  if (c.mod) parts.push(isMacPlatform() ? "⌘" : "Ctrl");
  if (c.shift) parts.push(isMacPlatform() ? "⇧" : "Shift");
  if (c.alt) parts.push(isMacPlatform() ? "⌥" : "Alt");
  parts.push(prettyKey(c.key));
  return parts.join(isMacPlatform() ? "" : "+");
}

function isMacPlatform(): boolean {
  return PLATFORM_MAC;
}

/** Subscribe to the in-flight multi-chord prefix so a UI can show it. */
export function subscribeShortcutSequence(listener: SeqListener): () => void {
  if (typeof window === "undefined") return () => {};
  seqListeners.add(listener);
  return () => {
    seqListeners.delete(listener);
  };
}

/**
 * Find conflicts for a shortcut binding — but ONLY within the same scope.
 *
 * Shortcuts are scoped (global / qbank / flashcard / reader). The same key
 * combination can be used in different scopes without conflict — for example,
 * ArrowRight can be "next question" in qbank AND "next flashcard" in
 * flashcards, because only one scope is active at a time (the user is either
 * in a quiz OR studying flashcards, never both at once).
 *
 * The "global" scope is special: global shortcuts are available everywhere,
 * so a global binding conflicts with bindings in ALL scopes. Conversely, a
 * scoped binding conflicts with global bindings AND bindings in the same scope.
 */
export function findConflicts(
  bindings: Record<string, string>,
  actionId: string,
  newBinding: string,
): string[] {
  if (!newBinding || !newBinding.trim()) return [];
  const norm = (b: string) => parseBinding(b).map((c) => `${c.mod ? "mod+" : ""}${c.shift ? "shift+" : ""}${c.alt ? "alt+" : ""}${c.key}`).join(" ");
  const target = norm(newBinding);
  if (!target) return [];

  // Look up the scope of the action being changed
  const action = SHORTCUT_ACTIONS.find((a) => a.id === actionId);
  const actionScope = action?.scope;

  const conflicts: string[] = [];
  for (const id of Object.keys(bindings)) {
    if (id === actionId) continue;
    if (norm(bindings[id]) !== target) continue;

    const other = SHORTCUT_ACTIONS.find((a) => a.id === id);
    const otherScope = other?.scope;
    if (!otherScope) continue;

    // Conflict if:
    //   - same scope (e.g. two qbank actions with the same key)
    //   - either is global (global shortcuts are active in all scopes)
    if (actionScope === otherScope || actionScope === "global" || otherScope === "global") {
      conflicts.push(id);
    }
  }
  return conflicts;
}

export function clearShortcutSequence(): void {
  seqBySlot.clear();
  resetSequence();
}
