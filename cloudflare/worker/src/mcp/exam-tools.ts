/**
 * Exam-mode MCP tools.
 *
 * Every tool dispatches a fabricated Request through handleExamAdminRoutes —
 * the exact code path the web admin panel uses — so validation, audit
 * logging, release emails, per-user rate limits and the strict dedicated-DB
 * contract are identical across interfaces (the same "one adopt core" rule
 * the content tools follow). Nothing here re-implements exam business logic.
 *
 * All exam tools require the `admin` scope: handleExamAdminRoutes answers 403
 * for content_admin tokens, and this module surfaces that as a ToolError.
 */
import { handleExamAdminRoutes, type ExamRouteCtx } from "../exams";
import { parseOptionalEnum } from "../core";
import { readJson } from "../http";
import { ToolError, approvalExcerpt, approvalFingerprint, namedWorkspacePair, namedWorkspaceSemester, requireHumanApproval, validOrigin, workspaceIsNamed, type ApprovalSlice, type McpCtx, type ToolDef } from "./tools";
import { confinePairsToNamed } from "../staff-scope";

const str = (description: string) => ({ type: "string", description });

/** The config keys create_exam/update_exam forward to the exam routes. */
const EXAM_CONFIG_KEYS = [
  "durationMinutes", "attemptsPolicy", "maxAttempts", "availableFrom", "availableUntil",
  "releasePolicy", "releaseAt", "showAnswers", "passingPercent", "shuffleQuestions",
  "shuffleChoices", "notifyEmail", "folderId",
] as const;

/** A key this tool does not read must refuse, not drop: a typo'd selector
 *  beside valid keys (or an examId on the unscoped grading queue) used to
 *  answer ok with a wider or different result than the one asked for. */
function checkArgs(args: any, allowed: readonly string[]): void {
  for (const key of Object.keys(args ?? {})) {
    if (!allowed.includes(key)) {
      throw new ToolError(
        allowed.length
          ? `Unknown argument "${key}" — this tool accepts: ${allowed.join(", ")}`
          : `Unknown argument "${key}" — this tool takes no arguments`,
      );
    }
  }
}

/** An id argument, exact: String() coercion read examId: ["x"] as "x"
 *  and trimming read a padded id as the real one, both answering ok. */
function requireIdArg(args: any, key: string): string {
  const value = args?.[key];
  if (typeof value !== "string" || !value || value.trim() !== value) {
    throw new ToolError(`${key} must be the exact id string`);
  }
  return value;
}

/** An optional scoping id: omitted is the one spelling of "every exam".
 *  A present-but-blank/non-string value used to be stripped here, which
 *  defeated the HTTP route's own blank-examId refusal and widened the
 *  grading export / gradebook to every exam answering ok. */
function optionalIdArg(args: any, key: string): string | undefined {
  if (args?.[key] === undefined) return undefined;
  return requireIdArg(args, key);
}

/** An optional enum argument: absent keeps the default, a listed value
 *  is honoured, anything else present refuses naming the field. */
function optionalEnumArg<T extends string>(args: any, key: string, allowed: readonly T[]): T | undefined {
  const parsed = parseOptionalEnum(args?.[key], allowed);
  if (parsed === null) throw new ToolError(`${key} must be one of: ${allowed.join(", ")}`);
  return parsed;
}

/** Builds a minimal ExamRouteCtx around an MCP context. The fabricated
 *  request carries the MCP request's real origin so asset tickets and
 *  release emails embed URLs the student app can actually open. */
function examRouteCtx(ctx: McpCtx, request: Request): ExamRouteCtx {
  if (!ctx.env.EXAMS_DB) {
    throw new ToolError(
      "Exams are not configured on this instance: the dedicated EXAMS_DB binding is missing. " +
        "Provision it with `npm run cloudflare:init` — the admin Exams console shows the same state."
    );
  }
  const url = new URL(request.url);
  return {
    request,
    env: ctx.env as unknown as ExamRouteCtx["env"],
    // The fabricated session carries the token's REAL scope, not a convenient
    // "admin". Every route behind this ctx is already gated on ctx.isAdmin, so
    // an admin-scope token sees the same thing either way — but a session that
    // claims a role it does not have is the kind of lie that becomes a hole the
    // moment a route starts reading session.user.role instead of ctx.isAdmin.
    session: { user: { id: ctx.userId, role: ctx.scope }, sessionId: `mcp:${ctx.tokenId}` },
    url,
    // The fabricated request was built on the validated base, so its
    // origin is the one asset tickets and release emails embed.
    origin: url.origin,
    log: { requestId: ctx.tokenId },
    // Publish-tier in the active slice: a batch_admin runs their batch's
    // exams, a semester admin their semester's; actorPairs confines
    // every list/by-id read to those slices.
    isAdmin: ctx.scope === "admin" || (ctx.publishPairs?.length ?? 0) > 0 || (ctx.publishBatches?.includes((ctx.env as any).COHORT ?? "") ?? false),
    // A named workspace confines even a super admin's exam lists and
    // by-id reads to that batch; pathless is the global door.
    actorBatches: workspaceIsNamed(ctx)
      ? [String((ctx.env as any).COHORT ?? "default")]
      : ctx.publishBatches ?? null,
    // Intersect, never replace: a named semester slices a super
    // admin, a named batch alone does not slice by the reader's own
    // fallback semester, and a semester admin naming only the batch
    // stays in their grant's slice.
    actorPairs: confinePairsToNamed(
      ctx.scope === "admin" ? null : ctx.publishPairs ?? undefined,
      namedWorkspacePair(ctx),
    ) ?? undefined,
    semester: ctx.semesterId ?? null,
    cohort: (ctx.env as any).COHORT ?? undefined,
    json: (body, status = 200) => Response.json(body, { status }),
    // The web admin path's own reader, not bare req.json(): the
    // header above promises the exact code path, and a bare read was
    // the one place it was not — duplicate keys last-value-wins,
    // unbounded, no depth cap, while the same route over HTTP
    // refused (rounds 82-87). A refusal rethrows through the exam
    // routes' bodyFallback and surfaces as the tool error.
    readJson: (req) => readJson(req),
    r2Get: (_env, key) => ctx.r2Get(key),
    r2Put: (_env, key, text, contentType) => ctx.r2Put(key, text, contentType),
    auditLog: (_env, _actorId, action, targetId, detail) => ctx.audit(action, targetId, detail),
    id: () => ctx.uuid(),
    now: () => Date.now(),
    // MCP calls are already rate-limited per token by the host; the exam
    // routes' per-user limiter would only double-count the same caller.
    rateLimitUser: () => true,
    waitUntil: (promise) => ctx.waitUntil?.(promise),
  };
}

/** Dispatches one fabricated admin-exams request and unwraps the response.
 *  JSON bodies come back parsed; CSV endpoints come back as { csv: string }. */
async function examAdmin(ctx: McpCtx, path: string, init?: { method?: string; body?: unknown; contentType?: string; bodyText?: string }): Promise<unknown> {
  const method = init?.method ?? "GET";
  // Never trust ctx.origin as a URL base unchecked: a context built
  // without one once carried workerd's global origin, the string
  // "null", and every exam tool died on `null/v1/admin/exams`.
  const base = validOrigin(ctx.origin) ?? "https://osler.local";
  const bodyText = init?.bodyText != null ? init.bodyText : init?.body != null ? JSON.stringify(init.body) : undefined;
  const request = new Request(`${base}${path}`, {
    method,
    headers: bodyText != null ? { "content-type": init?.contentType ?? "application/json" } : undefined,
    body: bodyText,
  });
  const response = await handleExamAdminRoutes(examRouteCtx(ctx, request));
  if (!response) throw new ToolError(`No exam route matched ${method} ${path}`);
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null; // CSV / non-JSON
  }
  if (!response.ok) {
    const err = parsed as { error?: string; code?: string } | null;
    const msg = err?.error ?? text.slice(0, 300) ?? `HTTP ${response.status}`;
    throw new ToolError(`Exam API ${response.status}${err?.code ? ` (${err.code})` : ""}: ${msg}`);
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return { csv: text };
  return parsed;
}

const APPROVAL = { approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents") };

/** Gate an exam publish/destructive act for human approval, after the
 *  cheap refusals the dispatcher would make anyway: an unconfigured
 *  instance or a caller without exam-admin reach refuses here instead
 *  of parking an approval for an act that cannot land. The reach
 *  check mirrors examRouteCtx's isAdmin; the routes re-check scope,
 *  cohort and semester on the approved re-call. */
async function requireExamApproval(
  ctx: McpCtx, tool: string, args: any, summary: string, target?: ApprovalSlice,
  binding?: string,
): Promise<void> {
  if (!ctx.env.EXAMS_DB) {
    throw new ToolError(
      "Exams are not configured on this instance: the dedicated EXAMS_DB binding is missing. " +
        "Provision it with `npm run cloudflare:init` — the admin Exams console shows the same state."
    );
  }
  const isAdmin = ctx.scope === "admin" || (ctx.publishPairs?.length ?? 0) > 0
    || (ctx.publishBatches?.includes((ctx.env as any).COHORT ?? "") ?? false);
  if (!isAdmin) throw new ToolError("Exam API 403: Forbidden");
  // An unresolved target (missing, or outside the caller's slice so
  // the detail read answered nothing) parks cohort-less: falling
  // back to the caller's default workspace made a batch-B act
  // decidable by batch-A admins, and the spend route refuses it
  // anyway. Instance decider only, like a cross-batch set.
  await requireHumanApproval(ctx, tool, args, summary,
    target ?? { cohortId: null, semesterId: null }, { binding });
}

/** The approval slice of an exam row/detail: a legacy NULL cohort is
 *  the default cohort (the routes' own reading), never the caller's
 *  default workspace — parking a legacy exam's act under batch A made
 *  it decidable by batch A's admins. Null when no exam was read. */
function examSlice(exam: any): ApprovalSlice | undefined {
  if (!exam || typeof exam !== "object" || !(exam.title || exam.id)) return undefined;
  const cohort = String(exam.cohortId ?? exam.cohort_id ?? "").trim();
  const semester = String(exam.semesterId ?? exam.semester_id ?? "").trim();
  return { cohortId: cohort || "default", semesterId: semester || null };
}

async function examDetail(ctx: McpCtx, id: string): Promise<any> {
  try {
    const detail: any = await examAdmin(ctx, `/v1/admin/exams/${encodeURIComponent(id)}`);
    return detail?.exam ?? detail ?? null;
  } catch { return null; }
}

/**
 * The exam state an approval describes. The summary names title,
 * slice and the change; without binding it, flipping releasePolicy
 * (or retitling, closing, moving cohort) between park and spend
 * rode the approval — grade_attempt re-releases per the policy the
 * human never saw. Detail fields only: attempt counts move on their
 * own and must not stale an approval.
 */
function examFingerprint(exam: any): string {
  if (!exam || typeof exam !== "object") return approvalFingerprint("exam", null);
  const config = exam.config ?? exam;
  return approvalFingerprint("exam", {
    id: exam.id ?? null, title: exam.title ?? null,
    cohortId: exam.cohortId ?? exam.cohort_id ?? null,
    semesterId: exam.semesterId ?? exam.semester_id ?? null,
    status: exam.status ?? null, contentId: exam.contentId ?? exam.content_id ?? null,
    durationMinutes: config.durationMinutes ?? null,
    attemptsPolicy: config.attemptsPolicy ?? null, maxAttempts: config.maxAttempts ?? null,
    availableFrom: config.availableFrom ?? null, availableUntil: config.availableUntil ?? null,
    releasePolicy: config.releasePolicy ?? null, releaseAt: config.releaseAt ?? null,
    showAnswers: config.showAnswers ?? null, passingPercent: config.passingPercent ?? null,
    shuffleQuestions: config.shuffleQuestions ?? null, shuffleChoices: config.shuffleChoices ?? null,
    notifyEmail: config.notifyEmail ?? null, folderId: config.folderId ?? exam.folderId ?? null,
    updatedAt: exam.updatedAt ?? exam.updated_at ?? null,
  });
}

/** May this caller see the named slice (for summary titles)? Global
 *  scope sees all; a publish-pair holder only its pairs. The slice
 *  itself always binds the approval — only the title is withheld
 *  from an out-of-scope caller, whose spend the routes refuse. */
function coversSlice(ctx: McpCtx, slice: ApprovalSlice): boolean {
  if (ctx.scope === "admin" || ctx.publishPairs == null) return true;
  return ctx.publishPairs.some((pair) =>
    pair.cohortId === slice.cohortId && (pair.semesterId === null || pair.semesterId === slice.semesterId));
}

/** Resolve the exams behind a set of attempt ids (import_grades):
 *  one shared slice, cohort-less when they span slices (instance
 *  decider only, like a cross-batch bulk set), undefined when no
 *  attempt resolves (the routes refuse/skip them on spend). */
async function attemptSlice(
  ctx: McpCtx, attemptIds: string[],
): Promise<{ target?: ApprovalSlice; titles: string[]; binding: string }> {
  const ids = [...new Set(attemptIds.filter((id) => typeof id === "string" && id))].slice(0, 900);
  if (!ids.length || !ctx.env.EXAMS_DB) return { titles: [], binding: approvalFingerprint("attempt-exams", []) };
  const slices = new Map<string, ApprovalSlice>();
  const titles = new Set<string>();
  const examState: unknown[] = [];
  try {
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const rows = await (ctx.env.EXAMS_DB as D1Database).prepare(
        `SELECT e.id AS exam_id, e.title, e.cohort_id, e.semester_id, e.release_policy, e.show_answers, e.status, e.updated_at, a.id AS attempt_id, a.status AS attempt_status, a.grading_status AS attempt_grading_status, a.submitted_at AS attempt_submitted_at, a.score_percent AS attempt_score FROM exam_attempts a
           JOIN exams e ON e.id = a.exam_id WHERE a.id IN (${chunk.map(() => "?").join(",")})`,
      ).bind(...chunk).all<any>();
      for (const row of rows.results ?? []) {
        const slice = examSlice({ title: row.title, cohort_id: row.cohort_id, semester_id: row.semester_id })!;
        slices.set(`${slice.cohortId}/${slice.semesterId ?? ""}`, slice);
        if (row.title && coversSlice(ctx, slice)) titles.add(String(row.title));
        examState.push({
          examId: row.exam_id, attemptId: row.attempt_id, title: row.title,
          cohortId: row.cohort_id, semesterId: row.semester_id,
          releasePolicy: row.release_policy, showAnswers: row.show_answers,
          status: row.status, updatedAt: row.updated_at,
          attemptStatus: row.attempt_status, attemptGradingStatus: row.attempt_grading_status, attemptSubmittedAt: row.attempt_submitted_at, attemptScore: row.attempt_score,
        });
      }
    }
  } catch { return { titles: [], binding: approvalFingerprint("attempt-exams", "unreadable") }; }
  if (!slices.size) return { titles: [], binding: approvalFingerprint("attempt-exams", []) };
  const [only] = [...slices.values()];
  examState.sort((a: any, b: any) => String(a.attemptId).localeCompare(String(b.attemptId)));
  return {
    target: slices.size === 1 ? only : { cohortId: null, semesterId: null },
    titles: [...titles],
    binding: approvalFingerprint("attempt-exams", examState),
  };
}

/** Shared config schema for create_exam / update_exam — mirrors parseExamConfig. */
const examConfigProps = {
  durationMinutes: { type: "number", description: "Exam length in minutes (1–600). The server clock enforces it; it never pauses." },
  attemptsPolicy: { type: "string", enum: ["single", "multiple"], description: "Whether students may retake the exam." },
  maxAttempts: { type: "number", description: "With attemptsPolicy=multiple: attempts allowed per student (1–50). Defaults to unlimited." },
  availableFrom: { type: "number", description: "Epoch-ms when the exam opens. Omit = open immediately." },
  availableUntil: { type: "number", description: "Epoch-ms when the exam closes. Omit = open-ended." },
  releasePolicy: { type: "string", enum: ["immediate", "manual"], description: "immediate = grades publish automatically once the window has ended (or the exam is closed) and every attempt is graded, never while a new attempt can still start; manual = admin (or releaseAt schedule) publishes." },
  releaseAt: { type: "number", description: "Epoch-ms scheduled release (only with releasePolicy=manual). The hourly cron publishes when due." },
  showAnswers: { type: "string", enum: ["full", "score_only"], description: "full = students see the key, explanations and written feedback; score_only = score ring only." },
  passingPercent: { type: "number", description: "Pass mark 0–100. Omit = no pass/fail split." },
  shuffleQuestions: { type: "boolean", description: "Shuffle question order per attempt." },
  shuffleChoices: { type: "boolean", description: "Shuffle the answer options within each question per attempt (stable within one attempt)." },
  notifyEmail: { type: "boolean", description: "Email students when grades release (requires the email relay). Default true." },
  folderId: { type: "string", description: "Exam folder id (Admin → Exams folders). Omit = unfiled; updates move the exam without touching its schedule config." },
};

export const EXAM_TOOLS: ToolDef[] = [
  {
    name: "list_exams",
    description:
      "List every scheduled exam with aggregate attempt stats (attempts, distinct students, submitted, in-progress, pending grading, average score). " +
      "Answers { notConfigured: true } when the instance has no dedicated exams database.",
    inputSchema: { type: "object", properties: {} },
    run: async (ctx, args) => {
      checkArgs(args, []);
      return examAdmin(ctx, "/v1/admin/exams");
    },
  },
  {
    name: "get_exam",
    description:
      "Full detail for one exam: schedule config, pack summary (item types and counts), per-question difficulty stats and the attempts list. " +
      "Pass include=\"scores\" for the full scores panel (every attempt with verdicts and the answer key) or include=\"attempts\" for the attempts list only.",
    inputSchema: {
      type: "object",
      properties: {
        examId: str("Exam id (from list_exams)."),
        include: { type: "string", enum: ["scores", "attempts"], description: "scores = full scores payload including the answer key; attempts = attempt list only. Omit for config + pack summary + per-question stats." },
      },
      required: ["examId"],
    },
    run: async (ctx, args) => {
      checkArgs(args, ["examId", "include"]);
      const id = requireIdArg(args, "examId");
      const include = optionalEnumArg(args, "include", ["scores", "attempts"] as const);
      return examAdmin(ctx, `/v1/admin/exams/${encodeURIComponent(id)}${include ? `?include=${include}` : ""}`);
    },
  },
  {
    name: "create_exam",
    description:
      "Schedule an exam around an EXISTING exam-type content pack (create the pack first with create_content_draft/content_pack using contentType \"exam\" — validate_content supports it). " +
      "Creation is the publish moment — the exam starts active and its announcement push is queued — so human approval is required: call once to park, then re-call with approvalId. Returns the created exam. Requires the admin scope.",
    inputSchema: {
      type: "object",
      properties: {
        contentId: str("Content object id of the exam-type pack."),
        title: { type: "string", description: "Display title. Defaults to the pack's title." },
        ...examConfigProps,
        ...APPROVAL,
      },
      required: ["contentId", "durationMinutes", "attemptsPolicy", "releasePolicy"],
    },
    run: async (ctx, args) => {
      checkArgs(args, ["contentId", "title", ...EXAM_CONFIG_KEYS, "approvalId"]);
      for (const key of ["durationMinutes", "attemptsPolicy", "releasePolicy"] as const) {
        if (args?.[key] === undefined) throw new ToolError(`${key} is required`);
      }
      // Absent cohort defaults to the selected workspace, never the
      // literal 'default' batch a batch_admin does not manage.
      const body: Record<string, unknown> = {
        contentId: requireIdArg(args, "contentId"),
        cohortId: String((ctx.env as any).COHORT ?? "default"),
      };
      for (const key of ["title", ...EXAM_CONFIG_KEYS]) {
        if (args?.[key] !== undefined) body[key] = args[key];
      }
      const extra = ["maxAttempts", "showAnswers", "passingPercent", "availableFrom", "availableUntil", "releaseAt", "folderId"]
        .filter((k) => args?.[k] !== undefined)
        .map((k) => `${k}=${String(args[k])}`).join(", ");
      // The exam's semester is stamped from its pack, not the named
      // workspace: bind the pack's slice so the decider tier matches
      // where the exam will actually sit.
      const pack = await ctx.env.DB.prepare(
        "SELECT semester_id, title, status, updated_at, cohort_id FROM content_objects WHERE id = ?",
      ).bind(String(body.contentId)).first<any>().catch(() => null);
      const packSemester = typeof pack?.semester_id === "string" && pack.semester_id.trim()
        ? pack.semester_id.trim() : null;
      await requireExamApproval(ctx, "create_exam", args,
        `Create exam "${typeof args?.title === "string" && args.title.trim() ? args.title.trim() : "(pack title)"}" in ${String(body.cohortId)}${packSemester ? ` / ${packSemester}` : ""} from pack ${String(body.contentId)} — it starts ACTIVE for students and queues its announcement push (duration ${String(args.durationMinutes)}m, attempts ${String(args.attemptsPolicy)}, release ${String(args.releasePolicy)}${extra ? `, ${extra}` : ""}).`,
        { cohortId: String(body.cohortId), semesterId: pack ? packSemester : namedWorkspaceSemester(ctx) },
        approvalFingerprint("exam-pack", pack ?? null));
      return examAdmin(ctx, "/v1/admin/exams", { method: "POST", body });
    },
  },
  {
    name: "update_exam",
    description:
      "Edit an exam's schedule config (window, attempts, duration, pass mark, release policy, answer visibility). Affects NEW attempts only — in-flight attempts keep their original contract. The config decides when grades and answers reach students (releasePolicy/showAnswers/window), so human approval is required: call once to park, then re-call with approvalId. Requires the admin scope.",
    inputSchema: {
      type: "object",
      properties: { examId: str("Exam id."), title: { type: "string", description: "Display title." }, ...examConfigProps, ...APPROVAL },
      required: ["examId"],
    },
    run: async (ctx, args) => {
      checkArgs(args, ["examId", "title", ...EXAM_CONFIG_KEYS, "approvalId"]);
      const id = requireIdArg(args, "examId");
      const body: Record<string, unknown> = {};
      for (const key of ["title", ...EXAM_CONFIG_KEYS]) {
        if (args?.[key] !== undefined) body[key] = args[key];
      }
      if (Object.keys(body).length === 0) throw new ToolError("Provide at least one config field to update");
      // update_exam was the ungated twin of create_exam/exam_action:
      // flipping releasePolicy to immediate or showAnswers to full
      // publishes grades/answers on the token's say-so. Park with
      // the field-level change (old values best-effort from the
      // detail read; a missing exam still parks, the route refuses
      // on the approved re-call).
      const exam = (await examDetail(ctx, id)) ?? {};
      const changes = Object.entries(body).map(([k, v]) => {
        const before = exam?.[k] ?? exam?.config?.[k];
        return before !== undefined && String(before) !== String(v)
          ? `${k}: ${approvalExcerpt(before, 60)} → ${approvalExcerpt(v, 60)}`
          : `${k} = ${approvalExcerpt(v, 60)}`;
      }).join("; ");
      await requireExamApproval(ctx, "update_exam", args,
        `Update exam ${exam?.title ? `"${exam.title}" (${id})` : id}${examSlice(exam) ? ` in ${examSlice(exam)!.cohortId}` : ""} — ${changes}. New attempts get the new contract; release/answer changes reach students.`,
        examSlice(exam), examFingerprint(exam));
      return examAdmin(ctx, `/v1/admin/exams/${encodeURIComponent(id)}`, { method: "PATCH", body });
    },
  },
  {
    name: "exam_action",
    description:
      "Lifecycle actions on a scheduled exam. close = stop accepting new attempts (in-flight attempts finish normally). " +
      "release = publish grades to students now (notification + optional email). convert = turn the exam pack into a normal quiz/bank draft for reuse. " +
      "delete = remove the exam AND every attempt — irreversible, admin scope only. close, release and delete park for human approval outside the agent: call once, then re-call with approvalId.",
    inputSchema: {
      type: "object",
      properties: {
        examId: str("Exam id."),
        action: { type: "string", enum: ["close", "release", "convert", "delete"], description: "Lifecycle action." },
        ...APPROVAL,
      },
      required: ["examId", "action"],
    },
    run: async (ctx, args) => {
      checkArgs(args, ["examId", "action", "approvalId"]);
      const examId = requireIdArg(args, "examId");
      const id = encodeURIComponent(examId);
      // Exact enum: String(["delete"]) read as "delete" and deleted.
      const action = optionalEnumArg(args, "action", ["close", "release", "convert", "delete"] as const);
      if (action === undefined) throw new ToolError("action must be close, release, convert or delete");
      // release publishes grades (notification + email); delete
      // destroys the exam and every attempt; close stops every new
      // attempt with no reopen action. All three park like the
      // content publish/delete tools; convert (a draft clone) is free.
      if (action !== "convert" || args?.approvalId) {
        const exam = await examDetail(ctx, examId);
        const named = exam?.title ? `"${exam.title}" (${examId})` : examId;
        const cohort = examSlice(exam)?.cohortId;
        await requireExamApproval(ctx, "exam_action", args,
          action === "convert"
            ? `Convert exam ${named}${cohort ? ` in ${cohort}` : ""} to a draft clone.`
            : action === "delete"
            ? `DELETE exam ${named}${cohort ? ` in ${cohort}` : ""} and every attempt on it — irreversible.`
            : action === "release"
              ? `Release grades for exam ${named}${cohort ? ` in ${cohort}` : ""} to students now (notification + optional email).`
              : `Close exam ${named}${cohort ? ` in ${cohort}` : ""} — no new attempts can start (in-flight attempts finish).`,
          examSlice(exam), examFingerprint(exam));
      }
      if (action === "delete") return examAdmin(ctx, `/v1/admin/exams/${id}`, { method: "DELETE" });
      return examAdmin(ctx, `/v1/admin/exams/${id}/${action}`, { method: "POST" });
    },
  },
  {
    name: "get_exam_attempt",
    description:
      "One attempt in full: every answer, per-question verdict, the answer key (admin-only view), written answers with any grader feedback, timing and flags. Use it to investigate a disputed result or to grade manually.",
    inputSchema: {
      type: "object",
      properties: { examId: str("Exam id."), attemptId: str("Attempt id (from get_exam include=attempts or list_grading_queue).") },
      required: ["examId", "attemptId"],
    },
    run: async (ctx, args) => {
      checkArgs(args, ["examId", "attemptId"]);
      const id = encodeURIComponent(requireIdArg(args, "examId"));
      const attemptId = encodeURIComponent(requireIdArg(args, "attemptId"));
      return examAdmin(ctx, `/v1/admin/exams/${id}/attempts/${attemptId}`);
    },
  },
  {
    name: "list_grading_queue",
    description:
      "Every submitted attempt with written answers still awaiting a grade — the student's answer alongside the model answer and rubric, plus any partial grades already applied. Oldest first, capped at 100.",
    inputSchema: { type: "object", properties: {} },
    run: async (ctx, args) => {
      checkArgs(args, []);
      return examAdmin(ctx, "/v1/admin/exams/grading");
    },
  },
  {
    name: "export_grading_queue",
    description:
      "Export pending written answers for offline / LLM-assisted grading. format:'json' (default) returns a self-documenting payload to feed a model, then POST the graded entries back with import_grades. " +
      "format:'csv' returns the Excel round-trip spreadsheet (columns attemptId, questionId, examTitle, student, score, feedback, prompt, studentAnswer, modelAnswer, rubric) — fill score/feedback in any spreadsheet app and post the CSV text back with import_grades.",
    inputSchema: {
      type: "object",
      properties: {
        examId: { type: "string", description: "Scope the export to one exam. Omit for every exam with pending written answers." },
        format: { type: "string", enum: ["json", "csv"], description: "json (default) or the CSV grading round-trip." },
      },
    },
    run: async (ctx, args) => {
      checkArgs(args, ["examId", "format"]);
      const id = optionalIdArg(args, "examId");
      const format = optionalEnumArg(args, "format", ["json", "csv"] as const) ?? "json";
      return examAdmin(ctx, `/v1/admin/exams/grading/export${format === "csv" ? ".csv" : ""}${id ? `?examId=${encodeURIComponent(id)}` : ""}`);
    },
  },
  {
    name: "import_grades",
    description:
      "Apply graded written answers in bulk — the return path for export_grading_queue. Pass either `grades` ({ attemptId, questionId, score (0–100), feedback }[]) or `csv` (the raw text of an export_grading_queue CSV with score/feedback filled in; columns matched by header name). " +
      "Scores recompute immediately; affected attempts re-release automatically when the exam's release policy allows, so human approval is required: call once to park, then re-call with approvalId. Requires the admin scope.",
    inputSchema: {
      type: "object",
      properties: {
        grades: {
          type: "array",
          description: "Graded entries: { attemptId, questionId, score, feedback }.",
          items: {
            type: "object",
            properties: {
              attemptId: str("Attempt id."),
              questionId: str("Written question id."),
              score: { type: "number", description: "0–100." },
              feedback: { type: "string", description: "Feedback shown to the student." },
            },
            required: ["attemptId", "questionId", "score"],
          },
        },
        csv: { type: "string", description: "Raw CSV text from export_grading_queue format:'csv' with score (and optionally feedback) filled in — alternative to `grades`." },
        ...APPROVAL,
      },
    },
    run: async (ctx, args) => {
      checkArgs(args, ["grades", "csv", "approvalId"]);
      // One input or the other: csv beside grades used to win silently
      // and the grades were never applied, answering ok; a blank or
      // non-string csv fell through to grades the same way.
      if (args?.csv !== undefined) {
        if (typeof args.csv !== "string" || !args.csv.trim()) {
          throw new ToolError("csv must be the non-empty CSV text from export_grading_queue");
        }
        if (args?.grades !== undefined) {
          throw new ToolError("Pass either csv or grades, not both — one of them would be dropped");
        }
        const csvLines = args.csv.trim().split(/\r?\n/).filter(Boolean);
        const header = (csvLines[0] ?? "").split(",").map((h: string) => h.trim().replace(/^"|"$/g, ""));
        const attemptCol = header.indexOf("attemptId");
        const csvAttemptIds = attemptCol >= 0
          ? csvLines.slice(1).map((l: string) => (l.split(",")[attemptCol] ?? "").trim().replace(/^"|"$/g, ""))
          : [];
        const csvSlice = await attemptSlice(ctx, csvAttemptIds);
        await requireExamApproval(ctx, "import_grades", args,
          `Import graded written answers from CSV (${Math.max(csvLines.length - 1, 0)} row(s))${csvSlice.titles.length ? ` for exam(s) ${csvSlice.titles.map((t) => `"${t}"`).join(", ")}` : ""} — scores recompute and affected attempts re-release per exam policy. Rows: ${csvLines.map((l: string) => approvalExcerpt(l, 160)).join(" | ")}`,
          csvSlice.target, csvSlice.binding);
        return examAdmin(ctx, "/v1/admin/exams/grading/import", { method: "POST", contentType: "text/csv", bodyText: args.csv });
      }
      const grades = args?.grades;
      if (!Array.isArray(grades) || grades.length === 0) throw new ToolError("grades must be a non-empty array, or pass csv text");
      const attempts = new Set(grades.map((g: any) => String(g?.attemptId ?? ""))).size;
      const lines = grades.map((g: any) =>
        `• attempt ${String(g?.attemptId ?? "?")} question ${String(g?.questionId ?? "?")}: score ${String(g?.score ?? "?")}${g?.feedback ? ` — "${approvalExcerpt(g.feedback, 120)}"` : ""}`);
      const gradeSlice = await attemptSlice(ctx, grades.map((g: any) => String(g?.attemptId ?? "")));
      await requireExamApproval(ctx, "import_grades", args,
        `Import ${grades.length} graded written answer(s) across ${attempts} attempt(s)${gradeSlice.titles.length ? ` for exam(s) ${gradeSlice.titles.map((t) => `"${t}"`).join(", ")}` : ""}${gradeSlice.target?.cohortId ? ` in ${gradeSlice.target.cohortId}` : ""} — scores recompute and affected attempts re-release per exam policy:\n${lines.join("\n")}`,
        gradeSlice.target, gradeSlice.binding);
      return examAdmin(ctx, "/v1/admin/exams/grading/import", { method: "POST", body: { grades } });
    },
  },
  {
    name: "grade_attempt",
    description:
      "Grade the written answers of ONE attempt: { written: { [questionId]: { score (0–100), feedback } } }. Scores recompute immediately; the attempt re-releases per the exam's release policy — the same publish import_grades parks for, so human approval is required: call once to park, then re-call with approvalId. Requires the admin scope.",
    inputSchema: {
      type: "object",
      properties: {
        examId: str("Exam id."),
        attemptId: str("Attempt id."),
        written: {
          type: "object",
          description: "Map of written question id → { score, feedback }.",
          additionalProperties: {
            type: "object",
            properties: { score: { type: "number", description: "0–100." }, feedback: { type: "string" } },
            required: ["score"],
          },
        },
        ...APPROVAL,
      },
      required: ["examId", "attemptId", "written"],
    },
    run: async (ctx, args) => {
      checkArgs(args, ["examId", "attemptId", "written", "approvalId"]);
      const examId = requireIdArg(args, "examId");
      const id = encodeURIComponent(examId);
      const attemptRaw = requireIdArg(args, "attemptId");
      const attemptId = encodeURIComponent(attemptRaw);
      const written = args?.written;
      if (!written || typeof written !== "object" || Array.isArray(written) || Object.keys(written).length === 0) throw new ToolError("written must map at least one question id to a score");
      const lines = Object.entries(written).map(([qid, g]: [string, any]) =>
        `• question ${qid}: score ${String(g?.score ?? "?")}${g?.feedback ? ` — "${approvalExcerpt(g.feedback, 120)}"` : ""}`);
      // Park under the EXAM's slice, not the caller's default
      // workspace: grading a batch-B attempt from a batch-A default
      // was decidable by batch-A admins. The detail read is
      // scope-checked, so an out-of-scope exam parks unnamed and
      // the route refuses the spend.
      const exam = await examDetail(ctx, examId);
      const slice = examSlice(exam);
      const attemptState = await attemptSlice(ctx, [attemptRaw]);
      await requireExamApproval(ctx, "grade_attempt", args,
        `Grade attempt ${attemptRaw} on exam ${exam?.title ? `"${exam.title}" (${examId})` : examId}${slice ? ` in ${slice.cohortId}` : ""} (${Object.keys(written).length} written answer(s)) — score recomputes and the attempt re-releases per exam policy:\n${lines.join("\n")}`,
        slice, approvalFingerprint("grade-attempt", { exam: examFingerprint(exam), attempt: attemptState.binding }));
      return examAdmin(ctx, `/v1/admin/exams/${id}/attempts/${attemptId}/grade`, { method: "POST", body: { written } });
    },
  },
  {
    name: "export_exam_csv",
    description:
      "Export scores as CSV text. With examId: the full per-exam scores sheet (one row per attempt: student, started/submitted, score, per-question verdicts, written feedback). " +
      "Without examId: the cross-exam gradebook (one row per student × exam).",
    inputSchema: {
      type: "object",
      properties: { examId: { type: "string", description: "Omit for the cross-exam gradebook." } },
    },
    run: async (ctx, args) => {
      checkArgs(args, ["examId"]);
      const id = optionalIdArg(args, "examId");
      return examAdmin(ctx, id ? `/v1/admin/exams/${encodeURIComponent(id)}/scores.csv` : "/v1/admin/exams/gradebook.csv");
    },
  },
];
