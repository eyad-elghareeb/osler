/**
 * The admin assistant's streamed turn, as pure functions.
 *
 * The route answers a `stream: true` turn as NDJSON: one status line as each
 * phase starts (`thinking`, then the name of each read tool as it runs), and
 * one closing line carrying the same result object the unstreamed route
 * answers with. A status line names a tool and nothing else - never its
 * arguments - and this parser keeps it that way on the way in: a line that
 * tries to carry more than a phase and a tool name is dropped, not rendered.
 *
 * No imports, so `scripts/test-admin-assistant-status.mjs` can load the exact
 * module the browser runs.
 */

/** What the assistant is doing right now, for the waiting line. */
export type AssistantActivity =
  | { phase: "thinking" }
  | { phase: "tool"; tool: string; kind: "read" | "write" };

export type AssistantStreamLine =
  | { type: "status"; activity: AssistantActivity }
  | { type: "result"; result: unknown }
  | { type: "error"; error: string; status?: number };

/** Tool names are catalogue identifiers, not free text. Anything else on a
 *  status line is not a tool name and does not reach the screen. */
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** One NDJSON line to what it means, or null when it means nothing here:
 *  keep-alives, malformed frames and shapes this client does not know are
 *  ignored rather than breaking the turn they rode in on. */
export function parseAssistantStreamLine(line: string): AssistantStreamLine | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let frame: Record<string, unknown>;
  try {
    frame = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!frame || typeof frame !== "object") return null;

  if (frame.type === "status" && frame.phase === "thinking") {
    return { type: "status", activity: { phase: "thinking" } };
  }
  if (
    frame.type === "status" &&
    frame.phase === "tool" &&
    typeof frame.tool === "string" &&
    TOOL_NAME.test(frame.tool) &&
    (frame.kind === "read" || frame.kind === "write")
  ) {
    // Only the name and kind survive, whatever else the line carried.
    return { type: "status", activity: { phase: "tool", tool: frame.tool, kind: frame.kind } };
  }
  if (frame.type === "result" && frame.result && typeof frame.result === "object") {
    return { type: "result", result: frame.result };
  }
  if (frame.type === "error" && typeof frame.error === "string" && frame.error) {
    return {
      type: "error",
      error: frame.error,
      status: typeof frame.status === "number" ? frame.status : undefined,
    };
  }
  return null;
}

/**
 * The tools with a readable, translated status label
 * (`admin.assistant.tool.<name>` in the admin dictionaries).
 *
 * This mirrors the worker's catalogue, and a test re-derives that catalogue
 * from `cloudflare/worker/src/mcp/tools.ts` so a tool added there fails here
 * until it is labelled. A name missing anyway - an older client against a
 * newer worker - falls back to the humanised identifier, never a blank.
 */
export const LABELLED_ASSISTANT_TOOLS: ReadonlySet<string> = new Set([
  "list_content_objects",
  "get_content_object",
  "bulk_get_content_objects",
  "stage_upload",
  "list_uploads",
  "delete_upload",
  "create_content_draft",
  "update_draft_body",
  "bulk_update_draft_bodies",
  "patch_draft_body",
  "download_folder",
  "export_content_packs",
  "import_content_packs",
  "upload_asset",
  "delete_asset",
  "validate_content",
  "bulk_validate",
  "parse_pdf",
  "parse_qbank_pdf",
  "parse_written_pdf",
  "submit_for_review",
  "bulk_submit_for_review",
  "bulk_set_titles",
  "bulk_set_target_paths",
  "read_content_file",
  "list_content_files",
  "create_content_pack",
  "bulk_create_content_packs",
  "duplicate_content_object",
  "publish_content",
  "approve_content",
  "bulk_approve_content",
  "reject_content",
  "bulk_reject_content",
  "get_object_diff",
  "unpublish_content",
  "delete_content_object",
  "bulk_delete_content_objects",
  "update_published_content",
  "patch_published_content",
  "set_review_weight",
  "sync_draft_from_published",
  "get_content_manifest",
  "smart_update_manifest",
  "verify_prefix",
  "backfill_folder",
  "adopt_folder",
  "copy_prefix",
  "regenerate_manifest_folder",
  "get_article_details",
  "update_article_metadata",
  "search_content",
  "read_config",
  "update_config",
  "curriculum_read",
  "curriculum_write",
  "get_instance_overview",
  "list_review_queue",
  "get_audit_trail",
  "get_analytics_overview",
  "get_js_errors",
  "list_tickets",
  "get_ticket",
  "update_ticket",
  "get_content_version",
]);

/** The i18n key for a tool's status label, or null when it has none yet. */
export function assistantToolLabelKey(tool: string): string | null {
  return LABELLED_ASSISTANT_TOOLS.has(tool) ? `admin.assistant.tool.${tool}` : null;
}

/**
 * The reversible actions and their inverses, mirrored from the worker's
 * UNDO_INVERSE_TOOLS (cloudflare/worker/src/ai-assistant.ts). The worker is
 * the authority - it alone mints undo tokens, and only for these - but the
 * client re-checks the offer it was handed, so a response claiming an undo
 * for a delete (or an inverse that is not the allowlisted one) is dropped
 * instead of rendered as a button. A test re-derives both lists from
 * source so they cannot drift apart quietly.
 */
export const UNDO_INVERSE_TOOLS: Readonly<Record<string, string>> = {
  publish_content: "unpublish_content",
  approve_content: "unpublish_content",
  unpublish_content: "publish_content",
  set_review_weight: "set_review_weight",
  update_ticket: "update_ticket",
};

/** An undo offer: an ordinary proposal for the inverse call, plus which
 *  executed tool it reverses and when its token expires. Confirming it is
 *  the same signed confirmation as any proposal - the Undo button only
 *  opens that card, it never runs the inverse itself. */
export interface AssistantUndoProposal {
  kind: "proposal";
  token: string;
  tool: string;
  args: Record<string, unknown>;
  summary: string;
  call: { name: string; arguments: Record<string, unknown> };
  undoOf: string;
  expiresAt: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * A confirm response's undo field to an offer the window may show, or null.
 * Anything malformed, expired, or outside the reversible allowlist is
 * refused here rather than rendered: no button is better than a button
 * whose token the server will only reject - or worse, one it would not.
 */
export function parseUndoProposal(value: unknown, now: number = Date.now()): AssistantUndoProposal | null {
  if (!isPlainRecord(value)) return null;
  const { token, tool, args, summary, call, undoOf, expiresAt } = value;
  if (value.kind !== "proposal") return null;
  if (typeof token !== "string" || !token) return null;
  if (typeof tool !== "string" || !TOOL_NAME.test(tool)) return null;
  if (typeof undoOf !== "string" || UNDO_INVERSE_TOOLS[undoOf] !== tool) return null;
  if (!isPlainRecord(args)) return null;
  if (typeof summary !== "string" || !summary) return null;
  if (!isPlainRecord(call) || call.name !== tool || !isPlainRecord(call.arguments)) return null;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= now) return null;
  return {
    kind: "proposal",
    token,
    tool,
    args,
    summary,
    call: { name: tool, arguments: call.arguments },
    undoOf,
    expiresAt,
  };
}

/** `list_review_queue` -> `List review queue`: the fallback for a tool with
 *  no translated label, so the line still says what is running. */
export function humanizeToolName(tool: string): string {
  if (!TOOL_NAME.test(tool)) return "";
  const words = tool.split("_").filter(Boolean);
  if (!words.length) return "";
  return words.map((word, index) => (index === 0 ? word[0].toUpperCase() + word.slice(1) : word)).join(" ");
}

/* ── The proposal preview: before/after on the confirmation card ─────────
 *
 * The worker builds the preview while the write waits (current values
 * fetched with read tools) and sends it beside the signed call. It is
 * display only - confirming runs the signed arguments - so this parser
 * treats it as untrusted shape: known kinds, capped rows, capped text, and
 * note codes from a fixed list the window can translate. A worker that
 * predates the preview sends none, and the card falls back to the raw
 * arguments exactly as it did before. */

export type AssistantPreviewKind = "create" | "update" | "delete" | "action";

export interface AssistantPreviewChange {
  label: string;
  before: string | null;
  after: string | null;
  beforeHidden?: true;
  afterHidden?: true;
  /** Full values differ although the capped display text reads the same. */
  changed?: true;
}

export const ASSISTANT_PREVIEW_NOTE_CODES = [
  "irreversible",
  "dryRun",
  "secondConfirmation",
  "tracksCleared",
  "moreChanges",
  "bodyFromUpload",
  "assetExistenceUnknown",
  "matchByPublishedKey",
  "pendingCandidateAlsoUpdated",
  "currentTruncated",
  "noDifference",
  "liveCopyUnavailable",
  "curriculumTreeReplaced",
  "lecturesListTruncated",
  "importTitleNotApplied",
] as const;

export type AssistantPreviewNoteCode = (typeof ASSISTANT_PREVIEW_NOTE_CODES)[number];

export interface AssistantPreview {
  kind: AssistantPreviewKind;
  changes: AssistantPreviewChange[];
  notes: Array<{ code: AssistantPreviewNoteCode; count?: number }>;
  currentAvailable: boolean;
}

const PREVIEW_KINDS: ReadonlySet<string> = new Set(["create", "update", "delete", "action"]);
const PREVIEW_NOTE_CODES: ReadonlySet<string> = new Set(ASSISTANT_PREVIEW_NOTE_CODES);

function previewText(value: unknown): string | null {
  return typeof value === "string" ? value.slice(0, 1_000) : null;
}

/** The preview as sent, or null when it is not one this client can show. */
export function parseAssistantPreview(value: unknown): AssistantPreview | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.kind !== "string" || !PREVIEW_KINDS.has(raw.kind)) return null;
  if (!Array.isArray(raw.changes)) return null;
  const changes: AssistantPreviewChange[] = [];
  for (const entry of raw.changes.slice(0, 60)) {
    if (!entry || typeof entry !== "object") continue;
    const change = entry as Record<string, unknown>;
    if (typeof change.label !== "string" || !change.label) continue;
    changes.push({
      label: change.label.slice(0, 200),
      before: previewText(change.before),
      after: previewText(change.after),
      ...(change.beforeHidden === true ? { beforeHidden: true as const } : {}),
      ...(change.afterHidden === true ? { afterHidden: true as const } : {}),
      ...(change.changed === true ? { changed: true as const } : {}),
    });
  }
  const notes: AssistantPreview["notes"] = [];
  if (Array.isArray(raw.notes)) {
    for (const entry of raw.notes.slice(0, 12)) {
      if (!entry || typeof entry !== "object") continue;
      const note = entry as Record<string, unknown>;
      if (typeof note.code !== "string" || !PREVIEW_NOTE_CODES.has(note.code)) continue;
      notes.push({
        code: note.code as AssistantPreviewNoteCode,
        ...(typeof note.count === "number" && Number.isFinite(note.count)
          ? { count: Math.max(0, Math.floor(note.count)) }
          : {}),
      });
    }
  }
  return {
    kind: raw.kind as AssistantPreviewKind,
    changes,
    notes,
    currentAvailable: raw.currentAvailable === true,
  };
}

/** Field names whose values the card never shows, even in the raw
 *  arguments kept for audit. Mirrors the worker preview's rule. */
const SENSITIVE_ARG_TOKENS = new Set([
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

/** Token-matched like the worker: signingKey / accessKey / a bare key /
 *  auth / bearer / session hide, author does not, and the student-file
 *  publishedKey identity stays readable. A bare `key` argument holding a
 *  content-files/ path is that same identity (the published-file tools),
 *  not a credential. */
function isSensitiveArgKey(key: string, value: unknown): boolean {
  const tokens = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (tokens.some((token) => SENSITIVE_ARG_TOKENS.has(token))) return true;
  if (!tokens.includes("key")) return false;
  const joined = tokens.join(" ");
  if (tokens.slice(-2).join(" ") === "published key" || tokens.slice(-3).join(" ") === "published r2 key") return false;
  if (
    joined === "key" &&
    typeof value === "string" &&
    (value.startsWith("content-files/") || value.startsWith("content-manifests/"))
  ) {
    return false;
  }
  return true;
}

/** The raw arguments as the card may show them: structure and values for
 *  audit, with credential-shaped fields and data-URI payloads removed.
 *  Display only - the signed arguments on the server are untouched. */
export function redactProposalArgsForDisplay(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    const dataUri = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(value);
    if (dataUri) {
      const payload = dataUri[3] ?? "";
      const bytes = dataUri[2]
        ? Math.floor((payload.replace(/\s+/g, "").length * 3) / 4)
        : payload.length;
      return `data:${dataUri[1] || "application/octet-stream"} (~${bytes} B)`;
    }
    return value
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer •••")
      .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, "•••");
  }
  if (!value || typeof value !== "object") return value;
  // Past the walk depth the subtree is replaced, never passed through.
  if (depth > 8) return "•••";
  if (Array.isArray(value)) return value.map((entry) => redactProposalArgsForDisplay(entry, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
      key,
      isSensitiveArgKey(key, entry) ? "•••" : redactProposalArgsForDisplay(entry, depth + 1),
    ]),
  );
}
