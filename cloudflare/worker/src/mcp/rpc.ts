/**
 * MCP application layer: JSON-RPC 2.0 over the Streamable HTTP transport
 * (POST-only, no SSE — every tool here is request/response). Implements the
 * handshake, tools, and prompts; tool execution delegates to tools.ts.
 */

import { PROTOCOL_VERSION, PROMPTS, SERVER_INSTRUCTIONS, STUDENT_INSTRUCTIONS, SERVER_NAME, SERVER_VERSION } from "./instructions";
import { bindingRefusal, findTool, toolForScope, unknownToolArgument, workspaceWriteRefusal, TOOLS, ALL_TOOLS, ToolError, type McpCtx, type McpResponseMode } from "./tools";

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The canonical spelling of the first envelope field sent under a case
 *  variant, or null. Checked at the envelope level only: tool
 *  `arguments` are arbitrary caller data (a content pack may carry a
 *  "Name" key as data), so the body-wide known-field scan must not
 *  learn these names — but `Params`/`Arguments` beside the exact
 *  spelling the dispatcher reads was silently ignored, and the call
 *  ran on the defaults the variant was meant to replace. */
function caseVariantField(obj: Record<string, unknown>, canonical: readonly string[]): string | null {
  const byLower = new Map(canonical.map((name) => [name.toLowerCase(), name] as const));
  for (const key of Object.keys(obj)) {
    const exact = byLower.get(key.toLowerCase());
    if (exact !== undefined && exact !== key) return exact;
  }
  return null;
}

/** Validate the envelope before anything executes. Returns the refusal
 *  message, or null when the entry may dispatch. The shape this
 *  replaces treated a missing or null id as a notification for EVERY
 *  method, so a tools/call with no id ran the tool and suppressed the
 *  response — a mutation the caller never saw succeed, inviting a
 *  duplicate retry — and handed a non-object `arguments` to the tool
 *  (or replaced null with {}), running it on defaults. Absent stays
 *  absent: notifications are the one id-less request, and omitted
 *  params/arguments keep their defaults. */
function envelopeRefusal(entry: unknown): string | null {
  if (!isPlainObject(entry)) return "Not a JSON-RPC 2.0 request";
  const variant = caseVariantField(entry, ["jsonrpc", "id", "method", "params"]);
  if (variant) return `JSON-RPC field must use its exact spelling "${variant}"`;
  if (entry.jsonrpc !== JSON_RPC_VERSION || typeof entry.method !== "string") {
    return "Not a JSON-RPC 2.0 request";
  }
  // `undefined` is how an absent key arrives from an in-process caller;
  // JSON.parse never produces it, so it reads as absent, not present.
  if (entry.id === undefined) {
    if (!entry.method.startsWith("notifications/")) {
      return `id is required for ${entry.method} — only notifications/* requests omit it`;
    }
  } else if (typeof entry.id !== "string" && !(typeof entry.id === "number" && Number.isFinite(entry.id))) {
    return "id must be a string or a number";
  }
  if (entry.params !== undefined && !isPlainObject(entry.params)) {
    return "params must be an object";
  }
  if ((entry.method === "tools/call" || entry.method === "prompts/get") && isPlainObject(entry.params)) {
    const paramsVariant = caseVariantField(entry.params, ["name", "arguments"]);
    if (paramsVariant) return `params field must use its exact spelling "${paramsVariant}"`;
  }
  return null;
}

interface Refusal {
  message: string;
  code: number;
  /** A tool-level refusal (isError result) when dispatched singly,
   *  rather than a protocol error. In a batch it still refuses the
   *  whole batch as a JSON-RPC error, like every preflight refusal:
   *  nothing in the batch may run. */
  toolError?: boolean;
}

/** The tools/call refusals knowable without running the tool, or the
 *  tool itself. Dispatch throws from this and the batch preflight
 *  reads it, so a refusal discovered in one place cannot be missing
 *  from the other. */
function checkToolCall(ctx: McpCtx, params: any): { tool: NonNullable<ReturnType<typeof findTool>> } | { refusal: Refusal } {
  if (typeof params?.name !== "string" || !params.name) {
    return { refusal: { message: "params.name must be the tool name string", code: ERR_PARAMS } };
  }
  const name = params.name;
  // Present-but-not-an-object arguments used to reach the tool (or
  // become {} when null), so it ran on defaults the caller never
  // chose. Omitted arguments stay {} — no-arg tools rely on it.
  if (params && params.arguments !== undefined && !isPlainObject(params.arguments)) {
    return { refusal: { message: "params.arguments must be an object", code: ERR_PARAMS } };
  }
  const tool = findTool(name);
  if (!tool || !toolForScope(tool, ctx.scope, ctx.binding)) {
    // A different-scope tool reports the same shape as an unknown one to a
    // client that hard-codes a call, but the message makes the real reason
    // recoverable (mint a token with the right scope instead of debugging
    // the tool name).
    const exists = tool && ALL_TOOLS.some((t) => t.name === name);
    return { refusal: { message: exists ? `Tool '${name}' requires a different token scope (this token is '${ctx.scope}')` : `Unknown tool: ${name}`, code: ERR_METHOD } };
  }
  // An argument the schema does not name is knowable without running
  // anything, so it belongs to the preflight: the authoring, exam
  // and folder-icon suites used to ignore a typo and answer ok doing
  // something else, and the admin/student suites refused only while
  // their entry executed — after earlier batch entries had run.
  const unknown = unknownToolArgument(tool, params.arguments);
  if (unknown) return { refusal: { message: unknown, code: ERR_PARAMS, toolError: true } };
  // A workspace write on a request that selected no workspace is
  // knowable here too, so a batch containing one refuses whole
  // instead of running its earlier entries into the fallback cohort.
  const workspace = workspaceWriteRefusal(ctx, tool.name);
  if (workspace) return { refusal: { message: workspace, code: ERR_PARAMS, toolError: true } };
  const bound = bindingRefusal(ctx, tool.name);
  if (bound) return { refusal: { message: bound, code: ERR_PARAMS, toolError: true } };
  return { tool };
}

/** The prompts/get refusals knowable without building the prompt, or
 *  the prompt and its validated string arguments. */
function checkPromptGet(ctx: McpCtx, params: any): { prompt: (typeof PROMPTS)[number]; args: Record<string, string> } | { refusal: Refusal } {
  if (typeof params?.name !== "string" || !params.name) {
    return { refusal: { message: "params.name must be the prompt name string", code: ERR_PARAMS } };
  }
  const prompt = PROMPTS.find((p) => p.name === params.name);
  if (!prompt || ctx.scope === "student") {
    return { refusal: { message: prompt ? "Prompt templates require a content_admin or admin token scope" : "Unknown prompt", code: ERR_METHOD } };
  }
  if (params && params.arguments !== undefined && !isPlainObject(params.arguments)) {
    return { refusal: { message: "params.arguments must be an object", code: ERR_PARAMS } };
  }
  const args: Record<string, string> = {};
  for (const [k, v] of Object.entries(params.arguments !== undefined ? params.arguments : {})) {
    // String(v) baked "[object Object]" or a joined array into the
    // prompt the agent then acted on; a prompt argument is a string
    // or it is refused naming the argument.
    if (typeof v !== "string") return { refusal: { message: `params.arguments.${k} must be a string`, code: ERR_PARAMS } };
    args[k] = v;
  }
  return { prompt, args };
}

const KNOWN_METHODS = new Set(["initialize", "ping", "tools/list", "tools/call", "prompts/list", "prompts/get"]);

/** Every refusal dispatch would raise for this entry without running
 *  anything, or null when it may dispatch. Assumes envelopeRefusal
 *  already passed. A tool's own failure is NOT here: only execution
 *  can know it, and it answers per entry as isError. */
function dispatchRefusal(ctx: McpCtx, entry: Record<string, unknown>): Refusal | null {
  if (entry.id === undefined) return null; // notification, envelope-proved
  if (entry.method === "tools/call") {
    const checked = checkToolCall(ctx, entry.params);
    return "refusal" in checked ? checked.refusal : null;
  }
  if (entry.method === "prompts/get") {
    const checked = checkPromptGet(ctx, entry.params);
    return "refusal" in checked ? checked.refusal : null;
  }
  if (!KNOWN_METHODS.has(entry.method as string)) {
    return { message: `Method not supported: ${entry.method}`, code: ERR_METHOD };
  }
  return null;
}

function throwRefusal(refusal: Refusal): never {
  throw Object.assign(new Error(refusal.message), { rpcCode: refusal.code });
}

/** Why a batch as a whole must not dispatch, per entry, or null when
 *  every entry may run. Entries used to dispatch one by one as they
 *  were validated, so a batch whose later entry was refused had
 *  already executed its earlier tools/call entries — the caller saw
 *  an error, retried the batch whole, and ran those mutations twice.
 *  And two entries carrying the same id both executed and answered
 *  under that one id, so no client could tell which response
 *  belonged to which call. The batch is therefore validated whole
 *  before anything dispatches: a refused entry or a repeated id
 *  (exact value and type — 1 and "1" are distinct ids) refuses the
 *  batch, nothing in it runs, and every addressed entry is told
 *  whether it was the refusal or merely not executed because of it.
 *  Notifications carry no id and get no response either way. Round 92
 *  widened the preflight past the envelope: the refusals dispatch
 *  raises deterministically (unknown/out-of-scope tool or prompt,
 *  non-object arguments, unknown method) were still discovered entry
 *  by entry after earlier entries had executed, so a batch ending in
 *  a typo ran its earlier mutations and a corrected retry ran them
 *  twice. */
function batchRefusals(ctx: McpCtx, entries: unknown[]): (Refusal | null)[] | null {
  const refusals: (Refusal | null)[] = entries.map((entry) => {
    const envelope = envelopeRefusal(entry);
    if (envelope) return { message: envelope, code: envelope.startsWith("Not a JSON-RPC") ? ERR_PARSE : ERR_PARAMS };
    return dispatchRefusal(ctx, entry as Record<string, unknown>);
  });
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  entries.forEach((entry, index) => {
    if (refusals[index] !== null || !isPlainObject(entry) || entry.id === undefined) return;
    const key = `${typeof entry.id}:${String(entry.id)}`;
    if (seen.has(key)) duplicated.add(key);
    else seen.add(key);
  });
  if (duplicated.size === 0 && refusals.every((refusal) => refusal === null)) return null;
  return entries.map((entry, index) => {
    if (refusals[index] !== null) return refusals[index];
    if (!isPlainObject(entry) || entry.id === undefined) return null;
    if (duplicated.has(`${typeof entry.id}:${String(entry.id)}`)) {
      // Name the id only when short: it already rides back in the
      // response's own id field, and echoing a megabyte-long string
      // id in the message too would double it for nothing.
      const named = String(entry.id).length <= 64 ? ` ${JSON.stringify(entry.id)}` : "";
      return { message: `duplicate id${named} in batch — ids must be unique so responses can be told apart; this request was not executed, and neither was any other in the batch`, code: ERR_PARAMS };
    }
    return { message: "batch refused — this request was not executed, and neither was any other in the batch", code: ERR_PARAMS };
  });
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
  if (isBatch) {
    const refusals = batchRefusals(ctx, entries);
    if (refusals !== null) {
      const refused: unknown[] = [];
      entries.forEach((entry, index) => {
        const refusal = refusals[index];
        if (refusal === null) return;
        const id = isPlainObject(entry) && (typeof entry.id === "string" || typeof entry.id === "number") ? entry.id : null;
        refused.push(error(id, refusal.code, refusal.message));
      });
      return refused;
    }
  }
  const responses: unknown[] = [];
  let sawNotification = false;
  for (const entry of entries as JsonRpcRequest[]) {
    const refusal = envelopeRefusal(entry);
    if (refusal) {
      const id = isPlainObject(entry) && (typeof entry.id === "string" || typeof entry.id === "number") ? entry.id : null;
      responses.push(error(id, refusal.startsWith("Not a JSON-RPC") ? ERR_PARSE : ERR_PARAMS, refusal));
      continue;
    }
    const isNotification = entry.id === undefined;
    if (isNotification) {
      // envelopeRefusal already proved this is a notifications/* method.
      sawNotification = true;
      continue;
    }
    try {
      const outcome = await dispatch(ctx, entry);
      if (outcome === NOTIFICATION_RESULT) {
        sawNotification = true;
        continue;
      }
      responses.push(result(entry.id, outcome));
    } catch (e: any) {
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
        tools: ALL_TOOLS.filter((tool) => toolForScope(tool, ctx.scope, ctx.binding)).map(({ name, description, inputSchema }) => ({
          name,
          description,
          // The dispatcher refuses an argument the schema does not
          // name; advertise the closed schema it enforces.
          inputSchema: { ...inputSchema, additionalProperties: false as const },
        })),
      };
    case "tools/call": {
      const checked = checkToolCall(ctx, req.params);
      if ("refusal" in checked) {
        // Singly, an unknown argument answers in the isError shape
        // the admin/student handlers already used; only a batch
        // turns it into a protocol error (see Refusal.toolError).
        if (checked.refusal.toolError) {
          return shapeErrorResult(checked.refusal.message, { error: checked.refusal.message }, responseModeFor(ctx, req.params));
        }
        throwRefusal(checked.refusal);
      }
      const tool = checked.tool;
      // Tool-logic failures are results with isError:true so the agent can
      // read and react to them; only protocol problems become JSON-RPC errors.
      let value: unknown;
      try {
        value = await tool.run(ctx, req.params.arguments !== undefined ? req.params.arguments : {});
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
      const checked = checkPromptGet(ctx, req.params);
      if ("refusal" in checked) throwRefusal(checked.refusal);
      const { prompt, args } = checked;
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
