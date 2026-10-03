/**
 * Item clipboard for structured content editors.
 *
 * Authoring a question bank is almost entirely a copy/shift/paste loop: a
 * stem is reused across blocks, a station's rubric is cloned for the next
 * patient, a flashcard variant is duplicated then reworded. Before this module
 * that meant re-typing by hand or leaving the editor to hand-edit JSON.
 *
 * Two guarantees matter here:
 *
 *  1. **Never corrupt the host clipboard.** Content is written as plain text
 *     with a namespaced marker, so pasting into Slack, an email, or a notes app
 *     yields the same JSON any other tool would show — never a private binary
 *     format. The marker is stripped on read.
 *  2. **Never hand out a live reference.** `reidItem` deep-clones and stamps
 *     fresh ids on every id-bearing node, so a duplicate can be edited without
 *     mutating its source (which would silently rewrite the original question).
 *
 * A module-level mirror of the last write lets `useItemClipboard` answer
 * "can I paste?" synchronously on first render instead of waiting a round-trip
 * through the async clipboard API on every keystroke.
 */

import * as React from "react";

/** Marker that tags our payload inside an otherwise plain-text clipboard. */
const MARKER = "osler-content-item";
const PREFIX = `${MARKER}:`;

/** Where a copied item came from. Used for labels and paste heuristics. */
export type ItemKind =
  | "question"
  | "passage"
  | "card"
  | "deck"
  | "prompt"
  | "station"
  | "video"
  | "chapter"
  | "emq"
  | "emq-stem"
  | "item";

export interface ClipboardEnvelope {
  kind: ItemKind;
  /** Schema version — bumped if the clone strategy changes. */
  v: 1;
  item: unknown;
}

interface ClipboardMirror {
  envelope: ClipboardEnvelope | null;
}

const mirror: ClipboardMirror = { envelope: null };

/* ────────────────────────────── Ids ────────────────────────────── */

/**
 * Fresh, collision-resistant id with a type prefix.
 *
 * `Date.now()` alone repeats when two items are added inside the same
 * millisecond (holding the Add button, or pasting several items at once), so
 * the last digits are mixed with a per-session counter. Keys stay short and
 * sortable-by-creation, matching the existing `q-123456` convention.
 */
let idSeq = 0;
export function freshId(prefix: string): string {
  idSeq = (idSeq + 1) % 1000;
  return `${prefix}-${String(Date.now()).slice(-6)}${String(idSeq).padStart(2, "0")}`;
}

/** Keys that hold nested objects/arrays which may themselves carry ids. */
const NESTED_KEYS = [
  "questions",
  "passages",
  "prompts",
  "cards",
  "children",
  "rubric",
  "stations",
  "videos",
  "decks",
  "chapters",
  "tables",
  "images",
] as const;

/** Prefix used to mint a replacement id, derived from the original. */
function prefixOf(id: unknown): string {
  if (typeof id !== "string") return "item";
  const m = /^([a-zA-Z][a-zA-Z0-9]*)-/.exec(id);
  return m ? m[1].toLowerCase() : "item";
}

/**
 * Deep-clone `item`, re-stamping every id-bearing node.
 *
 * `idPrefix` forces a specific prefix for the root id (so a duplicated passage
 * gets `p-…` even if the source used a hand-typed id like `case-1`). Nested
 * ids keep the shape of their originals — a question inside a duplicated
 * passage stays `q-…`.
 */
export function reidItem<T>(item: T, idPrefix?: string): T {
  const seen = new WeakMap<object, unknown>();

  const walk = (node: unknown, isRoot: boolean): unknown => {
    if (Array.isArray(node)) return node.map((n) => walk(n, false));
    if (!node || typeof node !== "object") return node;

    // Shared/cyclic references would otherwise recurse forever.
    const cached = seen.get(node as object);
    if (cached !== undefined) return cached;

    const out: Record<string, unknown> = {};
    seen.set(node as object, out);

    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      if (key === "id" && typeof val === "string" && val) {
        out[key] = freshId(isRoot && idPrefix ? idPrefix : prefixOf(val));
        continue;
      }
      if (key === "chapterId" && typeof val === "string" && val) {
        // Chapter *references* must survive a clone — re-pointing them at a
        // brand-new chapter id would orphan the item from its chapter.
        out[key] = val;
        continue;
      }
      if ((NESTED_KEYS as readonly string[]).includes(key)) {
        out[key] = Array.isArray(val) ? val.map((n) => walk(n, false)) : walk(val, false);
        continue;
      }
      // Deep-clone any other plain object/array so the paste never shares a
      // live reference with the source (rubric/patient/hiddenProfile objects,
      // questionIds arrays). IDs inside those subtrees are still re-stamped
      // by the recursive walk; chapterId references are preserved by the
      // branch above.
      if (val && typeof val === "object") {
        out[key] = walk(val, false);
        continue;
      }
      out[key] = val;
    }
    return out;
  };

  return walk(item, true) as T;
}

/* ─────────────────────────── Clipboard I/O ─────────────────────── */

/** True when the payload parses back into a valid envelope. */
function parseEnvelope(text: string): ClipboardEnvelope | null {
  const start = text.indexOf(PREFIX);
  if (start === -1) return null;
  try {
    const parsed = JSON.parse(text.slice(start + PREFIX.length));
    const env = parsed as ClipboardEnvelope;
    if (!env || typeof env !== "object" || !("item" in env) || !("kind" in env)) return null;
    return env;
  } catch {
    return null;
  }
}

/** Serialize an envelope to the plain-text form we put on the clipboard. */
export function serializeItem(kind: ItemKind, item: unknown): string {
  return PREFIX + JSON.stringify({ kind, v: 1, item } satisfies ClipboardEnvelope);
}

/**
 * Write an item to the system clipboard as namespaced plain text.
 *
 * Always mirrors locally first so a follow-up paste works even when the async
 * clipboard write is denied (insecure context, missing permission) — the
 * in-editor duplicate path must never depend on a browser grant.
 */
export async function writeItemClipboard(kind: ItemKind, item: unknown): Promise<boolean> {
  const envelope: ClipboardEnvelope = { kind, v: 1, item };
  mirror.envelope = envelope;
  try {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return false;
    await navigator.clipboard.writeText(serializeItem(kind, item));
    return true;
  } catch {
    return false;
  }
}

/** Read a previously written item, or plain JSON we can still make sense of. */
export async function readItemClipboard(): Promise<ClipboardEnvelope | null> {
  try {
    if (typeof navigator === "undefined" || !navigator.clipboard?.readText) return mirror.envelope;
    const text = await navigator.clipboard.readText();
    if (!text) return mirror.envelope;
    const env = parseEnvelope(text);
    if (env) {
      mirror.envelope = env;
      return env;
    }
  } catch {
    // Permission denied / no clipboard-read support — fall through to mirror.
  }
  return mirror.envelope;
}

/**
 * Best-effort read of whatever the user last copied, for paste-into-list.
 *
 * Accepts two shapes beyond our own envelope so admins can move content
 * between instances (or out of a PDF) without reformatting by hand:
 *   - `[...]` / `{...}` — a bare item object or array of them.
 *   - a `{ questions: [...] }`-style pack fragment — the matching array.
 * `extractItems` owns that widening so every list pastes the same way.
 */
export async function readItemsForPaste(kind: ItemKind): Promise<{ items: unknown[]; fromClipboard: boolean }> {
  const env = await readItemClipboard();
  if (env) {
    const items = env.item == null ? [] : Array.isArray(env.item) ? env.item : [env.item];
    return { items, fromClipboard: env.kind === kind || env.kind === "item" };
  }
  try {
    if (typeof navigator === "undefined" || !navigator.clipboard?.readText) return { items: [], fromClipboard: false };
    const text = await navigator.clipboard.readText();
    if (!text) return { items: [], fromClipboard: false };
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const list = pluckList(parsed);
    return { items: list, fromClipboard: false };
  } catch {
    return { items: [], fromClipboard: false };
  }
}

/** Find the first array-of-objects in a parsed payload that looks like items. */
function pluckList(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) {
    return parsed.filter((x) => x && typeof x === "object" && !Array.isArray(x));
  }
  if (!parsed || typeof parsed !== "object") return [];
  const obj = parsed as Record<string, unknown>;
  for (const key of [...NESTED_KEYS, "items"]) {
    const val = obj[key];
    if (Array.isArray(val) && val.some((x) => x && typeof x === "object")) return val;
  }
  // A single object with any content-ish shape pastes as one item.
  return obj && Object.keys(obj).length ? [obj] : [];
}

/* ────────────────────────── React binding ──────────────────────── */

/** Test hook — clears the module mirror. */
export function __resetItemClipboardMirror(): void {
  mirror.envelope = null;
}

/**
 * Clipboard state for one editor list.
 *
 * `has` starts from the synchronous mirror so a freshly-mounted list shows an
 * enabled Paste immediately; a background probe refreshes it for content
 * copied from another tab or tool.
 */
export function useItemClipboard(kind: ItemKind) {
  const [canPaste, setCanPaste] = React.useState(() => mirror.envelope != null);

  React.useEffect(() => {
    let live = true;
    const probe = async () => {
      try {
        if (typeof navigator === "undefined" || !navigator.clipboard?.readText) return;
        const text = await navigator.clipboard.readText();
        if (!live || !text) return;
        // Accept our envelope AND bare JSON (an item, an array, or a pack
        // fragment) so cross-tool copies enable Paste. The probe used to
        // require the envelope, so valid bare JSON left Paste disabled.
        let ok = parseEnvelope(text) != null;
        if (!ok) {
          try {
            ok = pluckList(JSON.parse(text)).length > 0;
          } catch {
            ok = false;
          }
        }
        setCanPaste(ok || mirror.envelope != null);
      } catch {
        // No read permission — the local mirror already covered our own copies.
      }
    };
    void probe();
    // Cross-tab copies landed after mount with Paste still disabled: the probe
    // ran once and never again. Re-probe on focus.
    window.addEventListener("focus", probe);
    return () => {
      live = false;
      window.removeEventListener("focus", probe);
    };
  }, []);

  const copy = React.useCallback(
    async (item: unknown) => {
      const ok = await writeItemClipboard(kind, item);
      setCanPaste(true);
      return ok;
    },
    [kind],
  );

  const paste = React.useCallback(
    async (idPrefix: string) => {
      const { items, fromClipboard } = await readItemsForPaste(kind);
      if (!items.length) return { items: [] as unknown[], fromClipboard: false };
      const cloned = items.map((raw) => reidItem(raw, idPrefix));
      setCanPaste(true);
      return { items: cloned, fromClipboard };
    },
    [kind],
  );

  return { canPaste, copy, paste };
}
