/**
 * Direct file uploads for the MCP server — POST /v1/mcp/upload.
 *
 * The MCP transport is JSON-RPC over JSON, so a pack body can only arrive
 * inline — which means the whole file passes through the operator's model
 * context on the way in and back out again. This route is the direct path:
 * the client PUT/POSTs the file bytes straight from disk, the server stages
 * them outside every published keyspace, and the pack tools then quote the
 * returned upload id instead of inline text.
 *
 *   curl -X POST https://host/v1/mcp/upload \
 *        -H "Authorization: Bearer osler_mcp_..." \
 *        -F "file=@cardio-pack.json"
 *   → { "ok": true, "uploadId": "…", "filename": "cardio-pack.json", … }
 *
 *   create_content_pack({ contentType: "quiz", title: "Cardio",
 *                         bodyUploadId: "<uploadId>" })
 *
 * Auth is the same bearer API token the MCP itself uses. Staging is
 * owner-bound: the bytes live under the uploader's own folder, so one
 * operator can never read or reference another's staged file. The
 * route is the tools' twin and carries their gates: token binding
 * (batch/semester/permission groups) on every method, and human
 * approval on DELETE, exactly as delete_upload parks for one.
 */

import type { RateLimitBucket } from "../rate-buckets";
import { verifyApiToken } from "./auth";
import { bindingAllowsTool, bindingWorkspaceRefusal } from "./token-binding";
import { consumeApproval, createApproval } from "./approvals";
import { cohortOf, namedWorkspaceSemester, workspaceIsExplicit, workspaceIsNamed } from "./approval-gate";
import { ImageTooLargeError } from "../image-probe";
import { MAX_UPLOAD_BYTES, collectListedObjects, deleteUpload, listUploads, stageUpload, stagedUploadApprovalFacts, type UploadStore } from "./uploads";
import { readBinaryBody } from "../upload-multipart";

export interface UploadRouteDeps {
  json(body: unknown, status: number, origin: string, log: any): Response;
  /** Shared rate-limit gate (per-IP "admin" bucket, per-token "mcp_token"). */
  rateLimit(key: string, bucket: RateLimitBucket): boolean;
  auditLog(env: any, actorId: string, action: string, targetId: string | null, detail: Record<string, unknown> | null): Promise<void>;
}

/** The R2 binding seen through the staging interface. */
function envUploadStore(env: any): UploadStore {
  return {
    put: async (key, bytes, contentType) => {
      await env.CONTENT.put(key, bytes as any, { httpMetadata: { contentType } });
    },
    getBytes: async (key) => {
      const obj = await env.CONTENT.get(key);
      if (!obj) return null;
      return new Uint8Array(await obj.arrayBuffer());
    },
    remove: async (key) => {
      await env.CONTENT.delete(key);
    },
    list: async (prefix) =>
      // Paginated: the per-owner cap (1000 files) exceeds one listing
      // page, so a single page would undercount the cap check and hide
      // uploads from the listing.
      collectListedObjects(async (cursor) => {
        const listed: any = await env.CONTENT.list({ prefix, limit: 1000, cursor });
        return {
          objects: (listed?.objects ?? []).map((o: any) => ({ key: String(o.key), size: Number(o.size) || 0, uploaded: Number(o.uploaded) || 0 })),
          truncated: !!listed?.truncated,
          cursor: listed?.cursor,
        };
      }),
  };
}

/** Read the uploaded file out of the request — multipart (`file` field) or a
 *  raw body with the name in the query string. */
async function readUploadBody(request: Request, url: URL): Promise<{ filename: string; bytes: Uint8Array; contentType: string }> {
  const contentType = request.headers.get("content-type") ?? "";
  const declared = Number(request.headers.get("content-length") || "0");
  if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES + 64_000) {
    throw new Error(`Request body is too large — the staging cap is ${MAX_UPLOAD_BYTES} bytes`);
  }
  if (contentType.includes("multipart/form-data")) {
    // A multipart body is parsed WHOLE, so it must not be handed to
    // formData() before its size is known: a 100 MB upload would be
    // buffered in memory before the cap could reject it. Read it under the
    // cap first (streamed, so an oversized body is refused as it arrives),
    // then parse the multipart envelope out of the bounded buffer.
    const raw = await readBinaryBody(request, MAX_UPLOAD_BYTES + 64_000);
    const bounded = new Request("https://mcp.invalid/upload", {
      method: "POST",
      headers: { "content-type": contentType },
      body: raw,
    });
    let form: FormData;
    try {
      form = await bounded.formData();
    } catch {
      throw new Error("Malformed multipart body");
    }
    // Exactly one file part, under its exact name. `form.get` reads
    // first-value-wins, so two `file` parts staged the first and
    // silently dropped the second, `file` beside its `upload` alias
    // dropped the alias, and a `File` part beside `file` vanished —
    // the caller believed the dropped bytes were staged. Extra text
    // fields stay ignored; an extra file part never does.
    let file: File | null = null;
    let fileField = "";
    for (const [name, entry] of form.entries()) {
      const lower = name.toLowerCase();
      if (lower === "file" || lower === "upload") {
        if (name !== lower) {
          throw new Error(`multipart field must use its exact spelling '${lower}'`);
        }
        if (typeof entry === "string") throw new Error("multipart body needs a 'file' field");
        if (file) {
          throw new Error(
            name === fileField
              ? `multipart '${name}' must appear once — send exactly one file part`
              : "multipart body must carry exactly one file part ('file' or 'upload', not both)",
          );
        }
        file = entry as File;
        fileField = name;
      } else if (typeof entry !== "string") {
        const named = /^[A-Za-z0-9_-]{1,64}$/.test(name) ? ` '${name}'` : "";
        throw new Error(`multipart body must carry exactly one file part, in the 'file' field — unexpected file field${named}`);
      }
    }
    if (!file) throw new Error("multipart body needs a 'file' field");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const filename = file.name || url.searchParams.get("filename") || "upload.json";
    return { filename, bytes, contentType: file.type || contentType };
  }
  const bytes = await readBinaryBody(request, MAX_UPLOAD_BYTES);
  const filename = url.searchParams.get("filename") || "upload.json";
  return { filename, bytes, contentType };
}

/**
 * Handles one upload request: POST stages a file, GET lists the caller's
 * staged files, DELETE removes one.
 */
export async function handleMcpUploadRequest(
  request: Request,
  env: any,
  origin: string,
  log: any,
  ip: string,
  deps: UploadRouteDeps,
): Promise<Response> {
  const url = new URL(request.url);
  if (!deps.rateLimit(ip, "admin")) return deps.json({ error: "Too many requests" }, 429, origin, log);

  const auth = await verifyApiToken(env, request);
  if (!auth) {
    return deps.json(
      { error: "Valid API token required (Authorization: Bearer osler_mcp_...)" },
      401,
      origin,
      log,
    );
  }
  // Staging is an authoring-surface affordance: a student token must not be
  // able to park bytes on the instance.
  if (auth.scope === "student") {
    return deps.json({ error: "File uploads require a content_admin or admin token" }, 403, origin, log);
  }
  if (!deps.rateLimit(auth.tokenId, "mcp_token")) {
    return deps.json({ error: "Too many requests for this token" }, 429, origin, log);
  }
  // This route is the HTTP twin of stage_upload / list_uploads /
  // delete_upload, so it carries the tools' gates, not just their
  // scope: a token bound to one batch/semester or to permission
  // groups without the tool's group refuses here exactly as the RPC
  // dispatcher refuses it. Without this, a bound token staged into
  // any named workspace's tenant prefix (multiplying the per-owner
  // staging caps per batch) and a push-only token parked bytes.
  const toolName =
    request.method === "GET" && url.pathname === "/v1/mcp/upload" ? "list_uploads"
    : request.method === "POST" && url.pathname === "/v1/mcp/upload" ? "stage_upload"
    : request.method === "DELETE" && url.pathname.startsWith("/v1/mcp/upload/") ? "delete_upload"
    : null;
  if (toolName) {
    if (!bindingAllowsTool(auth.binding, toolName)) {
      return deps.json(
        { error: `Tool '${toolName}' is outside this token's permission groups (${(auth.binding.permissions ?? []).join(", ")}). Mint a token with that group in Settings → AI Agents.` },
        403, origin, log,
      );
    }
    const named = env.WORKSPACE_NAMED === true;
    const refusal = bindingWorkspaceRefusal(auth.binding, {
      cohortId: named ? (typeof env.COHORT === "string" ? env.COHORT : null) : null,
      semesterId: named && env.WORKSPACE_SEMESTER_NAMED ? (env.WORKSPACE_SEMESTER ?? null) : null,
      named,
    });
    if (refusal) return deps.json({ error: refusal }, 403, origin, log);
  }
  if (!env.CONTENT) return deps.json({ error: "Content storage not configured" }, 503, origin, log);

  const store = envUploadStore(env);

  if (request.method === "GET" && url.pathname === "/v1/mcp/upload") {
    const uploads = await listUploads(store, auth.userId);
    return deps.json({ count: uploads.length, uploads }, 200, origin, log);
  }

  if (request.method === "DELETE" && url.pathname.startsWith("/v1/mcp/upload/")) {
    let uploadId = "";
    try {
      uploadId = decodeURIComponent(url.pathname.slice("/v1/mcp/upload/".length));
    } catch {
      // A malformed percent-escape is a bad request, not a server fault.
      return deps.json({ error: "Malformed upload id" }, 400, origin, log);
    }
    // delete_upload parks for human approval; its HTTP twin must not
    // be the ungated spelling of the same destructive act. Same tool
    // name, same args ({ uploadId }), same summary + body binding
    // (stagedUploadApprovalFacts) and same workspace slice as
    // requireHumanApproval — named workspace, then token binding,
    // then the explicitly selected default batch — so an approval
    // parked through either door spends through the other, and only
    // there. (The explicit-default leg was missing here: the twin
    // parked cohort-less rows the batch's deciders could not see,
    // and cross-door spends refused as mismatches.)
    const slice = {
      cohortId: workspaceIsNamed({ env }) ? cohortOf(env)
        : auth.binding.cohortId
        ?? (workspaceIsExplicit({ env }) ? cohortOf(env) : null),
      semesterId: namedWorkspaceSemester({ env }) ?? auth.binding.semesterId,
    };
    const facts = await stagedUploadApprovalFacts(store, auth.userId, uploadId);
    const approvalId = url.searchParams.get("approvalId");
    if (!approvalId) {
      let approval;
      try {
        approval = await createApproval(env.DB, {
          tokenId: auth.tokenId,
          userId: auth.userId,
          tool: "delete_upload",
          args: { uploadId },
          summary: facts.summary,
          cohortId: slice.cohortId,
          semesterId: slice.semesterId,
          binding: facts.binding,
        });
      } catch (err) {
        if (err instanceof Error && /pending approval limit/i.test(err.message)) {
          return deps.json({ error: `${err.message} Nothing was changed.` }, 403, origin, log);
        }
        throw err;
      }
      if (!approval.reused) {
        await deps.auditLog(env, auth.userId, "mcp_approval_requested", approval.id, {
          tool: "delete_upload",
          summary: approval.summary,
          via: "mcp",
        });
      }
      return deps.json(
        {
          error:
            approval.status === "approved"
              ? "This exact request was already approved — re-call DELETE with ?approvalId= to spend it. Nothing was changed."
              : "HUMAN APPROVAL REQUIRED — a human must approve this in Settings → AI Agents → Pending approvals, then re-call DELETE with ?approvalId=. Nothing was changed.",
          approvalId: approval.id,
          approvalStatus: approval.status,
          expiresAt: approval.expiresAt,
        },
        403, origin, log,
      );
    }
    const refusal = await consumeApproval(env.DB, {
      approvalId,
      tokenId: auth.tokenId,
      userId: auth.userId,
      tool: "delete_upload",
      args: { uploadId },
      cohortId: slice.cohortId,
      semesterId: slice.semesterId,
      binding: facts.binding,
    });
    if (refusal) {
      return deps.json(
        {
          error:
            refusal === "approval_pending"
              ? `Approval ${approvalId} is still pending — a human must approve it in Settings → AI Agents before re-calling. Nothing was changed.`
              : `Approval ${approvalId} cannot authorize this call (${refusal}). Call DELETE without approvalId to request a fresh approval. Nothing was changed.`,
        },
        403, origin, log,
      );
    }
    await deps.auditLog(env, auth.userId, "mcp_approval_consumed", approvalId, { tool: "delete_upload", via: "mcp" });
    const removed = await deleteUpload(store, auth.userId, uploadId);
    if (!removed) return deps.json({ error: "No such upload" }, 404, origin, log);
    await deps.auditLog(env, auth.userId, "mcp_delete_upload", null, { uploadId, via: "mcp" });
    return deps.json({ ok: true, uploadId }, 200, origin, log);
  }

  if (request.method === "POST" && url.pathname === "/v1/mcp/upload") {
    let payload: { filename: string; bytes: Uint8Array; contentType: string };
    try {
      payload = await readUploadBody(request, url);
    } catch (e: any) {
      const message = String(e?.message ?? e);
      const tooBig = message.includes("too large");
      return deps.json({ error: message }, tooBig ? 413 : 400, origin, log);
    }
    try {
      const staged = await stageUpload(store, auth.userId, {
        filename: payload.filename,
        bytes: payload.bytes,
        contentType: payload.contentType,
      });
      await deps.auditLog(env, auth.userId, "mcp_stage_upload", null, { filename: staged.filename, size: staged.size, via: "mcp" });
      return deps.json(
        {
          ok: true,
          uploadId: staged.uploadId,
          filename: staged.filename,
          contentType: staged.contentType,
          size: staged.size,
          uploadedAt: staged.uploadedAt,
          expiresAt: staged.expiresAt,
          note: "Pass this uploadId as bodyUploadId (or uploadId for an asset) to the pack tools. It expires 7 days after upload.",
        },
        200,
        origin,
        log,
      );
    } catch (e: any) {
      const message = String(e?.message ?? e);
      // A refused image is the caller's mistake, not a server fault: the file
      // arrived whole and its header declares more pixels than a reader can
      // decode. The type decides the status, not the wording of the sentence.
      const refused = e instanceof ImageTooLargeError || message.includes("cap") || message.includes("empty");
      return deps.json({ error: message }, refused ? 400 : 500, origin, log);
    }
  }

  return deps.json({ error: "Method not allowed" }, 405, origin, log);
}
