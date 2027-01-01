/**
 * Token binding: a token may be confined to one cohort, optionally one
 * semester of it, and to a set of capability groups (Eyad, 2026-12-29).
 * NULL/absent keeps the legacy meaning — the owner's own scope — so
 * existing tokens are untouched. A bound token is always the
 * intersection admin ∩ token ∩ cohort/semester ∩ permissions, never a
 * widening: binding can only subtract from what the owner could do.
 */

export const TOKEN_PERMISSION_GROUPS = [
  "read", "content", "exams", "people", "paid", "announcements",
  "push", "flags", "banks", "social", "cohorts", "system",
] as const;
export type TokenPermissionGroup = (typeof TOKEN_PERMISSION_GROUPS)[number];

export interface TokenBinding {
  cohortId: string | null;
  semesterId: string | null;
  /** null = every group (legacy); otherwise only these groups. */
  permissions: TokenPermissionGroup[] | null;
}

export const UNBOUND: TokenBinding = { cohortId: null, semesterId: null, permissions: null };

/** Which capability group a tool belongs to. Unknown tools fall to
 *  "content" (the authoring default) so a new tool is never silently
 *  reachable by a token bound away from authoring. */
export function toolPermissionGroup(toolName: string): TokenPermissionGroup {
  if (/announcement/.test(toolName)) return "announcements";
  if (/push/.test(toolName)) return "push";
  if (/question_flag/.test(toolName)) return "flags";
  if (/question_bank|bank_question/.test(toolName)) return "banks";
  if (/social_card/.test(toolName)) return "social";
  // `grant_staff` does not contain "staff_grant" (its sibling
  // `revoke_staff_grant` does): without naming it, a content-only
  // bound token could appoint batch/content admins.
  if (/cohort|semester|staff/.test(toolName)) return "cohorts";
  if (/paid/.test(toolName)) return "paid";
  // Support tickets carry reporter identity and a reply channel, so
  // they ride with people: `list_tickets`/`get_ticket` must not fall
  // through to "read", nor `update_ticket` to "content".
  if (/user|invite|access_request|ticket/.test(toolName)) return "people";
  // `grade_attempt`/`import_grades` name neither "exam" nor
  // "grading": without them, a content-only token could score and
  // re-release exam attempts.
  if (/exam|grad/.test(toolName)) return "exams";
  // `set_folder_icon` writes the instance config's folderIcons map
  // (instance-admin only in the handler): it is a system act, not
  // content authoring, so a content-bound token must not reach it.
  if (/config|audit|analytics|js_errors|instance_overview|publish_batch|mcp_approval|set_folder_icon/.test(toolName)) return "system";
  if (/^(list|get|search|read|validate|parse|verify|download|export|sync_state|sync_read|tracker_summary|notes_search|content_search|question_read|attempt_summary|curriculum_read)/.test(toolName)) return "read";
  return "content";
}

export function parseTokenPermissions(raw: unknown): { ok: true; value: TokenPermissionGroup[] | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: `permissions must be a non-empty array of: ${TOKEN_PERMISSION_GROUPS.join(", ")}` };
  }
  const out: TokenPermissionGroup[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !(TOKEN_PERMISSION_GROUPS as readonly string[]).includes(item)) {
      return { ok: false, error: `unknown permission group ${JSON.stringify(item)} — known: ${TOKEN_PERMISSION_GROUPS.join(", ")}` };
    }
    if (!out.includes(item as TokenPermissionGroup)) out.push(item as TokenPermissionGroup);
  }
  return { ok: true, value: out };
}

export function bindingFromRow(row: { cohort_id?: unknown; semester_id?: unknown; permissions?: unknown } | null | undefined): TokenBinding {
  if (!row) return UNBOUND;
  const cohortId = typeof row.cohort_id === "string" && row.cohort_id ? row.cohort_id : null;
  const semesterId = cohortId && typeof row.semester_id === "string" && row.semester_id ? row.semester_id : null;
  let permissions: TokenPermissionGroup[] | null = null;
  if (typeof row.permissions === "string" && row.permissions) {
    try {
      const parsed = parseTokenPermissions(JSON.parse(row.permissions));
      // A corrupt stored set binds to nothing, never to everything.
      permissions = parsed.ok ? parsed.value : [];
    } catch { permissions = []; }
  }
  return { cohortId, semesterId, permissions };
}

/** May this binding call this tool at all (group gate)? */
export function bindingAllowsTool(binding: TokenBinding, toolName: string): boolean {
  if (!binding.permissions) return true;
  const group = toolPermissionGroup(toolName);
  // Reads ride with any write group that needs them to work, but a
  // token bound to e.g. only "push" must not read content: "read"
  // itself must be granted for read tools outside the bound groups.
  return binding.permissions.includes(group);
}

/** Why a bound token may not run in this workspace, or null. */
export function bindingWorkspaceRefusal(
  binding: TokenBinding,
  workspace: { cohortId: string | null; semesterId: string | null; named: boolean },
): string | null {
  if (!binding.cohortId) return null;
  if (workspace.named && workspace.cohortId !== binding.cohortId) {
    return `This token is bound to batch ${binding.cohortId} and cannot act in ${workspace.cohortId ?? "another batch"}.`;
  }
  if (binding.semesterId && workspace.semesterId && workspace.semesterId !== binding.semesterId) {
    return `This token is bound to semester ${binding.semesterId} of ${binding.cohortId} and cannot act in ${workspace.semesterId}.`;
  }
  return null;
}

/** One (batch, semester) slice; semesterId null is the whole batch. */
export interface BoundPair {
  cohortId: string;
  semesterId: string | null;
}

/**
 * Intersect scope pairs with the token binding. A batch-wide pair
 * (semesterId null) NARROWS to the bound semester — keeping it as-is
 * was the widening: pair predicates read null as every semester, so a
 * semester-bound token whose owner held the whole batch reached
 * sibling-semester and batch-wide rows, and passed whole-batch gates.
 */
export function intersectPairsWithBinding(
  pairs: readonly BoundPair[],
  binding: TokenBinding,
): BoundPair[] {
  if (!binding.cohortId) return pairs.map((pair) => ({ ...pair }));
  const out: BoundPair[] = [];
  for (const pair of pairs) {
    if (pair.cohortId !== binding.cohortId) continue;
    if (binding.semesterId && pair.semesterId && pair.semesterId !== binding.semesterId) continue;
    const narrowed = {
      cohortId: pair.cohortId,
      semesterId: binding.semesterId ?? pair.semesterId,
    };
    if (!out.some((p) => p.cohortId === narrowed.cohortId && p.semesterId === narrowed.semesterId)) {
      out.push(narrowed);
    }
  }
  return out;
}

/**
 * Intersect staff grants with the token binding, for surfaces that
 * reload the owner's actor scope at call time (admin/ops tools): the
 * reload must not resurrect the unbound scope the verify-time
 * intersection already subtracted. A global grant narrows to the
 * bound slice at the tier below global (instance_admin becomes the
 * slice's batch_admin, so downward granting stays downward); a
 * batch-wide grant narrows to the bound semester; other batches and
 * sibling semesters drop.
 */
export function intersectGrantsWithBinding<G extends {
  cohortId: string | null;
  semesterId?: string | null;
  role: string;
}>(grants: readonly G[], binding: TokenBinding): G[] {
  if (!binding.cohortId) return grants.map((grant) => ({ ...grant }));
  const out: G[] = [];
  for (const grant of grants) {
    if (grant.cohortId === null) {
      out.push({
        ...grant,
        cohortId: binding.cohortId,
        semesterId: binding.semesterId,
        role: grant.role === "instance_admin" ? "batch_admin" : grant.role,
      });
      continue;
    }
    if (grant.cohortId !== binding.cohortId) continue;
    if (binding.semesterId && grant.semesterId && grant.semesterId !== binding.semesterId) continue;
    out.push({ ...grant, semesterId: binding.semesterId ?? grant.semesterId ?? null });
  }
  return out;
}

/**
 * May this binding open the instance HTTP twin (version + content
 * backup)? Those routes authenticate an admin-scope token outside
 * the MCP dispatcher, so the dispatcher's group gate never ran: a
 * permissions-bound token (cohort-less, so scope stayed "admin")
 * bound to e.g. only "read" could start a content backup. The twin
 * is a system act — unbound, or the system group, nothing else. A
 * cohort binding already demotes scope below admin; refuse it here
 * too so the predicate is the whole rule in one place.
 */
export function bindingAllowsInstanceRoute(binding: TokenBinding): boolean {
  if (binding.cohortId) return false;
  return !binding.permissions || binding.permissions.includes("system");
}
