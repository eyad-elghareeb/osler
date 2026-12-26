/**
 * Support tickets — user-reported problems (Settings / QBank / Library).
 *
 * Types live here (not in types.ts) because tickets are user data, not
 * content. Every filed report is kept as a local receipt in IndexedDB so the
 * Settings → Support history works offline; delivery to the Worker happens
 * through `cloud.ts` and is marked on the receipt. Signed-in reporters get
 * their account attached server-side; guests stay anonymous but still show
 * up in the admin queue.
 */

import {
  CloudApiError,
  fetchMySupportTickets,
  fetchSupportThreads,
  fetchSupportTicketsStatus,
  readCloudSession,
  submitSupportTicket,
  type SupportMessage,
  type SupportThreadSummary,
} from "@/lib/osler/cloud";
import { accountScopedKey, getAccountScopedSetting, settings } from "@/lib/osler/storage";
import { readLocal } from "@/lib/osler/local";
import { capturedIdentityMayProceed } from "@/lib/osler/account-conflict";
import { randomId } from "@/lib/osler/random";
import { TICKET_SOURCES } from "@/lib/osler/support-ticket-sources";
import type { StringKey } from "@/lib/osler/i18n";

export type TicketStatus = "open" | "in_progress" | "resolved";
/** The wire values a ticket's `source` may take. Derived from the client-side
 *  allowlist so a new report surface is a one-line change, and the worker's
 *  mirror of the list is pinned against it by ticket-source.test.ts. */
export type TicketSource = (typeof TICKET_SOURCES)[number];
export type TicketCategory = "bug" | "content" | "feature" | "other";

/** Full question payload attached to QBank reports — mirrors the AI
 *  assistant's questionContext (stem + choices + correct) plus the fields
 *  admins need to fix content: the explanation and the reporter's choice. */
export interface TicketQuestionContext {
  stem: string;
  choices?: string[];
  correct?: number;
  explanation?: string;
  /** Index of the reporter's chosen choice at report time. */
  selected?: number;
  /** Declared language of the reported pack ("en" | "ar"). The admin preview
   *  labels the choices the way the reporter saw them — Latin letters vs the
   *  abjad order. Absent on tickets filed before this was recorded. */
  lang?: string;
}

/** The card a flashcard report was filed from. Field-for-field what the student
 *  saw: a cloze report carries the deletion it was on, so the admin can
 *  reproduce the exact blank the reporter could not answer. */
export interface TicketCardContext {
  id?: string;
  type?: string;
  front?: string;
  back?: string;
  text?: string;
  extra?: string;
  /** Which cloze deletion the reporter was answering, or null for a basic card. */
  clozeIdx?: number | null;
}

export interface TicketContext {
  packUid?: string;
  packTitle?: string;
  qid?: string;
  /** Engine the report was filed from, when it is not the default for the
   *  source. A flashcard report carries this because the admin "open in
   *  editor" shortcut has to pick a content category, and the ticket's
   *  `source` is what tells it which pack folder to look under. */
  engine?: string;
  questionExcerpt?: string;
  /** The reporter's chosen answer text at report time. */
  selectedAnswer?: string;
  articleTitle?: string;
  articleFile?: string;
  question?: TicketQuestionContext;
  /** The reported flashcard — the flashcard counterpart of `question`, so an
   *  admin sees WHAT was reported instead of a title snippet and an id.
   *  Bounded: the context is capped at 16KB end to end (client + worker), and
   *  a card body carrying 30 inline image tags is exactly the payload that
   *  would blow the budget for the identifiers too. */
  card?: TicketCardContext;
  /** Follow-up messages carry the root ticket's id here so the whole
   *  back-and-forth groups into one chat thread (no worker changes — each
   *  message is still its own ticket row server-side). */
  threadId?: string;
}

export interface SupportTicket {
  id: string;
  /** The human-facing ticket number (bare digits). Present once the Worker
   *  has accepted the ticket; absent on a queued one, and on an instance
   *  whose database predates the counter. Always shown beside its word
   *  ("تذكرة 1042") — a bare number reads as a page or a question. */
  ticketNo?: number;
  source: TicketSource;
  category: TicketCategory;
  subject: string;
  message: string;
  context?: TicketContext;
  createdAt: number;
  status: TicketStatus;
  reply?: string | null;
  updatedAt?: number;
  version?: number;
  threadId?: string;
  deletedAt?: number;
  /** Guest-only bearer secret returned when the ticket is filed. */
  accessToken?: string;
  /** Guest-only: the access token of the THREAD this ticket follows up on, so
   *  the Worker can verify the caller may append to it. Never sent for a new
   *  report, and never used as this ticket's own token. */
  threadAccessToken?: string;
  /** True once the Worker accepted the ticket. */
  synced: boolean;
  /** Delivery retry state for offline/queued reports. */
  attempts: number;
  lastAttemptAt?: number;
  nextAttemptAt?: number;
  lastError?: string;
  dead?: boolean;
}

const RECEIPTS_KEY = "support-ticket-receipts";
const MAX_RECEIPTS = 200;
const MAX_DELIVERY_ATTEMPTS = 8;
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 30 * 60_000;

function receiptsKey(): string {
  return accountScopedKey(RECEIPTS_KEY);
}

/** Client-side mirrors of the Worker caps (see TICKET_BODY_MAX_BYTES and the
 *  field slices in handleSupportTicketCreate). Enforced here so oversized
 *  input never leaves the device — and never bloats the IndexedDB receipts —
 *  even when the dialog's maxLength attributes are bypassed. */
export const TICKET_SUBJECT_MAX = 200;
export const TICKET_MESSAGE_MAX = 5000;
const TICKET_CONTEXT_MAX = 16_000;

/** Shrink an over-budget context while keeping the identifiers admins need
 *  (pack/article ids and titles). The full question and card payloads are the
 *  only fields that can realistically blow the budget, so they go first —
 *  excerpt and answer next, identifiers last. */
function trimTicketContext(context: TicketContext | undefined): TicketContext | undefined {
  if (!context) return undefined;
  if (JSON.stringify(context).length <= TICKET_CONTEXT_MAX) return context;
  const { question, card, questionExcerpt, selectedAnswer, ...identifiers } = context;
  if (JSON.stringify(identifiers).length <= TICKET_CONTEXT_MAX) return identifiers;
  const trimmed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(identifiers)) {
    trimmed[key] = typeof value === "string" ? value.slice(0, 500) : value;
  }
  return trimmed as TicketContext;
}

export const TICKET_CATEGORIES: TicketCategory[] = ["bug", "content", "feature", "other"];

export const TICKET_STATUS_I18N: Record<TicketStatus, StringKey> = {
  open: "support.status.open",
  in_progress: "support.status.inProgress",
  resolved: "support.status.resolved",
};

export const TICKET_CATEGORY_I18N: Record<TicketCategory, StringKey> = {
  bug: "support.category.bug",
  content: "support.category.content",
  feature: "support.category.feature",
  other: "support.category.other",
};

async function readReceipts(): Promise<SupportTicket[]> {
  readCloudSession();
  try {
    const raw = await getAccountScopedSetting(RECEIPTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((t) => ({ ...t, attempts: t.attempts ?? 0 })) : [];
  } catch {
    return [];
  }
}

async function writeReceipts(tickets: SupportTicket[]): Promise<void> {
  const pending = tickets.filter((t) => !t.synced && !t.dead);
  const completed = tickets.filter((t) => t.synced || t.dead);
  await settings.set(receiptsKey(), JSON.stringify([...pending, ...completed].slice(0, MAX_RECEIPTS)));
}

/** All locally-known tickets (newest first), merged with any server-side
 *  status/reply updates for signed-in users. Never throws. */
function retryDelay(attempts: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), RETRY_MAX_MS);
}

async function deliverTicket(ticket: SupportTicket): Promise<SupportTicket> {
  const next: SupportTicket = { ...ticket, attempts: (ticket.attempts ?? 0) + 1, lastAttemptAt: Date.now(), lastError: undefined, nextAttemptAt: undefined, dead: false };
  try {
    const result = await submitSupportTicket({ ...next, context: next.context as Record<string, unknown> | undefined });
    // The Worker refiles under a fresh id when the client-chosen one
    // collided with another student's ticket; adopt the row the message
    // actually landed in, or the receipt polls a stranger's ticket (and
    // never sees its own reply). The flush map is keyed by the old id, so
    // the persisted receipt is replaced in place.
    const adoptedId = typeof result.id === "string" && result.id ? result.id : next.id;
    return {
      ...next,
      id: adoptedId,
      threadId: typeof result.threadId === "string" && result.threadId ? result.threadId : next.threadId,
      context: next.context && next.context.threadId === next.id && adoptedId !== next.id
        ? { ...next.context, threadId: typeof result.threadId === "string" && result.threadId ? result.threadId : adoptedId }
        : next.context,
      synced: true, accessToken: result.accessToken ?? next.accessToken, ticketNo: result.ticketNo ?? next.ticketNo, lastError: undefined, nextAttemptAt: undefined,
    };
  } catch (error) {
    const status = error instanceof CloudApiError ? error.status : 0;
    const permanent = status >= 400 && status < 500 && status !== 408 && status !== 425 && status !== 429;
    return { ...next, synced: false, dead: permanent || next.attempts >= MAX_DELIVERY_ATTEMPTS, lastError: error instanceof Error ? error.message : "Delivery failed", nextAttemptAt: Date.now() + retryDelay(next.attempts) };
  }
}

/**
 * Deliver due tickets one at a time, re-checking `mayProceed` before
 * each delivery and again before persisting. The check is not a
 * formality: delivery re-reads the live session token and the receipt
 * write lands in the active account scope, so an account switch (or
 * a guest signing in) mid-flush would attach the remaining tickets
 * to — and write their receipts under — whoever signed in next.
 * Aborting leaves the undelivered rest queued; already-delivered
 * tickets whose receipts could not be persisted stay queued on disk
 * too and simply re-deliver (same id) on a later flush.
 * Exported for the switch-mid-flush test.
 */
export async function flushDueTickets<T extends { id: string }>(input: {
  due: readonly T[];
  mayProceed: () => boolean;
  deliver: (ticket: T) => Promise<T>;
  persist: (delivered: ReadonlyMap<string, T>) => Promise<void>;
}): Promise<{ delivered: Map<string, T>; persisted: boolean }> {
  const delivered = new Map<string, T>();
  for (const ticket of input.due) {
    if (!input.mayProceed()) return { delivered, persisted: false };
    delivered.set(ticket.id, await input.deliver(ticket));
  }
  if (!input.mayProceed()) return { delivered, persisted: false };
  await input.persist(delivered);
  return { delivered, persisted: true };
}

/** Retry queued reports on startup, reconnect, and manual refresh.
 *  While the account-conflict choice is still owed, queued reports
 *  stay queued: delivering one attaches local data to the new account
 *  before the user chooses, and a keep-cloud wipe would then discard
 *  the receipt of a ticket already sent. The session provider flushes
 *  when the gate clears (after claiming guest receipts into the
 *  account scope). Guests have no account to attach to and flush
 *  anonymously as before.
 *
 *  Identity is captured before the receipts are even read and
 *  re-checked before every delivery and before the receipt write
 *  (flushDueTickets): a switch mid-flush aborts with the rest still
 *  queued instead of delivering under the new account. */
export async function flushPendingTickets(): Promise<SupportTicket[]> {
  if (typeof navigator !== "undefined" && !navigator.onLine) return [];
  const capturedUserId = readCloudSession()?.user.id ?? null;
  const mayProceed = () =>
    capturedIdentityMayProceed({
      capturedUserId,
      currentUserId: readCloudSession()?.user.id ?? null,
      marker: readLocal("osler-last-cloud-user-id"),
    });
  const receipts = await readReceipts();
  if (!mayProceed()) return receipts;
  const now = Date.now();
  const due = receipts.filter((t) => !t.synced && !t.dead && (t.nextAttemptAt ?? 0) <= now);
  if (!due.length) return receipts;
  const { delivered } = await flushDueTickets({
    due,
    mayProceed,
    deliver: deliverTicket,
    persist: (done) => writeReceipts(receipts.map((t) => done.get(t.id) ?? t)),
  });
  return receipts.map((t) => delivered.get(t.id) ?? t);
}

async function refreshGuestReceiptStatuses(local: SupportTicket[]): Promise<boolean> {
  const withTokens = local.filter((t) => t.accessToken);
  if (!withTokens.length) return false;
  const statuses = await fetchSupportTicketsStatus(
    withTokens.map((t) => t.id),
    Object.fromEntries(withTokens.map((t) => [t.id, t.accessToken as string])),
  );
  if (!Array.isArray(statuses)) return false;
  const byId = new Map(statuses.map((s) => [(s as SupportTicket).id, s as SupportTicket]));
  let modified = false;
  for (const rec of withTokens) {
    const match = byId.get(rec.id);
    if (!match) continue;
    for (const field of ["status", "reply", "updatedAt", "version", "threadId", "deletedAt", "ticketNo"] as const) {
      if (match[field] != null && match[field] !== rec[field]) {
        (rec as any)[field] = match[field];
        modified = true;
      }
    }
    rec.synced = true;
  }
  return modified;
}

function threadSummaryToTicket(thread: SupportThreadSummary, messages: SupportMessage[], accessToken?: string): SupportTicket {
  const root = messages.find((m) => m.authorType === "user") ?? messages[0];
  const adminReplies = messages.filter((m) => m.authorType === "admin").map((m) => m.message).filter(Boolean);
  return {
    id: thread.id,
    ticketNo: typeof thread.ticketNo === "number" ? thread.ticketNo : undefined,
    threadId: thread.id,
    source: (thread.source || "settings") as TicketSource,
    category: (thread.category || "other") as TicketCategory,
    subject: thread.subject,
    message: root?.message ?? "",
    context: (thread.context ?? undefined) as TicketContext | undefined,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    status: (thread.status || "open") as TicketStatus,
    version: thread.version,
    reply: adminReplies.at(-1) ?? null,
    accessToken,
    synced: true,
    attempts: 0,
  };
}

function threadSummaryToTickets(result: { threads: SupportThreadSummary[]; nextCursor: string | null } | null): SupportTicket[] {
  if (!result?.threads?.length) return [];
  return result.threads.map((thread) => threadSummaryToTicket(thread, thread.messages || []));
}

export async function listMyTickets(): Promise<SupportTicket[]> {
  let local = await flushPendingTickets();
  try {
    const accessTokens = Object.fromEntries(local.filter((t) => t.accessToken).map((t) => [t.threadId ?? t.id, t.accessToken as string]));
    // The worker paginates at 50 threads; follow the cursor so long-lived
    // accounts can see history from every device, bounded to avoid a runaway
    // fetch on a corrupted cursor.
    const pages: NonNullable<Awaited<ReturnType<typeof fetchSupportThreads>>>[] = [];
    let cursor = "";
    for (let i = 0; i < 10; i++) {
      const page = await fetchSupportThreads(cursor, accessTokens);
      if (!page?.threads?.length) break;
      pages.push(page);
      if (!page.nextCursor || page.nextCursor === cursor) break;
      cursor = page.nextCursor;
    }
    if (pages.length) {
      const remote = pages.flatMap((page) => threadSummaryToTickets(page));
      const byId = new Map(local.map((t) => [t.id, t]));
      for (const item of remote) byId.set(item.id, { ...byId.get(item.id), ...item });
      local = [...byId.values()];
      await writeReceipts(local);
      return local.filter((t) => !t.deletedAt).sort((a, b) => b.createdAt - a.createdAt);
    }
  } catch {
    // Fall through to the legacy ticket endpoints for older/partially migrated
    // Workers. Local receipts remain authoritative for offline delivery state.
  }
  try {
    const remote = await fetchMySupportTickets();
    if (Array.isArray(remote)) {
      const byId = new Map(local.map((t) => [t.id, t]));
      for (const r of remote) {
        const item = r as SupportTicket;
        const rec = byId.get(item.id);
        if (rec) {
          rec.status = item.status ?? rec.status;
          rec.reply = item.reply ?? rec.reply;
          rec.updatedAt = typeof item.updatedAt === "number" ? item.updatedAt : rec.updatedAt;
          rec.version = typeof item.version === "number" ? item.version : rec.version;
          rec.threadId = item.threadId ?? rec.threadId;
          rec.deletedAt = item.deletedAt ?? rec.deletedAt;
          rec.synced = true;
        } else {
          local.push({ ...item, synced: true });
        }
      }
      if (await refreshGuestReceiptStatuses(local)) await writeReceipts(local);
      await writeReceipts(local);
    } else if (local.length > 0) {
      // Guest or local tickets: fetch status directly by receipt IDs
      const statuses = await fetchSupportTicketsStatus(
        local.map((t) => t.id),
        Object.fromEntries(local.filter((t) => t.accessToken).map((t) => [t.id, t.accessToken as string])),
      );
      if (Array.isArray(statuses) && statuses.length > 0) {
        const byId = new Map(statuses.map((s) => [(s as SupportTicket).id, s as SupportTicket]));
        let modified = false;
        for (const rec of local) {
          const match = byId.get(rec.id);
          if (match) {
            if (match.status && match.status !== rec.status) {
              rec.status = match.status;
              modified = true;
            }
            if (match.reply !== undefined && match.reply !== rec.reply) {
              rec.reply = match.reply;
              modified = true;
            }
            if (typeof match.updatedAt === "number" && match.updatedAt !== rec.updatedAt) {
              rec.updatedAt = match.updatedAt;
              modified = true;
            }
            if (typeof match.version === "number" && match.version !== rec.version) {
              rec.version = match.version;
              modified = true;
            }
            if (match.threadId && match.threadId !== rec.threadId) {
              rec.threadId = match.threadId;
              modified = true;
            }
            if (match.deletedAt && match.deletedAt !== rec.deletedAt) {
              rec.deletedAt = match.deletedAt;
              modified = true;
            }
            rec.synced = true;
          }
        }
        if (modified) {
          await writeReceipts(local);
        }
      }
    }
  } catch {
    // Offline / cloud disabled — local receipts are still shown.
  }
  return [...local].filter((t) => !t.deletedAt).sort((a, b) => b.createdAt - a.createdAt);
}

/** Deep-link event fired by the notification center (detail: { threadId })
 *  so Settings → Support opens the right chat thread. The section mounts
 *  async (code-split), so senders retry delivery a few times. */
export const OPEN_SUPPORT_THREAD_EVENT = "osler-open-support-thread";

/** Root thread id for a ticket — follow-ups point at the first report. */
export function ticketThreadId(ticket: Pick<SupportTicket, "id" | "context" | "threadId">): string {
  return ticket.threadId ?? ticket.context?.threadId ?? ticket.id;
}

export interface TicketThread {
  id: string;
  subject: string;
  category: TicketCategory;
  source: TicketSource;
  /** Status of the latest message in the thread. */
  status: TicketStatus;
  /** Every message oldest-first (root report + follow-ups). */
  tickets: SupportTicket[];
  latestAt: number;
  hasReply: boolean;
}

/** Group receipts into chat threads (newest activity first). */
export function groupTicketsIntoThreads(tickets: SupportTicket[]): TicketThread[] {
  const byId = new Map<string, SupportTicket[]>();
  for (const t of tickets) {
    const key = ticketThreadId(t);
    const list = byId.get(key) ?? [];
    list.push(t);
    byId.set(key, list);
  }
  const threads: TicketThread[] = [];
  for (const [id, list] of byId) {
    const sorted = [...list].sort((a, b) => a.createdAt - b.createdAt);
    const root = sorted[0];
    const latest = sorted[sorted.length - 1];
    threads.push({
      id,
      subject: root.subject.replace(/^Re:\s*/i, ""),
      category: root.category,
      source: root.source,
      // The thread reads as its newest message: a resolved root plus a fresh
      // follow-up is an open conversation again, and ranking by the most
      // advanced status left that follow-up showing "Resolved" while it waited
      // for an answer.
      status: latest.status,
      tickets: sorted,
      latestAt: Math.max(...sorted.map((t) => t.createdAt)),
      hasReply: sorted.some((t) => !!t.reply),
    });
  }
  return threads.sort((a, b) => b.latestAt - a.latestAt);
}

/** Send a chat follow-up inside a thread: files a linked ticket carrying the
 *  root context (pack/article pointers stay attached for the admins). */
export async function fileFollowUp(thread: TicketThread, message: string): Promise<SupportTicket> {
  const root = thread.tickets[0];
  return fileTicket({
    source: root.source,
    category: root.category,
    subject: `Re: ${thread.subject}`.slice(0, TICKET_SUBJECT_MAX),
    message,
    context: { ...root.context, threadId: thread.id },
    // The Worker only lets a follow-up join a thread the caller can already
    // read; a guest proves that with the root ticket's token.
    ...(root.accessToken ? { threadAccessToken: root.accessToken } : {}),
  });
}

/** File a new report: persist a local receipt immediately, then attempt
 *  delivery. Returns the receipt (check `synced` for delivery state). */
export async function fileTicket(input: {
  source: TicketSource;
  category: TicketCategory;
  subject: string;
  message: string;
  context?: TicketContext;
  threadAccessToken?: string;
}): Promise<SupportTicket> {
  const ticket: SupportTicket = {
    id: randomId(),
    createdAt: Date.now(),
    status: "open",
    synced: false,
    attempts: 0,
    ...(readCloudSession() ? {} : { accessToken: `${randomId()}${randomId()}` }),
    ...input,
    subject: input.subject.trim().slice(0, TICKET_SUBJECT_MAX),
    message: input.message.trim().slice(0, TICKET_MESSAGE_MAX),
    context: trimTicketContext(input.context),
  };
  ticket.threadId = ticket.context?.threadId ?? ticket.id;
  const receipts = await readReceipts();
  await writeReceipts([ticket, ...receipts]);
  try {
    const { registerTicketForNotifications } = await import("@/lib/osler/notifications");
    await registerTicketForNotifications(ticket.id, ticket.status);
  } catch {}
  const delivered = await deliverTicket(ticket);
  ticket.synced = delivered.synced;
  ticket.accessToken = delivered.accessToken ?? ticket.accessToken;
  ticket.attempts = delivered.attempts;
  ticket.lastAttemptAt = delivered.lastAttemptAt;
  ticket.nextAttemptAt = delivered.nextAttemptAt;
  ticket.lastError = delivered.lastError;
  ticket.dead = delivered.dead;
  await writeReceipts((await readReceipts()).map((t) => (t.id === ticket.id ? delivered : t)));
  return delivered;
}
