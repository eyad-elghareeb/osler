/**
 * The PDF question parsers, shared with the Worker rather than copied.
 *
 * `parseMcqText` / `parseWrittenText` live in
 * `cloudflare/worker/src/mcp/pdf-structure.ts`: pure text heuristics with no
 * dependencies, already exercised by the Worker suite
 * (`src/__tests__/mcp-pdf.test.ts`) and by the MCP tools `parse_qbank_pdf` and
 * `parse_written_pdf`. The Content Studio imports that module directly, so the
 * in-app import produces exactly the draft the MCP path produces — a second
 * copy would drift the moment either side is touched.
 *
 * Only the PDF *text layer* differs between the two paths: the Worker uses
 * `unpdf` (`mcp/pdf-text.ts`), the browser uses `./pdf-text.ts`, and both hand
 * the same `pages: string[]` to these parsers.
 */

export { parseMcqText, parseWrittenText } from "../../../../cloudflare/worker/src/mcp/pdf-structure";

export type {
  DraftMcq,
  DraftRubricItem,
  DraftWrittenPrompt,
  McqParseResult,
  WrittenParseResult,
} from "../../../../cloudflare/worker/src/mcp/pdf-structure";
