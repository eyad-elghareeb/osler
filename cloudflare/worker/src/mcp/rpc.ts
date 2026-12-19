/**
 * MCP application layer: JSON-RPC 2.0 over the Streamable HTTP transport
 * (POST-only, no SSE — every tool here is request/response). Implements the
 * handshake, tools, and prompts; tool execution delegates to tools.ts.
 */

import { PROTOCOL_VERSION, PROMPTS, SERVER_INSTRUCTIONS, STUDENT_INSTRUCTIONS, SERVER_NAME, SERVER_VERSION } from "./instructions";
import { findTool, toolForScope, TOOLS, ALL_TOOLS, ToolError, type McpCtx, type McpResponseMode } from "./tools";

const JSON_RPC_VERSION = "2.0";

/**
 * Shared with mcp/index.ts, which enforces this while streaming the request
 * body (see readLimitedBody there) — this is the single source of truth for
 * the cap so the two layers can't drift out of sync.
 */
export const MAX_BODY_BYTES = 30_000_000;

/**
 * A JSON-RPC 2.0 payload may be a batch (a JSON array of requests). Without a
 * cap, a single HTTP request — which only counts once against the per-minute
 * rate limit — could carry an unbounded number of `tools/call` entries, each
 * triggering real D1/R2 work. That turns the batch array into a request-count
 * amplifier that bypasses rate limiting entirely. Capping it keeps the
 * worst-case cost of one HTTP request bounded and predictable.
 */
const MAX_BATCH_SIZE = 25;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: any;
}

function result(id: JsonRpcRequest["id"], result: unknown) {
  return { jsonrpc: JSON_RPC_VERSION, id, result };
}

function error(id: JsonRpcRequest["id"], code: number, message: string) {
  return { jsonrpc: JSON_RPC_VERSION, id, error: { code, message } };
}

export const ERR_PARSE = -32700;
export const ERR_METHOD = -32601;
export const ERR_PARAMS = -32602;

function toolText(value: unknown): string {
  // Compact JSON, not pretty-printed: every tool response is mirrored into the
  // text-content block clients actually read, and indentation roughly doubles
  // its tokens for zero information. Machine-readable clients use
  // structuredContent, which keeps the parsed value.
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** The `_meta` key a client may use to ask for a response shape per call. */
export const RESPONSE_MODE_META = "osler/response";

const RESPONSE_MODES: readonly McpResponseMode[] = ["both", "text", "structured"];

function parseResponseMode(raw: unknown): McpResponseMode | null {
  return typeof raw === "string" && (RESPONSE_MODES as readonly string[]).includes(raw) ? (raw as McpResponseMode) : null;
}

/** Per-call mode wins over the transport's header; anything unrecognised falls
 *  back to today's behaviour rather than failing a call over a hint. */
export function responseModeFor(ctx: McpCtx, params: any): McpResponseMode {
  return parseResponseMode(params?._meta?.[RESPONSE_MODE_META]) ?? ctx.responseMode ?? "both";
}

/** Shape one successful tools/call result.
 *
 *  `both` (default): the payload twice — text for every client, structuredContent
 *  for machine-readable ones. `text`: the payload once, no structuredContent.
 *  `structured`: structuredContent once, and a digest in the text block naming
 *  the size and top-level keys so a text-only reader can still tell what came
 *  back. Both opt-in shapes are roughly half the wire size of `both`. */
/** Shape one failed tools/call result. The message is never dropped: it is the
 *  only thing a text-only client can act on. */
export function shapeErrorResult(message: string, value: unknown, mode: McpResponseMode): Record<string, unknown> {
  if (mode === "text") return { content: [{ type: "text", text: message }], isError: true };
  return { content: [{ type: "text", text: message }], structuredContent: value, isError: true };
}

export function shapeCallResult(value: unknown, mode: McpResponseMode): Record<string, unknown> {
  if (mode === "text") return { content: [{ type: "text", text: toolText(value) }] };
  if (mode === "structured") {
    const digest = {
      compact: true,
      bytes: toolText(value).length,
      keys: value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value as Record<string, unknown>).slice(0, 20) : undefined,
      note: "Full result is in structuredContent (this client asked for the compact shape).",
    };
    return { content: [{ type: "text", text: JSON.stringify(digest) }], structuredContent: value };
  }
  return { content: [{ type: "text", text: toolText(value) }], structuredContent: value };
}

/** Handles one batch-or-single JSON-RPC payload. Returns null for pure notifications (→ HTTP 202). */
export async function handleRpc(ctx: McpCtx, body: unknown): Promise<unknown[] | unknown | null> {
  // JSON-RPC 2.0 §6: the response shape mirrors the request — a batch gets an
  // array, a single request gets a single object. Strict clients (Claude)
  // reject an array-wrapped single response, surfacing as "connected but
  // error" despite every HTTP status being 200.
  const isBatch = Array.isArray(body);
  const entries = isBatch ? body : [body];
  if (!entries.length) return [error(null, ERR_PARSE, "Empty batch")];
  if (entries.length > MAX_BATCH_SIZE) {
    return [error(null, ERR_PARAMS, `Batch too large — max ${MAX_BATCH_SIZE} requests per call, got ${entries.length}`)];
  }
  const responses: unknown[] = [];
  let sawNotification = false;
  for (const entry of entries as JsonRpcRequest[]) {
    if (!entry || entry.jsonrpc !== JSON_RPC_VERSION || typeof entry.method !== "string") {
      responses.push(error(entry?.id ?? null, ERR_PARSE, "Not a JSON-RPC 2.0 request"));
      continue;
    }
    const isNotification = entry.id === undefined || entry.id === null;
    if (isNotification && entry.method.startsWith("notifications/")) {
      sawNotification = true;
      continue;
    }
    try {
      const outcome = await dispatch(ctx, entry);
      if (outcome === NOTIFICATION_RESULT) {
        sawNotification = true;
        continue;
      }
      responses.push(isNotification ? null : result(entry.id, outcome));
    } catch (e: any) {
      if (isNotification) continue;
      const code = typeof e?.rpcCode === "number" ? e.rpcCode : e instanceof SyntaxError ? ERR_PARSE : -32000;
      responses.push(error(entry.id, code, String(e?.message ?? "Internal error")));
    }
  }
  // A payload made only of notifications produces no response at all (HTTP 202).
  const meaningful = responses.filter((r) => r !== null);
  if (!meaningful.length) return null;
  return isBatch ? meaningful : meaningful[0];
}

const NOTIFICATION_RESULT = Symbol("notification");

async function dispatch(ctx: McpCtx, req: JsonRpcRequest): Promise<unknown> {
  switch (req.method) {
    case "initialize":
      return {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false }, prompts: { listChanged: false }, logging: {} },
        serverInfo: { name: ctx.scope === "student" ? "osler-study-assistant" : SERVER_NAME, version: SERVER_VERSION },
        // The instructions body is scope-shaped: a student token gets the
        // study-assistant manual, authoring tokens get the content manual.
        instructions: ctx.scope === "student" ? STUDENT_INSTRUCTIONS : SERVER_INSTRUCTIONS,
      };
    case "ping":
      return {};
    case "tools/list":
      // Handlers are not serializable — advertise name/description/schema only.
      // Scope-filtered: a student token sees only the student suite, authoring
      // scopes see the full authoring/exam catalog (never the student suite).
      return {
        tools: ALL_TOOLS.filter((tool) => toolForScope(tool, ctx.scope)).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      };
    case "tools/call": {
      const name = typeof req.params?.name === "string" ? req.params.name : "";
      const tool = findTool(name);
      if (!tool || !toolForScope(tool, ctx.scope)) {
        // A different-scope tool reports the same shape as an unknown one to a
        // client that hard-codes a call, but the message makes the real reason
        // recoverable (mint a token with the right scope instead of debugging
        // the tool name).
        const exists = tool && ALL_TOOLS.some((t) => t.name === name);
        throw Object.assign(
          new Error(exists ? `Tool '${name}' requires a different token scope (this token is '${ctx.scope}')` : `Unknown tool: ${name}`),
          { rpcCode: ERR_METHOD },
        );
      }
      // Tool-logic failures are results with isError:true so the agent can
      // read and react to them; only protocol problems become JSON-RPC errors.
      let value: unknown;
      try {
        value = await tool.run(ctx, req.params?.arguments ?? {});
      } catch (e) {
        if (!(e instanceof ToolError)) throw e;
        value = { error: e.message };
        // Errors follow the same switch: the message always travels as text
        // (it is the part every client shows), and structuredContent rides
        // along unless the client asked for text only. In `structured` mode the
        // message IS the whole payload, so it stays verbatim rather than being
        // replaced by a digest of itself.
        return shapeErrorResult(e.message, value, responseModeFor(ctx, req.params));
      }
      // Both shapes by default: text content for maximal client compatibility,
      // structuredContent for clients that prefer machine-readable results. A
      // client can ask for one or the other (see shapeCallResult).
      return shapeCallResult(value, responseModeFor(ctx, req.params));
    }
    case "prompts/list":
      // Prompt templates drive authoring tour flows; the student scope gets an
      // empty catalog (capabilities already listChanged:false, so callers don't
      // wait for a change event).
      return {
        prompts: ctx.scope === "student" ? [] : PROMPTS.map(({ name, title, description, arguments: args }) => ({
          name,
          title,
          description,
          arguments: args.map(({ name: n, description: d, required }) => ({ name: n, description: d, required: !!required })),
        })),
      };
    case "prompts/get": {
      const prompt = PROMPTS.find((p) => p.name === req.params?.name);
      if (!prompt || ctx.scope === "student") {
        throw Object.assign(new Error(prompt ? "Prompt templates require a content_admin or admin token scope" : "Unknown prompt"), { rpcCode: ERR_METHOD });
      }
      const args: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.params?.arguments ?? {})) args[k] = String(v ?? "");
      return {
        description: prompt.description,
        messages: [
          {
            role: "user",
            content: { type: "text", text: prompt.build(args) },
          },
        ],
      };
    }
    default:
      throw Object.assign(new Error(`Method not supported: ${req.method}`), { rpcCode: ERR_METHOD });
  }
}
