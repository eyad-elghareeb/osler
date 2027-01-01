/**
 * Taking a bundle file from an admin's hand into backfill questions.
 *
 * The file as it comes, in whichever of these shapes it arrives:
 *
 * - a zipped resource bundle: `manifest.json` plus the SQLite database the
 *   manifest names (`primaryDb`), at any folder depth, media counted;
 * - the bare database (`.db` / `.sqlite`), optionally beside its
 *   `manifest.json`;
 * - a JSON export in the bundle's own table shape
 *   (`{ manifest, questions, answers, meta, subjects, systems }` - the
 *   rows of the same tables);
 * - plain questions JSON (`{ label, questions: [{ stem, options,
 *   correct, ... }] }` or a bare array), for compatible data that never
 *   was a bundle.
 *
 * Everything maps through the same `readBundle` the CLI importer uses, so
 * the zero-is-absent rule, the corrAns resolution and the refusal list are
 * one implementation. What this module adds is the file handling and the
 * limits: sizes and row counts are capped before anything is parsed, and a
 * malformed file is refused with a code the screen can translate, never
 * half-read.
 *
 * Media is counted and reported, not copied: a bank question has no media
 * slot yet (the CLI importer has the same limit), and the screen says so
 * when a bundle carries media instead of dropping it silently.
 */

import { readBundle, type BundleManifest, type BundleRows } from "./bundle";
import { readSqliteTables, SqliteReadError, type SqliteValue } from "./sqlite";
import type { SourceQuestion } from "../../../../cloudflare/worker/src/question-bank-backfill";
import { inflateZipEntryCapped, parseZipCentralDirectory } from "@plugins/_host/local-package";

export const BUNDLE_FILE_LIMITS = {
  /** One uploaded file (zip, database or JSON). */
  maxFileBytes: 64 * 1024 * 1024,
  /** Everything selected together. */
  maxTotalBytes: 96 * 1024 * 1024,
  /** The database inside a zip, uncompressed. */
  maxDbBytes: 128 * 1024 * 1024,
  maxZipEntries: 5_000,
  /** manifest.json inside a zip, uncompressed — it names the database
   *  and the source; anything bigger is not a manifest. */
  maxManifestBytes: 1024 * 1024,
  maxQuestions: 20_000,
  maxAnswers: 120_000,
} as const;

export type BundleFileFormat = "bundle-zip" | "bundle-db" | "bundle-json" | "questions-json";

export class BundleFileError extends Error {
  readonly code:
    | "no_file" | "too_large" | "not_sqlite" | "truncated" | "unsupported" | "corrupt"
    | "too_many_rows" | "no_database" | "missing_tables" | "invalid_manifest"
    | "invalid_json" | "unknown_json" | "too_many_questions";
  constructor(code: BundleFileError["code"], message: string) {
    super(message);
    this.name = "BundleFileError";
    this.code = code;
  }
}

export interface BundleFileInput {
  name: string;
  bytes: Uint8Array;
}

export interface ParsedBundleFile {
  format: BundleFileFormat;
  /** The source identity questions are filed under (resourceId, or the label). */
  label: string;
  platform: string;
  fileName: string;
  questions: SourceQuestion[];
  refused: { id: string; reason: string }[];
  counts: { inFile: number; mapped: number; refused: number; answers: number; media: number };
  absent: { passRate: boolean; perChoiceUptake: boolean; groupedQuestions: boolean } | null;
  source: { resourceId: string; displayName: string; publisher: string; version: string } | null;
}

const BUNDLE_TABLES = ["Questions", "Answers", "QuestionMeta", "Subjects", "Systems"];

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function stemOf(name: string): string {
  return baseName(name).replace(/\.[^.]+$/, "");
}

function asRows(rows: Record<string, SqliteValue>[]): Record<string, unknown>[] {
  // Bigints and blobs do not belong in question rows; a blob column reads
  // as absent rather than crashing the mapper on a value it never uses.
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => [
        key,
        typeof value === "bigint" ? Number(value) : value instanceof Uint8Array ? null : value,
      ]),
    ),
  );
}

function fromBundleRows(
  format: BundleFileFormat,
  fileName: string,
  manifest: BundleManifest,
  rows: BundleRows,
  media: number,
): ParsedBundleFile {
  if (rows.questions.length > BUNDLE_FILE_LIMITS.maxQuestions) {
    throw new BundleFileError("too_many_questions", `${rows.questions.length} questions is over the ${BUNDLE_FILE_LIMITS.maxQuestions} limit`);
  }
  if (rows.answers.length > BUNDLE_FILE_LIMITS.maxAnswers) {
    throw new BundleFileError("too_many_rows", `${rows.answers.length} answers is over the ${BUNDLE_FILE_LIMITS.maxAnswers} limit`);
  }
  const result = readBundle(manifest, rows);
  return {
    format,
    label: result.source.resourceId || stemOf(fileName),
    platform: result.source.publisher || "bundle",
    fileName,
    questions: result.questions,
    refused: result.refused,
    counts: {
      inFile: rows.questions.length,
      mapped: result.questions.length,
      refused: result.refused.length,
      answers: rows.answers.length,
      media,
    },
    absent: result.absent,
    source: result.source,
  };
}

function rowsFromDatabase(bytes: Uint8Array): BundleRows {
  let tables;
  try {
    tables = readSqliteTables(bytes, BUNDLE_TABLES, { maxRowsPerTable: BUNDLE_FILE_LIMITS.maxAnswers });
  } catch (err) {
    if (err instanceof SqliteReadError) throw new BundleFileError(err.code, err.message);
    throw err;
  }
  const questions = tables.get("Questions");
  const answers = tables.get("Answers");
  if (!questions || !answers) {
    const missing = [!questions && "Questions", !answers && "Answers"].filter(Boolean).join(" and ");
    throw new BundleFileError("missing_tables", `the database has no ${missing} table - it is not a bundle database`);
  }
  return {
    questions: asRows(questions.rows) as unknown as BundleRows["questions"],
    answers: asRows(answers.rows) as unknown as BundleRows["answers"],
    meta: asRows(tables.get("QuestionMeta")?.rows ?? []) as unknown as BundleRows["meta"],
    subjects: asRows(tables.get("Subjects")?.rows ?? []) as unknown as BundleRows["subjects"],
    systems: asRows(tables.get("Systems")?.rows ?? []) as unknown as BundleRows["systems"],
  };
}

function parseManifest(text: string): BundleManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BundleFileError("invalid_manifest", "manifest.json is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BundleFileError("invalid_manifest", "manifest.json is not an object");
  }
  return parsed as BundleManifest;
}

async function fromZip(file: BundleFileInput): Promise<ParsedBundleFile> {
  // Central directory first, capped inflate second. Declared sizes are
  // attacker-controlled: budgeting on them alone let an archive declare
  // a small database and inflate to gigabytes in the admin's tab
  // (JSZip's async() inflates whole entries before a check can run).
  // Every entry read here inflates under a cap equal to its own
  // declaration, so actual output past the declaration aborts
  // mid-stream and the inflated size must match exactly.
  const entries = parseZipCentralDirectory(file.bytes);
  if (!entries) throw new BundleFileError("corrupt", "the zip could not be opened");
  const files = entries.filter((entry) => !entry.path.endsWith("/"));
  if (files.length > BUNDLE_FILE_LIMITS.maxZipEntries) {
    throw new BundleFileError("too_large", `the zip holds ${files.length} files, over the ${BUNDLE_FILE_LIMITS.maxZipEntries} limit`);
  }
  const seenPaths = new Set<string>();
  let uncompressed = 0;
  for (const entry of files) {
    if (seenPaths.has(entry.path)) {
      throw new BundleFileError("corrupt", "the zip holds duplicate entries");
    }
    seenPaths.add(entry.path);
    uncompressed += entry.uncompressed;
  }
  if (uncompressed > BUNDLE_FILE_LIMITS.maxDbBytes + BUNDLE_FILE_LIMITS.maxFileBytes) {
    throw new BundleFileError("too_large", "the zip unpacks to more than the import limit");
  }

  const shallowest = (matches: typeof files) =>
    matches.sort((a, b) => a.path.split("/").length - b.path.split("/").length || a.path.length - b.path.length)[0];
  const inflate = async (entry: (typeof files)[number]): Promise<Uint8Array> => {
    try {
      return await inflateZipEntryCapped(file.bytes, entry, entry.uncompressed);
    } catch {
      throw new BundleFileError("corrupt", "the zip entry does not inflate to its declared size");
    }
  };
  const manifestEntry = shallowest(files.filter((entry) => baseName(entry.path).toLowerCase() === "manifest.json"));
  let manifest: BundleManifest = {};
  if (manifestEntry) {
    if (manifestEntry.uncompressed > BUNDLE_FILE_LIMITS.maxManifestBytes) {
      throw new BundleFileError("invalid_manifest", "manifest.json is over the import limit");
    }
    manifest = parseManifest(new TextDecoder().decode(await inflate(manifestEntry)));
  }
  const wantedDb = manifest.primaryDb ? baseName(manifest.primaryDb).toLowerCase() : null;
  const dbEntry =
    shallowest(files.filter((entry) => wantedDb && baseName(entry.path).toLowerCase() === wantedDb)) ??
    shallowest(files.filter((entry) => /\.(db|sqlite|sqlite3)$/i.test(entry.path)));
  if (!dbEntry) {
    throw new BundleFileError("no_database", "the zip holds no bundle database (.db) - a bundle is manifest.json plus its database");
  }
  if (dbEntry.uncompressed > BUNDLE_FILE_LIMITS.maxDbBytes) {
    throw new BundleFileError("too_large", "the bundle database is over the import limit");
  }
  const media = files.filter((entry) => /(^|\/)media\//i.test(entry.path)).length;
  const dbBytes = await inflate(dbEntry);
  if (dbBytes.byteLength > BUNDLE_FILE_LIMITS.maxDbBytes) {
    throw new BundleFileError("too_large", "the bundle database is over the import limit");
  }
  const effectiveManifest: BundleManifest = manifest.resourceId
    ? manifest
    : { ...manifest, resourceId: stemOf(dbEntry.path) };
  return fromBundleRows("bundle-zip", file.name, effectiveManifest, rowsFromDatabase(dbBytes), media);
}

function fromJson(file: BundleFileInput): ParsedBundleFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(file.bytes));
  } catch {
    throw new BundleFileError("invalid_json", "the file is not valid JSON");
  }
  const root = (Array.isArray(parsed) ? { questions: parsed } : parsed) as Record<string, unknown> | null;
  if (!root || typeof root !== "object" || !Array.isArray(root.questions)) {
    throw new BundleFileError("unknown_json", "the JSON holds no questions array");
  }
  const questions = root.questions as Record<string, unknown>[];
  // The bundle's own table shape: Questions rows carry `question`/`corrAns`,
  // and the Answers table rides beside them.
  const looksLikeBundleRows =
    Array.isArray(root.answers) ||
    questions.some((q) => q && typeof q === "object" && ("corrAns" in q || "question" in q));
  if (looksLikeBundleRows) {
    const manifest = (root.manifest && typeof root.manifest === "object" ? root.manifest : {}) as BundleManifest;
    const rows: BundleRows = {
      questions: questions as unknown as BundleRows["questions"],
      answers: (Array.isArray(root.answers) ? root.answers : []) as unknown as BundleRows["answers"],
      meta: (Array.isArray(root.meta) ? root.meta : []) as unknown as BundleRows["meta"],
      subjects: (Array.isArray(root.subjects) ? root.subjects : []) as unknown as BundleRows["subjects"],
      systems: (Array.isArray(root.systems) ? root.systems : []) as unknown as BundleRows["systems"],
    };
    return fromBundleRows(
      "bundle-json",
      file.name,
      manifest.resourceId ? manifest : { ...manifest, resourceId: stemOf(file.name) },
      rows,
      0,
    );
  }
  if (questions.length > BUNDLE_FILE_LIMITS.maxQuestions) {
    throw new BundleFileError("too_many_questions", `${questions.length} questions is over the ${BUNDLE_FILE_LIMITS.maxQuestions} limit`);
  }
  const label = typeof root.label === "string" && root.label.trim() ? root.label.trim() : stemOf(file.name);
  return {
    format: "questions-json",
    label,
    platform: typeof root.platform === "string" && root.platform.trim() ? root.platform.trim() : "file",
    fileName: file.name,
    questions: questions as unknown as SourceQuestion[],
    refused: [],
    counts: { inFile: questions.length, mapped: questions.length, refused: 0, answers: 0, media: 0 },
    absent: null,
    source: null,
  };
}

/**
 * Parse what the admin selected. One zip, one database (with or without
 * its manifest beside it), or one JSON file.
 */
export async function parseBundleFiles(files: BundleFileInput[]): Promise<ParsedBundleFile> {
  if (!files.length) throw new BundleFileError("no_file", "no file was selected");
  let total = 0;
  for (const file of files) {
    if (file.bytes.length > BUNDLE_FILE_LIMITS.maxFileBytes) {
      throw new BundleFileError("too_large", `${file.name} is over the ${Math.round(BUNDLE_FILE_LIMITS.maxFileBytes / 1024 / 1024)}MB limit`);
    }
    total += file.bytes.length;
  }
  if (total > BUNDLE_FILE_LIMITS.maxTotalBytes) {
    throw new BundleFileError("too_large", "the selected files together are over the import limit");
  }

  const zip = files.find((f) => /\.zip$/i.test(f.name));
  if (zip) return fromZip(zip);

  const db = files.find((f) => /\.(db|sqlite|sqlite3)$/i.test(f.name));
  if (db) {
    const manifestFile = files.find((f) => baseName(f.name).toLowerCase() === "manifest.json");
    const manifest = manifestFile
      ? parseManifest(new TextDecoder().decode(manifestFile.bytes))
      : { resourceId: stemOf(db.name) };
    return fromBundleRows(
      "bundle-db",
      db.name,
      manifest.resourceId ? manifest : { ...manifest, resourceId: stemOf(db.name) },
      rowsFromDatabase(db.bytes),
      0,
    );
  }

  const json = files.find((f) => /\.json$/i.test(f.name));
  if (json && baseName(json.name).toLowerCase() !== "manifest.json") return fromJson(json);

  throw new BundleFileError(
    "no_database",
    "no bundle database was selected - pick the bundle zip, its .db file, or a questions JSON",
  );
}

/** A tiny compatible file an admin can download, edit and re-upload. */
export const SAMPLE_BUNDLE_JSON = JSON.stringify(
  {
    manifest: { resourceId: "my_bank", displayName: "My Bank", publisher: "Me", version: "1", primaryDb: "my_bank.db" },
    questions: [
      { id: 1, question: "Which enzyme is inhibited by aspirin?", explanation: "COX-1 and COX-2.", corrAns: 2, subId: 1, pplTaken: 0, corrTaken: 0 },
    ],
    answers: [
      { id: 1, qId: 1, answerId: 1, answerText: "ACE", correctPercentage: 0 },
      { id: 2, qId: 1, answerId: 2, answerText: "Cyclooxygenase", correctPercentage: 0 },
      { id: 3, qId: 1, answerId: 3, answerText: "HMG-CoA reductase", correctPercentage: 0 },
    ],
    meta: [{ qId: 1, originalId: "q-001", difficulty: "easy", subjectName: "Pharmacology" }],
    subjects: [{ id: 1, name: "Pharmacology" }],
    systems: [],
  },
  null,
  2,
);
