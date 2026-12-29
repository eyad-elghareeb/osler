/** Test helper for the human-approval gate: extract the parked
 *  approval id from a refusal and approve it directly in D1, the way
 *  the panel decide endpoint would. Fake DBs answer changes=1 for the
 *  UPDATE, which is exactly the consume path's success shape. */
export function approvalIdFrom(text: string): string | null {
  return /Approval id: ([0-9a-f-]{36})/i.exec(text)?.[1] ?? null;
}

export async function approveInDb(db: any, approvalId: string): Promise<void> {
  await db.prepare(
    "UPDATE mcp_approvals SET status = 'approved', decided_by = 'test-human', decided_at = ? WHERE id = ? AND status = 'pending'",
  ).bind(Date.now(), approvalId).run();
}

/** If `result` is an approval refusal, approve and return the id. */
export async function approveIfParked(ctx: any, result: any): Promise<string | null> {
  const text = String(result?.content?.[0]?.text ?? "");
  if (!result?.isError || !text.includes("HUMAN APPROVAL REQUIRED")) return null;
  const id = approvalIdFrom(text);
  if (!id) return null;
  await approveInDb(ctx.env.DB, id);
  return id;
}
