/**
 * Who may read content, and how much unauthenticated writing is allowed.
 *
 * Both are read from more than one seam: the content routes and the analytics
 * ingest share the access decision, and the write caps are checked by the
 * ingest and by the fetch handler. Keeping one copy is the point - a second
 * copy of an access check is a bypass waiting for the two to drift.
 */
import type { Env } from "../env";
import { DEFAULT_COHORT } from "../tenant";
import { requireUser } from "./session";
import { readerCoversCohort, requestReader, scopeOfEnv } from "../pack-access";
import { planLimits } from "../plan-limits";

export const UNAUTH_WRITE_SESSION_RESERVE = 7_000;

export function unauthWriteDailyCap(): number {
  return planLimits().unauthWriteDailyCap;
}

export function unauthWriteDailyCapFor(signedIn: boolean): number {
  const cap = unauthWriteDailyCap();
  if (signedIn) return cap;
  return Math.max(0, cap - Math.min(UNAUTH_WRITE_SESSION_RESERVE, Math.floor(cap / 3)));
}

export function guestWriteCounter(aid: string): string {
  return `guest:${aid}`;
}

export async function contentAccessGranted(request: Request, env: Env, ctx: ExecutionContext | undefined, url: URL): Promise<boolean> {
  // Which cohort this request is for, and which one is the instance default.
  // A request that never went through withCohort() (a unit test, the cron
  // handler) reads as the default cohort, which is the pre-cohort behaviour.
  const current = env.COHORT ?? DEFAULT_COHORT;
  const instanceDefault = env.COHORT_DEFAULT ?? DEFAULT_COHORT;
  // One identity, resolved once (pack-access.ts): guest credential, then media
  // token, then session bearer — the same order this check has always used,
  // and the same answer the paid verdict and the bucket guard get, so a paid
  // content request pays one session read instead of three.
  // No catch: a D1/session failure resolving the reader must surface as a
  // failure (the fetch handler's 500), not as a 401 that tells a signed-in
  // student they are a guest. It still never opens the gate — the throw
  // happens before any content is served.
  const reader = await requestReader({ request, env, url, session: () => requireUser(request, env, ctx) });
  // On a seam-bound env the scope was already authorized against the
  // reader's memberships/grants before any route ran — including a URL
  // naming a group cohort the session is not currently active in, or a
  // past semester. Re-judging the student against their ACTIVE cohort
  // here refused exactly those legitimate deep links with a 401 while
  // every other route served them. Guest/media claims must still equal
  // the scope (the seam refused a mismatch, but the claim is the whole
  // credential, so it is checked again where the bytes are).
  if (scopeOfEnv(env)) {
    if (reader.kind === "staff" || reader.kind === "student") return true;
    if (reader.kind === "guest" || reader.kind === "media") {
      return readerCoversCohort(reader, current, instanceDefault) &&
        (!env.SEMESTER || (reader.semester ?? null) === env.SEMESTER);
    }
    return false;
  }
  // Staff read across cohorts; a student reads the cohort they belong to;
  // a guest credential belongs to the cohort it was minted for. On the
  // default cohort every student is allowed, exactly as before.
  return readerCoversCohort(reader, current, instanceDefault);
}
