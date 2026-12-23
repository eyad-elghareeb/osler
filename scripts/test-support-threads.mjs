#!/usr/bin/env node
/**
 * Support thread grouping: `npm run test:support-threads`.
 *
 * Settings -> Support lists one row per conversation, and the badge on that row
 * is the only signal telling the user whether their report still needs an
 * answer. The grouping is pure (receipts in, threads out), so the rules are
 * pinned here: which ticket starts a thread, which one decides the subject,
 * how a follow-up joins its root, and - the reason this test exists - that the
 * thread status follows the NEWEST message rather than the most advanced one,
 * so a fresh follow-up cannot show as "Resolved" while it waits for a reply.
 */
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.support-threads.cjs";
runNpx(
  ["esbuild", "src/lib/osler/support.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", `--outfile=${OUT}`, "--log-level=error"],
);

const { groupTicketsIntoThreads, ticketThreadId, flushDueTickets } = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

let seq = 0;
/** A receipt in the shape `fileTicket` writes. */
const ticket = (over = {}) => ({
  id: over.id ?? `t${++seq}`,
  source: "app",
  category: "bug",
  subject: "Bug report",
  message: "message",
  createdAt: 1_000,
  status: "open",
  synced: true,
  attempts: 0,
  ...over,
});

/* -- Thread identity ----------------------------------------------- */
eq(ticketThreadId(ticket({ id: "a" })), "a", "a root ticket is its own thread");
eq(ticketThreadId(ticket({ id: "a", threadId: "root" })), "root", "an explicit threadId wins");
eq(ticketThreadId(ticket({ id: "a", context: { threadId: "root" } })), "root", "a context threadId is used when there is no explicit one");
eq(
  ticketThreadId(ticket({ id: "a", threadId: "explicit", context: { threadId: "ctx" } })),
  "explicit",
  "an explicit threadId beats the context one",
);

/* -- A single ticket ----------------------------------------------- */
{
  const [thread] = groupTicketsIntoThreads([ticket({ id: "solo", createdAt: 500, status: "in_progress" })]);
  eq(thread.id, "solo", "one ticket makes one thread");
  eq(thread.tickets.length, 1, "the thread holds the ticket");
  eq(thread.status, "in_progress", "the thread carries the ticket status");
  eq(thread.latestAt, 500, "latestAt is the ticket time");
  eq(thread.hasReply, false, "a ticket with no reply reports no reply");
}

/* -- A follow-up joins its root, oldest first ---------------------- */
{
  const threads = groupTicketsIntoThreads([
    ticket({ id: "f1", threadId: "root", createdAt: 2_000, subject: "Re: Bug report" }),
    ticket({ id: "root", createdAt: 1_000, subject: "Bug report", category: "billing", source: "pwa" }),
  ]);
  eq(threads.length, 1, "a follow-up does not create a second thread");
  const [thread] = threads;
  eq(thread.id, "root", "the thread takes the root id");
  eq(thread.tickets.map((t) => t.id), ["root", "f1"], "the thread lists its messages oldest first");
  eq(thread.subject, "Bug report", "the root subject loses the follow-up's Re: prefix");
  eq(thread.category, "billing", "the root decides the category");
  eq(thread.source, "pwa", "the root decides the source");
  eq(thread.latestAt, 2_000, "latestAt is the newest message");
}

/* -- A context-only follow-up still joins the root ----------------- */
{
  const threads = groupTicketsIntoThreads([
    ticket({ id: "root", createdAt: 1_000 }),
    ticket({ id: "f1", createdAt: 2_000, context: { threadId: "root" } }),
  ]);
  eq(threads.length, 1, "a context threadId groups the follow-up");
  eq(threads[0].tickets.map((t) => t.id), ["root", "f1"], "the context follow-up sorts after the root");
}

/* -- The status follows the NEWEST message ------------------------- */
{
  const [thread] = groupTicketsIntoThreads([
    ticket({ id: "root", createdAt: 1_000, status: "resolved" }),
    ticket({ id: "f1", threadId: "root", createdAt: 2_000, status: "open" }),
  ]);
  eq(thread.status, "open", "a fresh follow-up on a resolved thread reads as open");
}
{
  const [thread] = groupTicketsIntoThreads([
    ticket({ id: "root", createdAt: 1_000, status: "open" }),
    ticket({ id: "f1", threadId: "root", createdAt: 2_000, status: "resolved" }),
  ]);
  eq(thread.status, "resolved", "a resolved reply closes the thread");
}
{
  const [thread] = groupTicketsIntoThreads([
    ticket({ id: "root", createdAt: 1_000, status: "in_progress" }),
    ticket({ id: "f1", threadId: "root", createdAt: 2_000, status: "resolved" }),
    ticket({ id: "f2", threadId: "root", createdAt: 3_000, status: "open" }),
  ]);
  eq(thread.status, "open", "the newest of three messages decides the status");
}
{
  const [thread] = groupTicketsIntoThreads([
    ticket({ id: "root", createdAt: 1_000, status: "open" }),
    ticket({ id: "f1", threadId: "root", createdAt: 2_000, status: "in_progress" }),
  ]);
  eq(thread.status, "in_progress", "an in-progress reply shows as in progress");
}

/* -- Replies ------------------------------------------------------- */
{
  const [thread] = groupTicketsIntoThreads([
    ticket({ id: "root", createdAt: 1_000 }),
    ticket({ id: "f1", threadId: "root", createdAt: 2_000, reply: "We are on it" }),
  ]);
  eq(thread.hasReply, true, "any reply in the thread marks it answered");
}

/* -- Thread order -------------------------------------------------- */
{
  const threads = groupTicketsIntoThreads([
    ticket({ id: "old", createdAt: 1_000 }),
    ticket({ id: "new", createdAt: 9_000 }),
    ticket({ id: "mid", createdAt: 5_000 }),
  ]);
  eq(threads.map((t) => t.id), ["new", "mid", "old"], "threads are listed newest activity first");
}

/* -- No receipts --------------------------------------------------- */
{
  const threads = groupTicketsIntoThreads([]);
  eq(threads, [], "no receipts means no threads");
}

/* -- Flush: an identity switch mid-flush aborts, rest stays queued - */
// flushPendingTickets captures the signed-in identity (or guest) and
// re-checks it via mayProceed before each delivery and before the
// receipt write, because delivery re-reads the live token and the
// write lands in the active account scope. Drive that loop here with
// the identity flipping during a delivery.
{
  const due = [{ id: "t1" }, { id: "t2" }, { id: "t3" }];
  const deliveredIds = [];
  let persisted = null;
  let currentUserId = "user-a";
  const result = await flushDueTickets({
    due,
    mayProceed: () => currentUserId === "user-a",
    deliver: async (t) => {
      deliveredIds.push(t.id);
      currentUserId = "user-b"; // switch lands during the first delivery
      return { ...t, synced: true };
    },
    persist: async (done) => { persisted = [...done.keys()]; },
  });
  eq(deliveredIds, ["t1"], "switch mid-flush: only the in-flight ticket was delivered");
  eq([...result.delivered.keys()], ["t1"], "switch mid-flush: t2/t3 were never attempted");
  eq(result.persisted, false, "switch mid-flush: receipts are not written under the new account");
  eq(persisted, null, "switch mid-flush: persist was never called");
}
{
  // Guest signing in mid-flush is the same abort (captured null).
  const deliveredIds = [];
  let currentUserId = null;
  const result = await flushDueTickets({
    due: [{ id: "g1" }, { id: "g2" }],
    mayProceed: () => currentUserId === null,
    deliver: async (t) => {
      deliveredIds.push(t.id);
      currentUserId = "user-a";
      return { ...t, synced: true };
    },
    persist: async () => { throw new Error("must not persist"); },
  });
  eq(deliveredIds, ["g1"], "guest sign-in mid-flush: the rest stays queued");
  eq(result.persisted, false, "guest sign-in mid-flush: no receipt write under the account");
}
{
  // Switch during the LAST delivery: everything delivered, but the
  // receipt write still aborts (they re-deliver by id next flush).
  let currentUserId = "user-a";
  let persistCalls = 0;
  const result = await flushDueTickets({
    due: [{ id: "t1" }],
    mayProceed: () => currentUserId === "user-a",
    deliver: async (t) => { currentUserId = null; return { ...t, synced: true }; },
    persist: async () => { persistCalls++; },
  });
  eq([...result.delivered.keys()], ["t1"], "sign-out during last delivery: ticket delivered");
  eq(result.persisted, false, "sign-out during last delivery: receipt write aborted");
  eq(persistCalls, 0, "sign-out during last delivery: persist never called");
}
{
  // Stable identity: every due ticket delivers, persist runs once.
  let persisted = null;
  const result = await flushDueTickets({
    due: [{ id: "t1" }, { id: "t2" }],
    mayProceed: () => true,
    deliver: async (t) => ({ ...t, synced: true }),
    persist: async (done) => { persisted = [...done.keys()]; },
  });
  eq(persisted, ["t1", "t2"], "stable identity: receipts persist for every delivery");
  eq(result.persisted, true, "stable identity: flush reports persisted");
}
{
  // Gate already closed at the first check: nothing is attempted.
  let attempts = 0;
  const result = await flushDueTickets({
    due: [{ id: "t1" }],
    mayProceed: () => false,
    deliver: async (t) => { attempts++; return t; },
    persist: async () => { attempts++; },
  });
  eq(attempts, 0, "closed gate: no delivery and no persist attempted");
  eq(result.persisted, false, "closed gate: flush reports not persisted");
}

if (failures.length) {
  console.error(`test:support-threads FAILED (${failures.length})`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log("test:support-threads ok: grouping, root fields, newest-message status, order, switch-mid-flush abort");
