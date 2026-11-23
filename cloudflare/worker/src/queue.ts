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
  /** Stable id so a redelivered batch message is not delivered twice. */
  id: string;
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

/** Best-effort enqueue. A failure here falls back to inline delivery so a
 *  queue outage never silently drops a password reset or exam result. */
export async function enqueueEmails(env: QueueEnv, messages: readonly EmailMessage[]): Promise<boolean> {
  if (!(await emailQueueEnabled(env))) return false;
  try {
    await env.EMAIL_QUEUE!.sendBatch(messages.map((message) => ({
      body: {
        kind: "email" as const,
        id: crypto.randomUUID(),
        message,
      },
    })));
    return true;
  } catch {
    return false;
  }
}
