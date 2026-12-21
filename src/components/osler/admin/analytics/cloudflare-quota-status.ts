/**
 * The Cloudflare quota verdict, computed once.
 *
 * There were two computations of the same fact on the same screen: the section
 * badge and the strip badge both rendered `cfLimits.status` from the Worker,
 * while the amber "approaching Free Tier limits" banner evaluated the metric
 * cards locally. On 2026-12-21 they disagreed in public - "All Limits Healthy"
 * twice, above a banner warning about daily limits, with D1 row writes at 88%
 * of 100,000 and six hours left in the day. Both were doing what they were
 * told; nothing made them agree.
 *
 * So the verdict is one function over the cards the panel actually shows, and
 * the badges, the banner and the section header all read it. The Worker's own
 * `status` stays in the input as a floor: if the server already says a limit is
 * critical, a card-level reading cannot soften it.
 *
 * The rule is "the worst card wins", which is the only rule that makes a badge
 * safe: a badge that summarises six cards has to be at least as alarming as the
 * worst of them, or it is asserting something the cards contradict.
 */

export type QuotaStatus = "healthy" | "warning" | "critical" | "exceeded";

const RANK: Record<QuotaStatus, number> = { healthy: 0, warning: 1, critical: 2, exceeded: 3 };

/** The shape this needs from a payload; anything richer is fine. */
export interface QuotaStatusInput {
  status?: QuotaStatus | null;
  metrics?: Record<string, { status?: QuotaStatus | null } | null | undefined> | null;
}

function worst(a: QuotaStatus, b: QuotaStatus): QuotaStatus {
  return RANK[b] > RANK[a] ? b : a;
}

export function quotaStatusOf(data: QuotaStatusInput | null | undefined): QuotaStatus {
  if (!data) return "healthy";
  let verdict: QuotaStatus = data.status ?? "healthy";
  for (const metric of Object.values(data.metrics ?? {})) {
    const status = (metric?.status ?? "healthy") as QuotaStatus;
    if (status in RANK) verdict = worst(verdict, status);
  }
  return verdict;
}

/** True when the panel should warn: anything other than every card healthy. */
export function isApproachingLimits(data: QuotaStatusInput | null | undefined): boolean {
  return quotaStatusOf(data) !== "healthy";
}
