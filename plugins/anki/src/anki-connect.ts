import type { AnkiModelDef, AnkiNote } from "@plugins/anki/src/api";

/**
 * Browser -> AnkiConnect on the student's own device (127.0.0.1:8765).
 * Deck names never leave the device. Nothing is queued on Osler's server:
 * if Anki is closed the student either opens it and retries, or downloads
 * an .apkg instead.
 */
export const ANKI_CONNECT_URL = "http://127.0.0.1:8765";

export class AnkiConnectError extends Error {
  constructor(message: string, public readonly unreachable = false) {
    super(message);
  }
}

export async function ankiInvoke<T = any>(
  action: string,
  params: Record<string, unknown> = {},
  timeoutMs = 8000,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  let payload: { result?: T; error?: unknown } | null;
  try {
    response = await fetch(ANKI_CONNECT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, version: 6, params }),
      signal: controller.signal,
    });
    // Read the body inside the same deadline: clearing the timer when the
    // headers arrive let a stalled body hang the export forever.
    payload = await response.json().catch(() => null) as { result?: T; error?: unknown } | null;
  } catch {
    throw new AnkiConnectError("AnkiConnect is not responding. Open Anki Desktop and try again.", true);
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok || !payload || payload.error) {
    const detail = typeof payload?.error === "string" && payload.error
      ? payload.error
      : `AnkiConnect answered ${response.status}`;
    throw new AnkiConnectError(detail);
  }
  return payload.result as T;
}

export async function testAnkiConnect(): Promise<{ version: number; decks: string[] }> {
  // requestPermission makes AnkiConnect show its origin prompt on first use;
  // the student allows this exact Osler origin, never a wildcard.
  await ankiInvoke("requestPermission").catch(() => undefined);
  const version = await ankiInvoke<number>("version");
  const decks = await ankiInvoke<string[]>("deckNames");
  return { version, decks: Array.isArray(decks) ? decks : [] };
}

const MODEL_NAMES: Record<AnkiNote["model"], string> = {
  mcq: "Osler MCQ",
  written: "Osler Written",
  basic: "Osler Basic",
  cloze: "Osler Cloze",
};
const MODEL_FIELDS: Record<AnkiNote["model"], string[]> = {
  mcq: ["Question", "Choices", "CorrectIndexes", "Answer", "Explanation", "Images", "Source", "PersonalNotes", "OslerIdentity", "OslerHash"],
  written: ["Question", "ModelAnswer", "Explanation", "Images", "Source", "PersonalNotes", "OslerIdentity", "OslerHash"],
  basic: ["Front", "Back"],
  cloze: ["Text", "Extra"],
};

export async function ensureAnkiModels(models: { mcq: AnkiModelDef; written: AnkiModelDef }): Promise<void> {
  const existingResult = await ankiInvoke<string[]>("modelNames");
  const existing = Array.isArray(existingResult) ? existingResult : [];
  const defs: Array<{ name: string; fields: string[]; css: string; templates: Array<{ name: string; qfmt: string; afmt: string }>; isCloze?: boolean }> = [
    { name: models.mcq.name, fields: models.mcq.fields, css: models.mcq.css, templates: models.mcq.templates },
    { name: models.written.name, fields: models.written.fields, css: models.written.css, templates: models.written.templates },
    {
      name: "Osler Basic", fields: MODEL_FIELDS.basic, css: models.mcq.css,
      templates: [{ name: "Card 1", qfmt: "{{Front}}", afmt: '{{FrontSide}}\n\n<hr id="answer">\n\n{{Back}}' }],
    },
    {
      name: "Osler Cloze", fields: MODEL_FIELDS.cloze, css: models.mcq.css, isCloze: true,
      templates: [{ name: "Cloze", qfmt: "{{cloze:Text}}", afmt: "{{cloze:Text}}<br>\n{{Extra}}" }],
    },
  ];
  for (const def of defs) {
    if (existing.includes(def.name)) {
      const fieldsResult = await ankiInvoke<string[]>("modelFieldNames", { modelName: def.name });
      const fields = Array.isArray(fieldsResult) ? fieldsResult : [];
      const same = fields.length === def.fields.length && fields.every((f, i) => f === def.fields[i]);
      if (!same) {
        // Never overwrite a note type the student may have edited.
        throw new AnkiConnectError(
          `The "${def.name}" note type in Anki has different fields than Osler expects. Rename or fix it in Anki, then try again.`,
        );
      }
      // Fields alone do not prove the note type is Osler's: a shared
      // deck can plant an "Osler MCQ" type with the same fields and a
      // card template carrying script, which would then render (and
      // could exfiltrate) every exported paid card. Verify templates
      // and styling too, and refuse — never overwrite — on any drift.
      const normalize = (value: unknown) =>
        typeof value === "string" ? value.replace(/\r\n/g, "\n").trim() : "";
      const templatesResult = await ankiInvoke<Record<string, { Front?: unknown; Back?: unknown }>>(
        "modelTemplates", { modelName: def.name },
      );
      const actualTemplates = templatesResult && typeof templatesResult === "object"
        ? Object.entries(templatesResult)
        : [];
      const templatesSame = actualTemplates.length === def.templates.length
        && def.templates.every((t) => {
          const actual = actualTemplates.find(([name]) => name === t.name)?.[1];
          return !!actual
            && normalize(actual.Front) === normalize(t.qfmt)
            && normalize(actual.Back) === normalize(t.afmt);
        });
      const stylingResult = await ankiInvoke<{ css?: unknown }>(
        "modelStyling", { modelName: def.name },
      );
      const cssSame = normalize(stylingResult?.css) === normalize(def.css);
      if (!templatesSame || !cssSame) {
        throw new AnkiConnectError(
          `The "${def.name}" note type in Anki has different card templates than Osler expects. Rename or fix it in Anki, then try again.`,
        );
      }
      continue;
    }
    await ankiInvoke("createModel", {
      modelName: def.name,
      inOrderFields: def.fields,
      css: def.css,
      isCloze: def.isCloze === true,
      cardTemplates: def.templates.map((t) => ({ Name: t.name, Front: t.qfmt, Back: t.afmt })),
    });
  }
}

function escapeSearch(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export interface ExistingNote {
  noteId: number;
  modelName: string;
  fields: Record<string, string>;
  tags: string[];
  cards: number[];
}

/** Find existing Osler notes by stable identity (field for MCQ/Written,
 * identity tag for Basic/Cloze). Used for update/copy/skip and to make a
 * retry after a lost response idempotent instead of duplicating. */
export async function findExistingNotes(
  identities: Array<{ identity: string; model: string }>,
): Promise<Map<string, ExistingNote[]>> {
  const out = new Map<string, ExistingNote[]>();
  for (const item of identities) {
    let query: string;
    if (item.model === "mcq" || item.model === "written") {
      query = `OslerIdentity:"${escapeSearch(item.identity)}"`;
    } else {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(item.identity));
      const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
      query = `tag:osler-id-${hash.slice(0, 24)}`;
    }
    // Fail closed: reading a lookup error as "not in Anki yet" turns an
    // update/skip export into duplicates. The dialog's preview load may
    // hide the existing count on error, but the export itself must stop.
    const idsResult = await ankiInvoke<number[]>("findNotes", { query });
    const ids = Array.isArray(idsResult) ? idsResult.filter((id) => Number.isFinite(Number(id))) : [];
    if (!ids.length) { out.set(item.identity, []); continue; }
    const infosResult = await ankiInvoke<any[]>("notesInfo", { notes: ids.slice(0, 20) });
    const infos = Array.isArray(infosResult) ? infosResult : [];
    out.set(item.identity, infos.map((info) => ({
      noteId: Number(info.noteId),
      modelName: String(info.modelName ?? ""),
      fields: Object.fromEntries(
        Object.entries(info.fields ?? {}).map(([name, field]: [string, any]) => [name, String(field?.value ?? "")]),
      ),
      tags: Array.isArray(info.tags) ? info.tags.map(String) : [],
      cards: Array.isArray(info.cards) ? info.cards.map(Number) : [],
    })));
  }
  return out;
}

function base64FromBuffer(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export interface AnkiOutcome {
  identity: string;
  outcome: "created" | "copy" | "updated" | "skipped" | "failed";
  error?: string;
}

export async function exportNotesToAnkiConnect(input: {
  notes: AnkiNote[];
  models: { mcq: AnkiModelDef; written: AnkiModelDef };
  deckForNote: (note: AnkiNote) => string;
  policy: "update" | "copy" | "skip";
  fetchMedia: (filename: string) => Promise<Blob>;
  onProgress?: (done: number, total: number) => void;
}): Promise<AnkiOutcome[]> {
  await ensureAnkiModels(input.models);
  const existing = input.policy === "copy"
    ? new Map<string, ExistingNote[]>()
    : await findExistingNotes(input.notes.map((n) => ({ identity: n.identity, model: n.model })));
  const decks = new Set(input.notes.map((n) => input.deckForNote(n)));
  for (const deck of decks) await ankiInvoke("createDeck", { deck });

  const storedMedia = new Set<string>();
  const outcomes: AnkiOutcome[] = [];
  let done = 0;
  for (const note of input.notes) {
    try {
      for (const media of note.media) {
        if (storedMedia.has(media.filename)) continue;
        const blob = await input.fetchMedia(media.filename);
        await ankiInvoke("storeMediaFile", {
          filename: media.filename,
          data: base64FromBuffer(await blob.arrayBuffer()),
        }, 30_000);
        // Only remember it once AnkiConnect has it. Marking it first made
        // every later note sharing the file skip the retry and export a
        // reference to media that was never stored.
        storedMedia.add(media.filename);
      }
      const deckName = input.deckForNote(note);
      const modelName = MODEL_NAMES[note.model];
      const fieldNames = MODEL_FIELDS[note.model];
      const fields = Object.fromEntries(fieldNames.map((name, i) => [name, note.fields[i] ?? ""]));
      const found = existing.get(note.identity) ?? [];
      if (found.length && input.policy === "skip") {
        outcomes.push({ identity: note.identity, outcome: "skipped" });
      } else if (found.length && input.policy === "update") {
        const target = found[0];
        if (target.modelName !== modelName) {
          throw new AnkiConnectError(
            `The existing note for this card uses the "${target.modelName || "unknown"}" note type, not "${modelName}". Rename or fix it in Anki, then try again.`,
          );
        }
        // Preserve the student's own notes field and tags; only Osler
        // fields are refreshed, scheduling is untouched. Tag/deck errors
        // fail this note so a retry can finish the update instead of the
        // export reporting a clean update that only half landed.
        if ("PersonalNotes" in fields) fields.PersonalNotes = target.fields.PersonalNotes ?? "";
        await ankiInvoke("updateNoteFields", { note: { id: target.noteId, fields } });
        if (note.tags.length) {
          await ankiInvoke("addTags", { notes: [target.noteId], tags: note.tags.join(" ") });
        }
        if (target.cards.length) {
          await ankiInvoke("changeDeck", { cards: target.cards, deck: deckName });
        }
        outcomes.push({ identity: note.identity, outcome: "updated" });
      } else {
        await ankiInvoke("addNote", {
          note: {
            deckName,
            modelName,
            fields,
            tags: note.tags,
            options: { allowDuplicate: true, duplicateScope: "deck" },
          },
        });
        outcomes.push({ identity: note.identity, outcome: input.policy === "copy" ? "copy" : "created" });
      }
    } catch (error) {
      outcomes.push({
        identity: note.identity,
        outcome: "failed",
        error: error instanceof Error ? error.message : "AnkiConnect failed",
      });
    }
    done += 1;
    input.onProgress?.(done, input.notes.length);
  }
  return outcomes;
}
