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
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const OUT = "out/.support-threads.cjs";
execFileSync(
  "npx",
  ["esbuild", "src/lib/osler/support.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", `--outfile=${OUT}`, "--log-level=error"],
  { stdio: "inherit" },
);

const { groupTicketsIntoThreads, ticketThreadId } = createRequire(import.meta.url)(`../${OUT}`);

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

if (failures.length) {
  console.error(`test:support-threads FAILED (${failures.length})`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log("test:support-threads ok: grouping, root fields, newest-message status, order");
