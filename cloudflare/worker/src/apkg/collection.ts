/**
 * Anki collection assembly: turns exported notes into a legacy `.apkg`
 * (schema-11 `collection.anki2` + `media` map + numeric media blobs), the
 * format every current Anki client imports. Note GUIDs are deterministic
 * hashes of the source card identity, so re-exporting the same deck updates
 * notes in place in Anki instead of duplicating them.
 */
import { buildSqliteDatabase, type SqlIndex, type SqlTable, type SqlValue } from "./sqlite-writer";
import { buildZipParts } from "./zip-writer";

export interface ApkgNote {
  /** Stable source identity (pack path + card id) the GUID is derived from. */
  guidSeed: string;
  deckName: string;
  type: "basic" | "cloze";
  fields: [string, string];
  tags: string[];
  /** Cloze ordinals (0-based); ignored for basic notes. */
  clozeOrds?: number[];
}

export interface ApkgMedia {
  filename: string;
  data: Uint8Array;
}

const BASIC_MODEL_ID = 1720000000001;
const CLOZE_MODEL_ID = 1720000000002;

const MODEL_CSS = `.card { font-family: sans-serif; font-size: 20px; text-align: center; color: black; background-color: white; }
.card[dir="rtl"] { direction: rtl; }
img { max-width: 100%; }`;

function model(id: number, name: string, type: number, fields: string[], templates: Array<{ name: string; qfmt: string; afmt: string }>) {
  return {
    id,
    name,
    type,
    mod: 1720000000,
    usn: -1,
    sortf: 0,
    did: null,
    tmpls: templates.map((t, ord) => ({ name: t.name, ord, qfmt: t.qfmt, afmt: t.afmt, bqfmt: "", bafmt: "", did: null })),
    flds: fields.map((fieldName, ord) => ({ name: fieldName, ord, sticky: false, rtl: false, font: "sans-serif", size: 20, media: [] })),
    css: MODEL_CSS,
    latexPre: "\\documentclass[12pt]{article}\n\\special{papersize=3in,5in}\n\\usepackage[utf8]{inputenc}\n\\usepackage{amssymb,amsmath}\n\\pagestyle{empty}\n\\setlength{\\parindent}{0in}\n\\begin{document}\n",
    latexPost: "\\end{document}",
    latexsvg: false,
    req: type === 1 ? [[0, "all", [0]]] : [[0, "all", [0]]],
    vers: [],
    tags: [],
  };
}

function deckConfig() {
  return {
    1: {
      id: 1,
      mod: 0,
      name: "Default",
      usn: 0,
      maxTaken: 60,
      autoplay: true,
      timer: 0,
      replayq: true,
      new: { bury: true, delays: [1, 10], initialFactor: 2500, ints: [1, 4, 7], order: 1, perDay: 20, separate: true },
      rev: { bury: true, ease4: 1.3, fuzz: 0.05, ivlFct: 1, maxIvl: 36500, perDay: 200, hardFactor: 1.2 },
      lapse: { delays: [10], leechAction: 0, leechFails: 8, minInt: 1, mult: 0 },
      dyn: false,
    },
  };
}

async function hashBytes(text: string, algorithm: "SHA-1" | "SHA-256"): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest(algorithm, new TextEncoder().encode(text));
  return new Uint8Array(digest);
}

const BASE62 = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

async function guidFor(seed: string): Promise<string> {
  const bytes = await hashBytes(`osler-apkg:${seed}`, "SHA-256");
  let value = 0n;
  for (let i = 0; i < 8; i++) value = (value << 8n) | BigInt(bytes[i]);
  let guid = "";
  while (value > 0n) {
    guid = BASE62[Number(value % 62n)] + guid;
    value /= 62n;
  }
  return guid.padStart(10, "0").slice(0, 10);
}

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

async function checksum(firstField: string): Promise<number> {
  const bytes = await hashBytes(stripHtml(firstField), "SHA-1");
  return new DataView(bytes.buffer).getUint32(0);
}

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function deckIdFor(name: string): number {
  return 1720000000000 + (fnv1a(name) % 1_000_000_000);
}

function sanitizeTag(tag: string): string {
  return tag.trim().replace(/\s+/g, "-").replace(/["\u0000-\u001f]/g, "");
}

export async function buildApkg(input: {
  notes: ApkgNote[];
  media: ApkgMedia[];
  nowMs: number;
}): Promise<{ parts: Uint8Array[]; bytes: number; cardCount: number }> {
  const nowSec = Math.floor(input.nowMs / 1000);

  // Decks, including every parent of a `::` hierarchy.
  const deckNames = new Set<string>();
  for (const note of input.notes) {
    const parts = note.deckName.split("::").filter(Boolean);
    for (let i = 1; i <= parts.length; i++) deckNames.add(parts.slice(0, i).join("::"));
  }
  const decks: Record<string, unknown> = {
    1: { id: 1, name: "Default", mod: nowSec, usn: -1, collapsed: false, browserCollapsed: false, desc: "", dyn: 0, conf: 1, extendNew: 0, extendRev: 0 },
  };
  const deckIds = new Map<string, number>();
  for (const name of [...deckNames].sort()) {
    const id = deckIdFor(name);
    deckIds.set(name, id);
    decks[String(id)] = { id, name, mod: nowSec, usn: -1, collapsed: false, browserCollapsed: false, desc: "", dyn: 0, conf: 1, extendNew: 0, extendRev: 0 };
  }

  const models = {
    [BASIC_MODEL_ID]: model(BASIC_MODEL_ID, "Osler Basic", 0, ["Front", "Back"], [
      { name: "Card 1", qfmt: "{{Front}}", afmt: '{{FrontSide}}\n\n<hr id="answer">\n\n{{Back}}' },
    ]),
    [CLOZE_MODEL_ID]: model(CLOZE_MODEL_ID, "Osler Cloze", 1, ["Text", "Extra"], [
      { name: "Cloze", qfmt: "{{cloze:Text}}", afmt: "{{cloze:Text}}<br>\n{{Extra}}" },
    ]),
  };
  const conf = {
    nextPos: input.notes.length + 1,
    estTimes: true,
    activeDecks: [1],
    sortType: "noteFld",
    timeLim: 0,
    sortBackwards: false,
    addToCur: true,
    curDeck: 1,
    newBury: true,
    newSpread: 0,
    dueCounts: true,
    curModel: String(BASIC_MODEL_ID),
    collapseTime: 1200,
  };

  const noteRows: SqlTable["rows"] = [];
  const cardRows: SqlTable["rows"] = [];
  let cardPosition = 0;
  for (let i = 0; i < input.notes.length; i++) {
    const note = input.notes[i];
    const noteId = input.nowMs + i * 2;
    const fields = note.fields.map((f) => f.replace(/\u001f/g, " "));
    const tags = [...new Set(note.tags.map(sanitizeTag).filter(Boolean))];
    noteRows.push({
      rowid: noteId,
      values: [
        null,
        await guidFor(note.guidSeed),
        note.type === "cloze" ? CLOZE_MODEL_ID : BASIC_MODEL_ID,
        nowSec,
        -1,
        tags.length ? ` ${tags.join(" ")} ` : "",
        fields.join("\u001f"),
        stripHtml(fields[0]),
        await checksum(fields[0]),
        0,
        "",
      ],
    });
    const ords = note.type === "cloze" && note.clozeOrds?.length ? [...new Set(note.clozeOrds)].sort((a, b) => a - b) : [0];
    for (const ord of ords) {
      cardPosition += 1;
      cardRows.push({
        rowid: input.nowMs + input.notes.length * 2 + cardPosition,
        values: [
          null, noteId, deckIds.get(note.deckName) ?? 1, ord, nowSec, -1,
          0, 0, cardPosition, 0, 0, 0, 0, 0, 0, 0, 0, "",
        ],
      });
    }
  }

  const tables: SqlTable[] = [
    {
      name: "col",
      sql: "CREATE TABLE col (id integer primary key, crt integer not null, mod integer not null, scm integer not null, ver integer not null, dty integer not null, usn integer not null, ls integer not null, conf text not null, models text not null, decks text not null, dconf text not null, tags text not null)",
      rows: [{
        rowid: 1,
        values: [null, nowSec, input.nowMs, input.nowMs, 11, 0, 0, 0, JSON.stringify(conf), JSON.stringify(models), JSON.stringify(decks), JSON.stringify(deckConfig()), "{}"],
      }],
    },
    {
      name: "notes",
      sql: "CREATE TABLE notes (id integer primary key, guid text not null, mid integer not null, mod integer not null, usn integer not null, tags text not null, flds text not null, sfld integer not null, csum integer not null, flags integer not null, data text not null)",
      rows: noteRows,
    },
    {
      name: "cards",
      sql: "CREATE TABLE cards (id integer primary key, nid integer not null, did integer not null, ord integer not null, mod integer not null, usn integer not null, type integer not null, queue integer not null, due integer not null, ivl integer not null, factor integer not null, reps integer not null, lapses integer not null, left integer not null, odue integer not null, odid integer not null, flags integer not null, data text not null)",
      rows: cardRows,
    },
    {
      name: "revlog",
      sql: "CREATE TABLE revlog (id integer primary key, cid integer not null, usn integer not null, ease integer not null, ivl integer not null, lastIvl integer not null, factor integer not null, time integer not null, type integer not null)",
      rows: [],
    },
    {
      name: "graves",
      sql: "CREATE TABLE graves (usn integer not null, oid integer not null, type integer not null)",
      rows: [],
    },
  ];

  const indexEntries = (rows: SqlTable["rows"], columns: number[]) =>
    rows.map((row) => ({
      key: columns.map((c) => (c === 0 ? row.rowid : (row.values[c] as SqlValue))),
      rowid: row.rowid,
    }));
  // Column positions in `values` (the rowid column itself is stored as NULL):
  // notes: guid1 mid2 mod3 usn4 tags5 flds6 sfld7 csum8; cards: nid1 did2
  // ord3 mod4 usn5 type6 queue7 due8.
  const indexes: SqlIndex[] = [
    { name: "ix_notes_usn", table: "notes", sql: "CREATE INDEX ix_notes_usn on notes (usn)", entries: indexEntries(noteRows, [4]) },
    { name: "ix_cards_usn", table: "cards", sql: "CREATE INDEX ix_cards_usn on cards (usn)", entries: indexEntries(cardRows, [5]) },
    { name: "ix_revlog_usn", table: "revlog", sql: "CREATE INDEX ix_revlog_usn on revlog (usn)", entries: [] },
    { name: "ix_cards_nid", table: "cards", sql: "CREATE INDEX ix_cards_nid on cards (nid)", entries: indexEntries(cardRows, [1]) },
    { name: "ix_cards_sched", table: "cards", sql: "CREATE INDEX ix_cards_sched on cards (did, queue, due)", entries: indexEntries(cardRows, [2, 7, 8]) },
    { name: "ix_revlog_cid", table: "revlog", sql: "CREATE INDEX ix_revlog_cid on revlog (cid)", entries: [] },
    { name: "ix_notes_csum", table: "notes", sql: "CREATE INDEX ix_notes_csum on notes (csum)", entries: indexEntries(noteRows, [8]) },
  ];

  const collection = buildSqliteDatabase(tables, indexes);
  const mediaMap: Record<string, string> = {};
  input.media.forEach((item, i) => {
    mediaMap[String(i)] = item.filename;
  });
  const zip = buildZipParts(
    [
      { name: "collection.anki2", data: collection },
      { name: "media", data: new TextEncoder().encode(JSON.stringify(mediaMap)) },
      ...input.media.map((item, i) => ({ name: String(i), data: item.data })),
    ],
    input.nowMs,
  );
  return { ...zip, cardCount: cardRows.length };
}
