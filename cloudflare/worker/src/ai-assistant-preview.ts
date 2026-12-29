// The before/after preview on an assistant proposal card.
//
// A proposal used to show only the raw arguments of the write the model asked
// for. An admin confirming `bulk_set_titles` saw the new titles and nothing
// about the old ones; confirming `update_config` meant reading a whole config
// object and remembering what it replaced. This module builds the readable
// half of the card: for each field the write changes, the current value next
// to the proposed one, fetched with the catalogue's own read tools while the
// write is still only a proposal.
//
// Three rules shape it, and each one is a test:
//
//  1. READS ONLY. The builder receives a runner that the caller restricts to
//     read tools in the caller's scope. It cannot execute the write it is
//     previewing, or any other write, whatever the mapping below asks for.
//  2. DISPLAY ONLY. The preview is not signed and carries no authority: the
//     confirmation still runs exactly the signed arguments. A preview that
//     fails, or a current value that moved after it was fetched, changes
//     nothing about what confirming does - the tools' own guards
//     (expectedUpdatedAt, expectedCurrentBody, expectedVersion) still decide.
//  3. NO SECRETS ON THE CARD. A field whose name looks like a credential is
//     shown as changed-or-not, never by value, on either side; a data URI is
//     shown as its type and size, never its payload. The raw arguments stay
//     available on the card for audit, redacted the same way by the client.
//
// A write tool with no mapping here falls back to its (redacted) arguments
// with the current side marked unavailable, and a worker test re-derives the
// write catalogue so a new tool fails there until it is mapped.

import { sensitiveConfigChanges } from "./config-validation";

export type ProposalPreviewKind = "create" | "update" | "delete" | "action";

export interface ProposalPreviewChange {
  /** The field, path or identity the row is about. Code-like, rendered LTR. */
  label: string;
  /** Current value as display text, or null when there is none (a creation,
   *  or a field that is not set today). */
  before: string | null;
  /** Proposed value as display text, or null when the write removes it. */
  after: string | null;
  /** The value exists but is never shown: a credential-shaped field. */
  beforeHidden?: true;
  afterHidden?: true;
  /** The full values differ even though the capped display text reads the
   *  same on both sides (a change past the truncation point, or inside an
   *  array shown only as its length). The card must not render this as a
   *  context row. */
  changed?: true;
}

export type ProposalPreviewNoteCode =
  | "irreversible"
  | "dryRun"
  | "secondConfirmation"
  | "tracksCleared"
  | "moreChanges"
  | "bodyFromUpload"
  | "assetExistenceUnknown"
  | "matchByPublishedKey"
  | "pendingCandidateAlsoUpdated"
  | "currentTruncated"
  | "noDifference"
  | "liveCopyUnavailable"
  | "curriculumTreeReplaced"
  | "lecturesListTruncated"
  | "importTitleNotApplied";

export interface ProposalPreviewNote {
  code: ProposalPreviewNoteCode;
  count?: number;
}

export interface ProposalPreview {
  kind: ProposalPreviewKind;
  changes: ProposalPreviewChange[];
  notes: ProposalPreviewNote[];
  /** False when a current value was needed and could not be fetched: the
   *  card says so instead of letting an empty before-side read as "nothing
   *  there today". */
  currentAvailable: boolean;
}

/** Runs one read tool. The caller enforces read-only and scope; this module
 *  only ever names reads from the catalogue. */
export type PreviewReadRunner = (name: string, args: Record<string, unknown>) => Promise<unknown>;

/** Every write tool with an explicit preview mapping. A test re-derives the
 *  write side of the catalogue and compares, so a tool added to MCP cannot
 *  quietly ship with only the generic fallback. */
export const PREVIEWED_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "stage_upload",
  "delete_upload",
  "create_content_draft",
  "update_draft_body",
  "bulk_update_draft_bodies",
  "patch_draft_body",
  "import_content_packs",
  "upload_asset",
  "delete_asset",
  "submit_for_review",
  "bulk_submit_for_review",
  "bulk_set_titles",
  "bulk_set_target_paths",
  "create_content_pack",
  "bulk_create_content_packs",
  "duplicate_content_object",
  "publish_content",
  "approve_content",
  "bulk_approve_content",
  "reject_content",
  "bulk_reject_content",
  "unpublish_content",
  "delete_content_object",
  "bulk_delete_content_objects",
  "update_published_content",
  "patch_published_content",
  "set_review_weight",
  "sync_draft_from_published",
  "smart_update_manifest",
  "backfill_folder",
  "adopt_folder",
  "copy_prefix",
  "regenerate_manifest_folder",
  "update_article_metadata",
  "update_config",
  "curriculum_write",
  "update_ticket",
]);

/* ── Display values: truncated, redacted, never a secret ───────────────── */

const MAX_VALUE_CHARS = 240;
const MAX_CHANGES = 40;

/** Field names whose values never reach the card, on either side.
 *
 *  Matched on name tokens (camelCase / snake_case split), not substrings:
 *  `signingKey`, `accessKey`, a bare `key`, `auth`, `bearer` and `session`
 *  are credential-shaped, while `author` is not `auth` and the student-file
 *  `publishedKey` / `published_r2_key` is an identity the card exists to
 *  show, not a secret. Any other `*Key` compound is treated as a key. */
const SENSITIVE_TOKENS = new Set([
  "password",
  "passphrase",
  "passwd",
  "secret",
  "token",
  "credential",
  "credentials",
  "authorization",
  "authentication",
  "auth",
  "bearer",
  "session",
  "cookie",
  "signature",
]);

export function isSensitiveField(label: string): boolean {
  const last = label.split(/[./[\]]/).filter(Boolean).pop() ?? label;
  const tokens = last
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (tokens.some((token) => SENSITIVE_TOKENS.has(token))) return true;
  if (tokens.includes("key")) {
    // The one key that is a public identity, not a credential.
    // Labels may prefix it with the pack name ("Cardiology — publishedKey").
    const isPublishedKey =
      tokens.slice(-2).join(" ") === "published key" ||
      tokens.slice(-3).join(" ") === "published r2 key";
    return !isPublishedKey;
  }
  return false;
}

/** Credential-shaped substrings inside an otherwise showable text: a config
 *  value or a body excerpt can carry one even when its field name does not. */
function redactText(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer •••")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, "•••")
    .replace(/data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,[A-Za-z0-9+/=]{24,}/gi, "data:$1;base64,•••");
}

function truncate(text: string): string {
  const clean = redactText(text);
  return clean.length > MAX_VALUE_CHARS ? `${clean.slice(0, MAX_VALUE_CHARS)}…` : clean;
}

/** A data URI as type and approximate size: the payload is the one part of
 *  the arguments an admin cannot read and must not be shown. */
function dataUriSummary(value: string): string | null {
  const match = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(value);
  if (!match) return null;
  const payload = match[3] ?? "";
  const bytes = match[2] ? Math.floor((payload.replace(/\s+/g, "").length * 3) / 4) : payload.length;
  return `data:${match[1] || "application/octet-stream"} (~${bytes} B)`;
}

/** One value as card text. Undefined is absence (null); an explicit JSON
 *  null stays the word "null", so removing a field and setting it to null
 *  do not read the same. */
export function formatPreviewValue(value: unknown): string | null {
  if (value === undefined) return null;
  if (value === null) return "null";
  if (typeof value === "string") return dataUriSummary(value) ?? truncate(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    if (value.every((item) => ["string", "number", "boolean"].includes(typeof item))) {
      return truncate(value.map((item) => String(item)).join(", "));
    }
    return `Array(${value.length})`;
  }
  try {
    return truncate(JSON.stringify(redactDeep(value)) ?? String(value));
  } catch {
    return truncate(String(value));
  }
}

/** A copy with credential-shaped fields and data-URI payloads removed, for
 *  values that are shown as JSON. */
function redactDeep(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return dataUriSummary(value) ?? redactText(value);
  if (!value || typeof value !== "object") return value;
  // Past the walk depth the subtree is replaced, never passed through: a
  // credential nested deeper than the cap must not ride out unredacted.
  if (depth > 6) return "•••";
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
      key,
      isSensitiveField(key) ? "•••" : redactDeep(entry, depth + 1),
    ]),
  );
}

/* ── Collecting changes, with a cap the card can hold ──────────────────── */

interface Collector {
  changes: ProposalPreviewChange[];
  omitted: number;
  push(change: ProposalPreviewChange): void;
}

function collector(): Collector {
  const state: Collector = {
    changes: [],
    omitted: 0,
    push(change) {
      if (state.changes.length >= MAX_CHANGES) {
        state.omitted += 1;
        return;
      }
      state.changes.push(change);
    },
  };
  return state;
}

/** One row, with the sensitive-field rule applied to both sides. */
function row(
  out: Collector,
  label: string,
  before: unknown,
  after: unknown,
): void {
  if (isSensitiveField(label)) {
    if (canonical(before) === canonical(after)) return;
    out.push({
      label,
      before: null,
      after: null,
      ...(before !== undefined ? { beforeHidden: true as const } : {}),
      ...(after !== undefined ? { afterHidden: true as const } : {}),
    });
    return;
  }
  const beforeText = formatPreviewValue(before);
  const afterText = formatPreviewValue(after);
  out.push({
    label,
    before: beforeText,
    after: afterText,
    // Compare the full values, not the capped display text: a change past
    // the 240-char cut, or inside an Array(n) summary, still counts.
    ...(beforeText === afterText && canonical(before) !== canonical(after)
      ? { changed: true as const }
      : {}),
  });
}

/** A context row: the same on both sides, rendered as one value. */
function contextRow(out: Collector, label: string, value: unknown): void {
  if (value === undefined || value === null || value === "") return;
  row(out, label, value, value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(",")}}`;
}

/** Field-by-field diff of two JSON values: only what changed, at the deepest
 *  label that still reads as one field. */
function diffValues(
  out: Collector,
  label: string,
  before: unknown,
  after: unknown,
  depth = 0,
  skip?: (label: string) => boolean,
): void {
  // A 2 MB body can differ in thousands of fields; the card holds forty
  // rows and a count of the rest, so stop walking once the count is
  // plainly "many" instead of spending the invocation on the tail.
  if (out.omitted > 200) return;
  if (skip?.(label)) return;
  if (canonical(before) === canonical(after)) return;
  // A credential-shaped subtree is one hidden row, never leaf rows under it
  // whose own names look innocent (config.apiKey.nested).
  if (isSensitiveField(label)) {
    row(out, label, before, after);
    return;
  }
  if (isRecord(before) && isRecord(after) && depth < 4) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    for (const key of keys) diffValues(out, `${label}.${key}`, before[key], after[key], depth + 1, skip);
    return;
  }
  if (Array.isArray(before) && Array.isArray(after) && depth < 4 && before.length === after.length) {
    before.forEach((entry, index) => diffValues(out, `${label}[${index}]`, entry, after[index], depth + 1, skip));
    return;
  }
  row(out, label, before, after);
}

/** The excerpt around the first difference between two texts, so a body
 *  change shows the words that move instead of two truncated heads. */
function differingExcerpt(before: string, after: string): { before: string; after: string } {
  let start = 0;
  const limit = Math.min(before.length, after.length);
  while (start < limit && before[start] === after[start]) start += 1;
  const from = Math.max(0, start - 60);
  const slice = (text: string) =>
    `${from > 0 ? "…" : ""}${text.slice(from, from + 180)}${from + 180 < text.length ? "…" : ""}`;
  return { before: slice(before), after: slice(after) };
}

/** A whole-body replacement: a field diff when both sides are JSON, sizes
 *  and the differing excerpt when they are not. */
function bodyDiff(
  out: Collector,
  notes: ProposalPreviewNote[],
  label: string,
  before: string | null,
  after: string | null,
  beforeTruncated = false,
): void {
  if (before !== null && after !== null && before === after) {
    notes.push({ code: "noDifference" });
    contextRow(out, `${label}Chars`, before.length);
    return;
  }
  if (beforeTruncated) {
    // The current side was capped by the read tool: a field diff against a
    // prefix would invent removals at the tail. Sizes still tell the truth.
    notes.push({ code: "currentTruncated" });
    row(out, `${label}Chars`, before?.length, after?.length);
    return;
  }
  let beforeJson: unknown;
  let afterJson: unknown;
  try {
    beforeJson = before === null ? undefined : JSON.parse(before);
  } catch {
    beforeJson = undefined;
  }
  try {
    afterJson = after === null ? undefined : JSON.parse(after);
  } catch {
    afterJson = undefined;
  }
  if (
    (isRecord(beforeJson) || Array.isArray(beforeJson) || before === null) &&
    (isRecord(afterJson) || Array.isArray(afterJson) || after === null) &&
    (beforeJson !== undefined || afterJson !== undefined)
  ) {
    diffValues(out, label, beforeJson, afterJson);
    return;
  }
  row(out, `${label}Chars`, before?.length, after?.length);
  if (before !== null && after !== null) {
    const excerpt = differingExcerpt(before, after);
    out.push({ label, before: truncate(excerpt.before), after: truncate(excerpt.after) });
  } else {
    row(out, label, before ?? undefined, after ?? undefined);
  }
}

/** Segments the tool itself refuses (see parsePointer in mcp/tools.ts): they
 *  reach a prototype, not the document. The simulation mirrors that refusal —
 *  previewing a proposal must never be the write that pollutes
 *  Object.prototype for the isolate, and an inherited name must read as
 *  absent, not as the prototype's own member. */
const FORBIDDEN_POINTER_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/** RFC 6901 pointer lookup that reports absence instead of throwing. */
function pointerValue(root: unknown, pointer: string): { found: boolean; value?: unknown } {
  if (pointer === "") return { found: true, value: root };
  if (!pointer.startsWith("/")) return { found: false };
  let current: unknown = root;
  for (const raw of pointer.slice(1).split("/")) {
    const segment = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (FORBIDDEN_POINTER_SEGMENTS.has(segment)) return { found: false };
    if (Array.isArray(current)) {
      if (segment === "-") return { found: false };
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return { found: false };
      current = current[index];
    } else if (isRecord(current) && Object.hasOwn(current, segment)) {
      current = current[segment];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: current };
}

/** Apply one pointer op to the simulated body, mirroring the tool's own
 *  semantics (set appends at `-` or at the length, remove splices). A op
 *  the tool would refuse leaves the simulation untouched; its row still
 *  shows what was asked. */
function applyPointerOp(root: unknown, op: Record<string, unknown>): void {
  const pointer = typeof op.pointer === "string" ? op.pointer : "";
  if (!pointer.startsWith("/")) return;
  const segments = pointer
    .slice(1)
    .split("/")
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
  if (segments.some((segment) => FORBIDDEN_POINTER_SEGMENTS.has(segment))) return;
  let parent: unknown = root;
  for (const segment of segments.slice(0, -1)) {
    if (Array.isArray(parent)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= parent.length) return;
      parent = parent[index];
    } else if (isRecord(parent) && Object.hasOwn(parent, segment)) {
      parent = parent[segment];
    } else {
      return;
    }
  }
  const last = segments[segments.length - 1];
  if (Array.isArray(parent)) {
    if (op.op === "set" && last === "-") {
      parent.push(op.value);
      return;
    }
    const index = Number(last);
    if (!Number.isInteger(index) || index < 0) return;
    if (op.op === "set" && index <= parent.length) parent[index] = op.value;
    else if (op.op === "remove" && index < parent.length) parent.splice(index, 1);
  } else if (isRecord(parent)) {
    if (op.op === "set") parent[last] = op.value;
    else if (op.op === "remove" && Object.hasOwn(parent, last)) delete parent[last];
  }
}

/** Patch ops previewed in sequence: each op's before side is the value the
 *  previous ops left behind, exactly as the tool will meet it, not the
 *  original body. An append (`/-`, or set at the array's length) shows the
 *  list it extends instead of reading as a creation from nothing. */
function opsChanges(
  out: Collector,
  label: string,
  ops: unknown,
  currentText: string | null,
): void {
  if (!Array.isArray(ops)) return;
  let parsed: unknown;
  let parsedOk = false;
  if (currentText !== null) {
    try {
      // A clone the simulation may mutate; the caller's body is untouched.
      parsed = JSON.parse(currentText);
      parsedOk = true;
    } catch {
      parsedOk = false;
    }
  }
  let intermediateText = currentText;
  ops.forEach((op, index) => {
    if (!isRecord(op)) return;
    if (op.op === "set" || op.op === "remove") {
      const pointer = typeof op.pointer === "string" ? op.pointer : "";
      const current = parsedOk ? pointerValue(parsed, pointer) : { found: false };
      const segments = pointer.startsWith("/") ? pointer.slice(1).split("/") : [];
      const last = segments[segments.length - 1];
      const parentPointer = segments.length > 1 ? `/${segments.slice(0, -1).join("/")}` : "";
      const parent = parsedOk && segments.length ? pointerValue(parsed, parentPointer) : { found: false };
      const isAppend =
        op.op === "set" &&
        parent.found &&
        Array.isArray(parent.value) &&
        (last === "-" || Number(last) === parent.value.length);
      if (segments.some((segment) => isSensitiveField(segment))) {
        // A value inside a credential-shaped container is hidden even when
        // its own last segment looks innocent.
        out.push({
          label: `${label}${pointer}${isAppend ? " (append)" : ""}`,
          before: null,
          after: null,
          ...(current.found || isAppend ? { beforeHidden: true as const } : {}),
          ...(op.op === "remove" ? {} : { afterHidden: true as const }),
        });
      } else if (isAppend) {
        row(out, `${label}${pointer} (append)`, parent.value, op.value);
      } else {
        row(
          out,
          `${label}${pointer || `[${index}]`}`,
          current.found ? current.value : undefined,
          op.op === "remove" ? undefined : op.value,
        );
      }
      if (parsedOk) applyPointerOp(parsed, op);
    } else if (op.op === "replace") {
      row(out, `${label} replace${op.all === true ? " (all)" : ""}`, op.find, op.replace);
      if (intermediateText !== null && typeof op.find === "string" && typeof op.replace === "string" && op.find) {
        intermediateText =
          op.all === true
            ? intermediateText.split(op.find).join(op.replace)
            : intermediateText.replace(op.find, op.replace);
      }
    }
  });
}

/** The generic fallback: the arguments themselves, minus the guards and
 *  tokens that are machinery rather than change. */
const GUARD_KEYS = new Set([
  "expectedUpdatedAt",
  "expectedCurrentBody",
  "expectedVersion",
  "confirm",
  "continueToken",
]);

function genericArgChanges(out: Collector, args: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(args)) {
    if (GUARD_KEYS.has(key) || value === undefined) continue;
    if (typeof value === "string" && value.length > 2_000) {
      row(out, `${key}Chars`, undefined, value.length);
      continue;
    }
    row(out, key, undefined, value);
  }
}

/* ── The builder ───────────────────────────────────────────────────────── */

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringArg(args: Record<string, unknown>, key: string): string | null {
  const value = args[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function payloadSummary(args: Record<string, unknown>): string | null {
  if (typeof args.dataUri === "string" && args.dataUri) return dataUriSummary(args.dataUri);
  if (typeof args.text === "string") return `text (~${args.text.length} B)`;
  if (typeof args.uploadId === "string" && args.uploadId) return `upload ${args.uploadId}`;
  if (typeof args.bodyUploadId === "string" && args.bodyUploadId) return `upload ${args.bodyUploadId}`;
  if (typeof args.contentUploadId === "string" && args.contentUploadId) return `upload ${args.contentUploadId}`;
  return null;
}

interface PackMeta {
  id?: unknown;
  title?: unknown;
  content_type?: unknown;
  status?: unknown;
  target_path?: unknown;
  published_r2_key?: unknown;
  rejection_reason?: unknown;
}

function packLabel(meta: PackMeta | undefined, id: unknown): string {
  const title = typeof meta?.title === "string" && meta.title.trim() ? meta.title.trim() : null;
  if (title) return title.length > 60 ? `${title.slice(0, 60)}…` : title;
  return typeof id === "string" ? id : "pack";
}

export async function buildProposalPreview(
  tool: string,
  args: Record<string, unknown>,
  runRead: PreviewReadRunner,
): Promise<ProposalPreview> {
  const out = collector();
  const notes: ProposalPreviewNote[] = [];
  let currentAvailable = true;

  /** One read for the preview. A failure marks the current side unavailable
   *  and the preview carries on: a card with an honest gap beats no card,
   *  and the signed call is unaffected either way. */
  const read = async (name: string, readArgs: Record<string, unknown>): Promise<unknown> => {
    try {
      return await runRead(name, readArgs);
    } catch {
      currentAvailable = false;
      return null;
    }
  };

  /** Metadata for a set of packs in one read. Bodies are capped to a byte:
   *  this fetch is for titles and statuses, not content. */
  const packMeta = async (ids: unknown[]): Promise<Map<string, PackMeta>> => {
    const wanted = [...new Set(ids.filter((id): id is string => typeof id === "string" && !!id))].slice(0, 50);
    const map = new Map<string, PackMeta>();
    if (!wanted.length) return map;
    const result = await read("bulk_get_content_objects", { ids: wanted, maxChars: 1 });
    const results = isRecord(result) ? asArray(result.results) : [];
    for (const entry of results) {
      if (isRecord(entry) && typeof entry.id === "string" && entry.error === undefined) {
        map.set(entry.id, entry as PackMeta);
      }
    }
    if (map.size < wanted.length) currentAvailable = false;
    return map;
  };

  /** Draft/pending/published slots for one pack, capped per slot. */
  const objectDiff = async (id: unknown, maxChars: number) => {
    if (typeof id !== "string" || !id) {
      currentAvailable = false;
      return null;
    }
    const result = await read("get_object_diff", { id, maxChars });
    return isRecord(result) ? result : null;
  };

  const finish = (kind: ProposalPreviewKind): ProposalPreview => {
    if (out.omitted > 0) notes.push({ code: "moreChanges", count: out.omitted });
    // Bulk writes can raise the same note per pack; the card says it once.
    const seen = new Set<string>();
    const deduped = notes.filter((note) => {
      const key = `${note.code}:${note.count ?? ""}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { kind, changes: out.changes, notes: deduped, currentAvailable };
  };

  const dryRunNote = () => {
    if (args.dryRun === true) notes.push({ code: "dryRun" });
  };
  const secondConfirmationNote = () => {
    notes.push({ code: "irreversible" });
    if (args.confirm !== true) notes.push({ code: "secondConfirmation" });
  };
  const flagRows = (keys: string[]) => {
    for (const key of keys) if (args[key] === true) row(out, key, undefined, true);
  };

  switch (tool) {
    /* ── Creation ─────────────────────────────────────────────────────── */
    case "stage_upload": {
      row(out, "filename", undefined, args.filename);
      row(out, "payload", undefined, payloadSummary(args) ?? undefined);
      return finish("create");
    }
    case "create_content_draft":
    case "create_content_pack": {
      createPackChanges(out, notes, args, "");
      return finish("create");
    }
    case "bulk_create_content_packs": {
      asArray(args.packs).forEach((pack, index) => {
        if (isRecord(pack)) createPackChanges(out, notes, pack, `packs[${index}].`);
      });
      return finish("create");
    }
    case "duplicate_content_object": {
      const meta = (await packMeta([args.id])).get(String(args.id));
      contextRow(out, "sourcePack", packLabel(meta, args.id));
      contextRow(out, "contentType", meta?.content_type);
      const fallbackTitle =
        typeof meta?.title === "string" && meta.title ? `Copy of ${meta.title}` : undefined;
      row(out, "title", undefined, stringArg(args, "title") ?? fallbackTitle);
      row(out, "status", undefined, "draft");
      return finish("create");
    }

    /* ── Deletion ─────────────────────────────────────────────────────── */
    case "delete_upload": {
      const result = await read("list_uploads", {});
      const uploads = isRecord(result) ? asArray(result.uploads) : [];
      const found = uploads.find(
        (entry) => isRecord(entry) && entry.uploadId === args.uploadId,
      ) as Record<string, unknown> | undefined;
      if (!found) currentAvailable = false;
      row(out, "filename", found?.filename ?? args.uploadId, undefined);
      if (found) row(out, "size", found.size, undefined);
      secondConfirmationNote();
      return finish("delete");
    }
    case "delete_content_object":
    case "bulk_delete_content_objects": {
      const ids = tool === "delete_content_object" ? [args.id] : asArray(args.ids);
      const meta = await packMeta(ids);
      for (const id of ids) {
        const pack = typeof id === "string" ? meta.get(id) : undefined;
        const label = packLabel(pack, id);
        row(out, `${label} — pack`, pack?.title ?? id, undefined);
        if (pack) {
          row(out, `${label} — contentType`, pack.content_type, undefined);
          row(out, `${label} — status`, pack.status, undefined);
          if (pack.published_r2_key) {
            row(out, `${label} — publishedKey`, pack.published_r2_key, undefined);
          }
        }
      }
      secondConfirmationNote();
      return finish("delete");
    }
    case "delete_asset": {
      const meta = (await packMeta([args.id])).get(String(args.id));
      contextRow(out, "pack", packLabel(meta, args.id));
      row(out, "assetPath", args.path, undefined);
      return finish("delete");
    }

    /* ── Draft bodies ─────────────────────────────────────────────────── */
    case "update_draft_body": {
      const diff = await objectDiff(args.id, 200_000);
      contextRow(out, "pack", typeof diff?.title === "string" ? diff.title : args.id);
      if (diff?.status === "pending") notes.push({ code: "pendingCandidateAlsoUpdated" });
      if (typeof args.body === "string") {
        if (!diff) {
          row(out, "draftBodyChars", undefined, args.body.length);
        } else {
          const truncated = isRecord(diff.truncated) && diff.truncated.draft === true;
          bodyDiff(out, notes, "draftBody", typeof diff.draft === "string" ? diff.draft : null, args.body, truncated);
        }
      } else {
        row(out, "draftBody", undefined, payloadSummary(args) ?? undefined);
        notes.push({ code: "bodyFromUpload" });
      }
      return finish("update");
    }
    case "bulk_update_draft_bodies": {
      for (const update of asArray(args.updates)) {
        if (!isRecord(update)) continue;
        const diff = await objectDiff(update.id, 20_000);
        if (diff?.status === "pending") notes.push({ code: "pendingCandidateAlsoUpdated" });
        const label = typeof diff?.title === "string" && diff.title ? diff.title : String(update.id ?? "pack");
        if (typeof update.body === "string") {
          if (!diff) {
            row(out, `${label} — draftBodyChars`, undefined, update.body.length);
          } else {
            const truncated = isRecord(diff.truncated) && diff.truncated.draft === true;
            bodyDiff(out, notes, `${label} — draftBody`, typeof diff.draft === "string" ? diff.draft : null, update.body, truncated);
          }
        } else {
          row(out, `${label} — draftBody`, undefined, payloadSummary(update) ?? undefined);
          notes.push({ code: "bodyFromUpload" });
        }
      }
      return finish("update");
    }
    case "patch_draft_body": {
      const diff = await objectDiff(args.id, 200_000);
      contextRow(out, "pack", typeof diff?.title === "string" ? diff.title : args.id);
      if (diff?.status === "pending") notes.push({ code: "pendingCandidateAlsoUpdated" });
      const truncated = isRecord(diff?.truncated) && diff.truncated.draft === true;
      if (truncated) notes.push({ code: "currentTruncated" });
      opsChanges(out, "draftBody", args.ops, typeof diff?.draft === "string" ? diff.draft : null);
      dryRunNote();
      return finish("update");
    }
    case "sync_draft_from_published": {
      const diff = await objectDiff(args.id, 200_000);
      contextRow(out, "pack", typeof diff?.title === "string" ? diff.title : args.id);
      // The sync copies the LIVE student file (published_r2_key), not the
      // object's internal published slot get_object_diff returns - a refused
      // publish can leave that slot ahead of what students see, which is
      // exactly the divergence this tool heals. Preview against the file
      // that will actually be copied, or say plainly that it could not be
      // read; never let the slot stand in for it.
      const meta = (await packMeta([args.id])).get(String(args.id));
      const liveKey =
        typeof meta?.published_r2_key === "string" && meta.published_r2_key
          ? meta.published_r2_key
          : null;
      if (liveKey) contextRow(out, "publishedKey", liveKey);
      const file = liveKey ? await read("read_content_file", { key: liveKey }) : null;
      const liveBody = isRecord(file) && typeof file.body === "string" ? file.body : null;
      if (liveBody === null || !diff) {
        currentAvailable = false;
        notes.push({ code: "liveCopyUnavailable" });
        if (diff && typeof diff.draft === "string") {
          row(out, "draftBodyChars", diff.draft.length, undefined);
        }
      } else {
        const truncated = isRecord(diff.truncated) && diff.truncated.draft === true;
        bodyDiff(
          out,
          notes,
          "draftBody",
          typeof diff.draft === "string" ? diff.draft : null,
          liveBody,
          truncated,
        );
      }
      return finish("update");
    }
    case "import_content_packs": {
      for (const [index, pack] of asArray(args.packs).entries()) {
        if (!isRecord(pack)) continue;
        const prefix = `packs[${index}]`;
        if (typeof pack.id === "string" && pack.id) {
          const diff = await objectDiff(pack.id, 20_000);
          contextRow(out, `${prefix}.pack`, typeof diff?.title === "string" ? diff.title : pack.id);
          if (diff?.status === "pending") notes.push({ code: "pendingCandidateAlsoUpdated" });
          // For an existing pack the bundle's spec.title is NOT applied:
          // applyDraftBody derives the title from the body's own title (or
          // keeps the current one). Show that effective title, and say so
          // when the bundle title would have read as a rename.
          const currentTitle = typeof diff?.title === "string" ? diff.title : undefined;
          let bodyTitle: string | undefined;
          if (typeof pack.body === "string") {
            try {
              const parsedTitle = (JSON.parse(pack.body) as Record<string, unknown>)?.title;
              if (typeof parsedTitle === "string" && parsedTitle.trim()) {
                bodyTitle = parsedTitle.trim().slice(0, 200);
              }
            } catch {
              bodyTitle = undefined;
            }
          }
          if (bodyTitle !== undefined && bodyTitle !== currentTitle) {
            row(out, `${prefix}.title`, currentTitle, bodyTitle);
          }
          if (
            typeof pack.title === "string" &&
            pack.title.trim() &&
            pack.title.trim() !== (bodyTitle ?? currentTitle)
          ) {
            notes.push({ code: "importTitleNotApplied" });
          }
          if (typeof pack.body === "string") {
            if (!diff) {
              row(out, `${prefix}.draftBodyChars`, undefined, pack.body.length);
            } else {
              const truncated = isRecord(diff.truncated) && diff.truncated.draft === true;
              bodyDiff(out, notes, `${prefix}.draftBody`, typeof diff.draft === "string" ? diff.draft : null, pack.body, truncated);
            }
          } else {
            row(out, `${prefix}.draftBody`, undefined, payloadSummary(pack) ?? undefined);
            notes.push({ code: "bodyFromUpload" });
          }
        } else {
          if (pack.publishedKey) {
            // Matching by student-facing key can update an existing pack,
            // and no read tool maps that key back to its object: say the
            // current side is unknown rather than calling it a creation.
            currentAvailable = false;
            notes.push({ code: "matchByPublishedKey" });
            contextRow(out, `${prefix}.publishedKey`, pack.publishedKey);
          }
          createPackChanges(out, notes, pack, `${prefix}.`);
        }
        asArray(pack.assets).forEach((asset, assetIndex) => {
          if (isRecord(asset)) {
            row(out, `${prefix}.assets[${assetIndex}]`, undefined, asset.path);
          }
        });
      }
      dryRunNote();
      return finish("update");
    }

    /* ── Assets ───────────────────────────────────────────────────────── */
    case "upload_asset": {
      const meta = (await packMeta([args.id])).get(String(args.id));
      contextRow(out, "pack", packLabel(meta, args.id));
      row(out, "assetPath", undefined, args.path);
      row(out, "payload", undefined, payloadSummary(args) ?? undefined);
      // No read tool lists a pack's stored assets, so whether this path
      // already holds a file - and would be overwritten - is unknown.
      currentAvailable = false;
      notes.push({ code: "assetExistenceUnknown" });
      return finish("update");
    }

    /* ── Workflow status ──────────────────────────────────────────────── */
    case "submit_for_review":
    case "bulk_submit_for_review":
    case "publish_content":
    case "approve_content":
    case "bulk_approve_content":
    case "reject_content":
    case "bulk_reject_content":
    case "unpublish_content": {
      const items: Array<{ id: unknown; extra: Record<string, unknown> }> =
        tool === "bulk_submit_for_review"
          ? asArray(args.ids).map((id) => ({ id, extra: {} }))
          : tool === "bulk_approve_content" || tool === "bulk_reject_content"
            ? asArray(args.items)
                .filter(isRecord)
                .map((item) => ({ id: item.id, extra: item }))
            : [{ id: args.id, extra: args }];
      const afterStatus =
        tool.includes("submit")
          ? "pending"
          : (tool.includes("publish") && !tool.includes("unpublish")) || tool.includes("approve")
            ? "published"
            : "draft";
      const meta = await packMeta(items.map((item) => item.id));
      for (const item of items) {
        const pack = typeof item.id === "string" ? meta.get(item.id) : undefined;
        const label = packLabel(pack, item.id);
        contextRow(out, `${label} — pack`, pack?.title ?? item.id);
        row(out, `${label} — status`, pack?.status, afterStatus);
        if (tool.includes("reject")) {
          row(out, `${label} — rejectionReason`, pack?.rejection_reason ?? undefined, item.extra.reason);
        }
        if (tool === "unpublish_content" && pack?.published_r2_key) {
          row(out, `${label} — publishedKey`, pack.published_r2_key, undefined);
        }
        const targetPath = item.extra.targetPath;
        if (targetPath !== undefined) {
          row(out, `${label} — targetPath`, pack?.target_path ?? undefined, targetPath);
        } else if (pack?.target_path) {
          contextRow(out, `${label} — targetPath`, pack.target_path);
        }
        if (pack?.published_r2_key && afterStatus === "published") {
          contextRow(out, `${label} — publishedKey`, pack.published_r2_key);
        }
      }
      flagRows(["allowMove", "force", "silent"]);
      return finish("update");
    }
    case "bulk_set_titles":
    case "bulk_set_target_paths": {
      const items = asArray(args.items).filter(isRecord);
      const meta = await packMeta(items.map((item) => item.id));
      for (const item of items) {
        const pack = typeof item.id === "string" ? meta.get(item.id) : undefined;
        const label = packLabel(pack, item.id);
        if (tool === "bulk_set_titles") {
          row(out, `${label} — title`, pack?.title, item.title);
        } else {
          contextRow(out, `${label} — pack`, pack?.title ?? item.id);
          row(out, `${label} — targetPath`, pack?.target_path ?? undefined, item.targetPath);
        }
      }
      return finish("update");
    }

    /* ── Published files ──────────────────────────────────────────────── */
    case "update_published_content":
    case "patch_published_content":
    case "set_review_weight": {
      contextRow(out, "publishedKey", args.key);
      if (tool === "set_review_weight") {
        const slice = await read("read_content_file", { key: args.key, jsonPointer: "/reviewWeight" });
        let before: unknown;
        if (isRecord(slice) && "value" in slice) {
          before = slice.value;
          currentAvailable = true;
        } else {
          // A missing pointer and a missing file fail the same way; a full
          // read separates "no weight yet" from "could not look".
          const whole = await read("read_content_file", { key: args.key });
          if (isRecord(whole) && typeof whole.body === "string") {
            currentAvailable = true;
            try {
              const parsed = JSON.parse(whole.body) as Record<string, unknown>;
              before = parsed.reviewWeight;
            } catch {
              before = undefined;
            }
          }
        }
        const weight = Number(args.weight);
        row(out, "reviewWeight", before, weight > 0 ? Math.round(weight) : undefined);
      } else {
        const file = await read("read_content_file", { key: args.key });
        const current = isRecord(file) && typeof file.body === "string" ? file.body : null;
        if (tool === "update_published_content") {
          if (current === null) {
            row(out, "publishedBodyChars", undefined, typeof args.body === "string" ? args.body.length : undefined);
          } else {
            bodyDiff(out, notes, "publishedBody", current, typeof args.body === "string" ? args.body : null);
          }
        } else {
          opsChanges(out, "publishedBody", args.ops, current);
        }
      }
      flagRows(["silent"]);
      return finish("update");
    }

    /* ── Manifests and folders ────────────────────────────────────────── */
    case "smart_update_manifest": {
      contextRow(out, "category", args.category);
      if (Array.isArray(args.touchedPaths) && args.touchedPaths.length) {
        row(out, "touchedPaths", undefined, args.touchedPaths);
      }
      // The manifest is rebuilt from the files themselves; there is no
      // field-level before to show, and fetching the whole tree to count
      // it would cost more than the rebuild it previews.
      currentAvailable = false;
      return finish("action");
    }
    case "backfill_folder":
    case "adopt_folder":
    case "regenerate_manifest_folder": {
      contextRow(out, "prefix", args.prefix);
      const verified = await read("verify_prefix", { prefix: args.prefix });
      if (isRecord(verified)) {
        contextRow(out, "filesFound", verified.keys);
        contextRow(out, "dataFilesFound", verified.dataFiles);
        contextRow(out, "imagesFound", verified.imageFiles);
        contextRow(out, "alreadyAdopted", verified.adopted);
        if (verified.truncated === true) notes.push({ code: "currentTruncated" });
      }
      if (args.limit !== undefined) row(out, "limit", undefined, args.limit);
      if (args.maxRuns !== undefined) row(out, "maxRuns", undefined, args.maxRuns);
      if (args.cursor !== undefined) row(out, "cursor", undefined, args.cursor);
      return finish("action");
    }
    case "copy_prefix": {
      row(out, "from", undefined, args.from);
      row(out, "to", undefined, args.to);
      const source = await read("verify_prefix", { prefix: args.from });
      if (isRecord(source)) {
        contextRow(out, "sourceFilesFound", source.keys);
        contextRow(out, "sourceDataFiles", source.dataFiles);
      }
      const destination = await read("verify_prefix", { prefix: args.to });
      if (isRecord(destination)) {
        contextRow(out, "destinationFilesFound", destination.keys);
      }
      row(out, "overwrite", undefined, args.overwrite === true);
      if (args.limit !== undefined) row(out, "limit", undefined, args.limit);
      if (args.cursor !== undefined) row(out, "cursor", undefined, args.cursor);
      return finish("action");
    }

    /* ── Article metadata, config, curriculum, tickets ────────────────── */
    case "update_article_metadata": {
      contextRow(out, "path", args.path);
      const article = await read("get_article_details", { path: args.path });
      const meta = isRecord(article) && isRecord(article.sidecarMeta) ? article.sidecarMeta : {};
      for (const key of ["title", "specialty", "system", "readTimeMin", "tags", "lang"]) {
        if (args[key] !== undefined) row(out, key, meta[key], args[key]);
      }
      return finish("update");
    }
    case "update_config": {
      const current = await read("read_config", {});
      if (isRecord(current) && isRecord(args.config)) {
        // Key-routing host changes first, by provider id and origin:
        // the generic diff buries a baseUrl under an Array(n) row when
        // a provider is added/removed and under the row cap when the
        // document moves a lot, and this is the change that decides
        // which host stored AI keys are sent to. The generic walk then
        // skips those exact leaves so they are not shown twice.
        for (const change of sensitiveConfigChanges(current, args.config)) {
          if (change.host) row(out, change.label, change.before ?? undefined, change.after ?? undefined);
        }
        diffValues(out, "config", current, args.config, 0, (label) =>
          label === "config.worker.ai.gatewayUrl" ||
          label === "config.defaults.ai.gatewayUrl" ||
          /^config\.ai\.customProviders\[\d+\]\.baseUrl$/.test(label));
        if (!out.changes.length && !out.omitted) notes.push({ code: "noDifference" });
      } else {
        currentAvailable = false;
        genericArgChanges(out, args);
      }
      return finish("update");
    }
    case "curriculum_write": {
      const current = await read("curriculum_read", {});
      const beforeCounts = isRecord(current) && isRecord(current.counts) ? current.counts : null;
      const afterCounts = countCurriculum(args.tree);
      for (const key of ["folders", "lectures", "links", "todos"] as const) {
        row(out, key, beforeCounts?.[key], afterCounts[key]);
      }
      const beforeLectures = new Set(
        (isRecord(current) ? asArray(current.lectures) : [])
          .map((lecture) => (isRecord(lecture) && typeof lecture.name === "string" ? lecture.name : null))
          .filter((name): name is string => !!name),
      );
      const afterLectures = new Set(afterCounts.lectureNames);
      const added = [...afterLectures].filter((name) => !beforeLectures.has(name));
      const removed = [...beforeLectures].filter((name) => !afterLectures.has(name));
      if (added.length) row(out, "lecturesAdded", undefined, added.slice(0, 20));
      if (removed.length) row(out, "lecturesRemoved", removed.slice(0, 20), undefined);
      const lecturesOmitted =
        Math.max(0, added.length - 20) + Math.max(0, removed.length - 20);
      if (lecturesOmitted > 0) {
        notes.push({ code: "lecturesListTruncated", count: lecturesOmitted });
      }
      if (Array.isArray(args.tracks)) {
        const beforeTracks = isRecord(current) ? asArray(current.tracks).length : undefined;
        row(out, "tracks", beforeTracks, args.tracks.length);
      } else {
        notes.push({ code: "tracksCleared" });
      }
      // Counts and lecture names can read identical while the tree itself
      // moves (a lecture re-homed, a link or date edited): compare the
      // whole proposed tree and tracks against the current document, and
      // say which it is instead of letting equal counts read as no change.
      if (isRecord(current) && Array.isArray(current.tree)) {
        const effectiveTracks = Array.isArray(args.tracks) ? args.tracks : [];
        const treeChanged = canonical(current.tree) !== canonical(args.tree);
        const tracksChanged = canonical(asArray(current.tracks)) !== canonical(effectiveTracks);
        if (treeChanged || tracksChanged) {
          notes.push({ code: "curriculumTreeReplaced" });
        } else {
          notes.push({ code: "noDifference" });
        }
      }
      if (!beforeCounts) currentAvailable = false;
      return finish("update");
    }
    case "update_ticket": {
      const ticket = await read("get_ticket", { id: args.id });
      if (isRecord(ticket)) {
        contextRow(out, "ticket", ticket.subject ?? ticket.id);
        if (args.status !== undefined) row(out, "status", ticket.status, args.status);
        if (args.reply !== undefined) row(out, "reply", ticket.reply ?? undefined, args.reply);
      } else {
        contextRow(out, "ticket", args.id);
        if (args.status !== undefined) row(out, "status", undefined, args.status);
        if (args.reply !== undefined) row(out, "reply", undefined, args.reply);
      }
      return finish("update");
    }

    default: {
      // A write this module does not know yet: its arguments, honestly
      // labelled as having no current side. The catalogue test keeps this
      // path from becoming the norm for a shipped tool.
      currentAvailable = false;
      genericArgChanges(out, args);
      return finish("action");
    }
  }
}

/** The creation rows shared by the single, bulk and import shapes. */
function createPackChanges(
  out: Collector,
  notes: ProposalPreviewNote[],
  pack: Record<string, unknown>,
  prefix: string,
): void {
  if (pack.title !== undefined) row(out, `${prefix}title`, undefined, pack.title);
  if (pack.contentType !== undefined) row(out, `${prefix}contentType`, undefined, pack.contentType);
  if (pack.language !== undefined) row(out, `${prefix}language`, undefined, pack.language);
  if (pack.targetPath !== undefined) row(out, `${prefix}targetPath`, undefined, pack.targetPath);
  const body = typeof pack.body === "string" ? pack.body : typeof pack.content === "string" ? pack.content : null;
  if (body !== null) {
    row(out, `${prefix}bodyChars`, undefined, body.length);
    let title: unknown;
    try {
      title = (JSON.parse(body) as Record<string, unknown>)?.title;
    } catch {
      title = undefined;
    }
    if (typeof title === "string" && title && title !== pack.title) {
      row(out, `${prefix}bodyTitle`, undefined, title);
    }
  } else if (payloadSummary(pack)) {
    row(out, `${prefix}body`, undefined, payloadSummary(pack) ?? undefined);
    notes.push({ code: "bodyFromUpload" });
  }
  asArray(pack.assets).forEach((asset, index) => {
    if (isRecord(asset)) {
      const payload = payloadSummary(asset);
      row(out, `${prefix}assets[${index}]`, undefined, payload ? `${String(asset.path)} (${payload})` : asset.path);
    }
  });
  if (pack.validateFirst === true) row(out, `${prefix}validateFirst`, undefined, true);
  if (pack.submit === true) row(out, `${prefix}submit`, undefined, true);
  if (pack.publishImmediately === true) row(out, `${prefix}publishImmediately`, undefined, true);
}

/** Folder/lecture/link/todo counts for a proposed curriculum tree, the
 *  same shape curriculum_read reports for the current one. */
function countCurriculum(tree: unknown): {
  folders: number;
  lectures: number;
  links: number;
  todos: number;
  lectureNames: string[];
} {
  const counts = { folders: 0, lectures: 0, links: 0, todos: 0, lectureNames: [] as string[] };
  const walk = (nodes: unknown[]) => {
    for (const node of nodes) {
      if (!isRecord(node)) continue;
      if (node.type === "folder") {
        counts.folders += 1;
        walk(asArray(node.children));
      } else {
        counts.lectures += 1;
        if (typeof node.name === "string" && node.name) counts.lectureNames.push(node.name);
        counts.links += asArray(node.links).length;
        counts.todos += asArray(node.todos).length;
      }
    }
  };
  walk(asArray(tree));
  return counts;
}
