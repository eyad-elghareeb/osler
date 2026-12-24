// ---------------------------------------------------------------------------
// Optional Queues integration: email fan-out off the request path.
//
// Exam-result release can mail a whole cohort. Doing that inline is bounded by
// the per-invocation subrequest ledger and can time out. With the `EMAIL_QUEUE`
// binding AND `worker.async.emailQueue` enabled in the admin config, the
// producer enqueues one job per recipient and returns immediately; a Queue
// consumer delivers them with retries and a dead-letter queue. Without either,
// sendEmailBatch keeps its current inline behaviour (free-plan safe).
// ---------------------------------------------------------------------------

import { readConfigForRequest } from "./caching";
import type { EmailMessage } from "./email";

export interface EmailJob {
  kind: "email";
  message: EmailMessage;
}

export interface QueueEnv {
  EMAIL_QUEUE?: Queue<EmailJob>;
  CONTENT?: R2Bucket;
  CONFIG_CACHE?: KVNamespace;
}

export async function emailQueueEnabled(env: QueueEnv): Promise<boolean> {
  if (!env.EMAIL_QUEUE) return false;
  try {
    const cfg = await readConfigForRequest<{ worker?: { async?: { emailQueue?: unknown } } }>(env);
    return cfg?.worker?.async?.emailQueue === true;
  } catch {
    return false;
  }
}

/** Cloudflare Queues accepts at most 100 messages per sendBatch call. The
 *  old code handed the whole cohort to one call, so any release over 100
 *  students threw here and dumped the entire fan-out back onto the inline
 *  path the queue exists to avoid. */
const QUEUE_BATCH_MAX = 100;

/**
 * Best-effort enqueue, in sendBatch-sized chunks. Returns how many messages
 * actually landed in the queue: 0 when the queue is off or unreachable (the
 * caller delivers everything inline), the full count on success, and a
 * partial count when a later chunk fails — the caller then delivers only
 * the remainder inline, so nobody is mailed twice. Each job gets an
 * idempotency key here, once, so a consumer retry of a job whose first
 * attempt delivered is deduped by the relay instead of re-mailing.
 */
export async function enqueueEmails(env: QueueEnv, messages: readonly EmailMessage[]): Promise<number> {
  if (!(await emailQueueEnabled(env))) return 0;
  let enqueued = 0;
  for (let i = 0; i < messages.length; i += QUEUE_BATCH_MAX) {
    const chunk = messages.slice(i, i + QUEUE_BATCH_MAX);
    try {
      await env.EMAIL_QUEUE!.sendBatch(chunk.map((message) => ({
        body: {
          kind: "email" as const,
          message: { ...message, idempotencyKey: message.idempotencyKey ?? crypto.randomUUID() },
        },
      })));
      enqueued += chunk.length;
    } catch {
      return enqueued;
    }
  }
  return enqueued;
}
