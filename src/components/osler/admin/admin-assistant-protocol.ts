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

/** `list_review_queue` -> `List review queue`: the fallback for a tool with
 *  no translated label, so the line still says what is running. */
export function humanizeToolName(tool: string): string {
  if (!TOOL_NAME.test(tool)) return "";
  const words = tool.split("_").filter(Boolean);
  if (!words.length) return "";
  return words.map((word, index) => (index === 0 ? word[0].toUpperCase() + word.slice(1) : word)).join(" ");
}
