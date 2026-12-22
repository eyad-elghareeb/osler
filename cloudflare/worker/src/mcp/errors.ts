/**
 * The one tool-logic error type.
 *
 * It lives in its own leaf module so a tool module can import it without
 * importing `./tools` — the registry that imports the tool modules back. The
 * cycle was not academic: with `folder-icon-tools.ts` as the entry point,
 * `tools.ts` spread the not-yet-initialised `FOLDER_ICON_TOOLS` and every MCP
 * tool died at import time. Nothing in this file may import anything.
 */

/** Tool-logic failure surfaced to the agent as an isError tool result. */
export class ToolError extends Error {}
