/**
 * Active note-editor registry: the one place a host surface outside the
 * editor (the scientific calculator's floating widget) can insert text
 * at the cursor of whichever note editor is mounted — the Notes page or
 * the in-QBank notes panel. Editors register on mount and unregister on
 * unmount; the most recently mounted editor wins. No editor mounted
 * means insert is unavailable and callers fall back to copy.
 */

type InsertFn = (text: string) => boolean;

const stack: InsertFn[] = [];
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

export function registerNoteInsert(fn: InsertFn): () => void {
  stack.push(fn);
  emit();
  return () => {
    const i = stack.indexOf(fn);
    if (i >= 0) stack.splice(i, 1);
    emit();
  };
}

export function canInsertIntoNote(): boolean {
  return stack.length > 0;
}

export function insertIntoNote(text: string): boolean {
  const fn = stack[stack.length - 1];
  if (!fn) return false;
  try {
    return fn(text);
  } catch {
    return false;
  }
}

export function subscribeNoteInsert(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
