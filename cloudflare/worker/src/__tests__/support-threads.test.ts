import { describe, it, expect } from "vitest";
import { supportThreadsWithMessages } from "../support-threads";
import { ticketThreadIdFor } from "../support";

/** stands in for mapSupportMessageRow in index.ts */
const mapMessage = (row: any) => ({ id: row.id, threadId: row.thread_id, message: row.message });

const threads = [
  { id: "t1", subject: "First" },
  { id: "t2", subject: "Second" },
  { id: "t3", subject: "Third" },
];

describe("supportThreadsWithMessages", () => {
  it("returns an empty array for every thread when there are no message rows", () => {
    const out = supportThreadsWithMessages(threads, [], mapMessage);
    expect(out).toHaveLength(3);
    expect(out.every((t) => t.messages.length === 0)).toBe(true);
  });

  it("groups each message under its own thread", () => {
    const out = supportThreadsWithMessages(
      threads,
      [
        { id: "m1", thread_id: "t1", message: "hello" },
        { id: "m2", thread_id: "t2", message: "world" },
      ],
      mapMessage,
    );
    expect(out[0].messages.map((m: any) => m.message)).toEqual(["hello"]);
    expect(out[1].messages.map((m: any) => m.message)).toEqual(["world"]);
    expect(out[2].messages).toEqual([]);
  });

  it("preserves the caller's row order within a thread", () => {
    const out = supportThreadsWithMessages(
      [{ id: "t1", subject: "First" }],
      [
        { id: "m1", thread_id: "t1", message: "first" },
        { id: "m2", thread_id: "t1", message: "second" },
        { id: "m3", thread_id: "t1", message: "third" },
      ],
      mapMessage,
    );
    expect(out[0].messages.map((m: any) => m.message)).toEqual(["first", "second", "third"]);
  });

  // The visibility boundary: the authorized thread list defines what can be
  // returned, so a message row for any other thread must not leak through even
  // if the query's WHERE clause were ever loosened.
  it("drops rows belonging to a thread outside the authorized list", () => {
    const out = supportThreadsWithMessages(
      [{ id: "t1", subject: "First" }],
      [
        { id: "m1", thread_id: "t1", message: "mine" },
        { id: "m2", thread_id: "someone-elses-thread", message: "not mine" },
      ],
      mapMessage,
    );
    expect(out[0].messages.map((m: any) => m.message)).toEqual(["mine"]);
  });

  it("ignores rows with a non-string thread_id instead of throwing", () => {
    const out = supportThreadsWithMessages(
      [{ id: "t1", subject: "First" }],
      [
        { id: "m1", thread_id: null, message: "orphan" },
        { id: "m2", thread_id: 42, message: "orphan" },
        { id: "m3", thread_id: "t1", message: "mine" },
      ],
      mapMessage,
    );
    expect(out[0].messages.map((m: any) => m.message)).toEqual(["mine"]);
  });

  it("returns an empty list when there are no threads", () => {
    expect(supportThreadsWithMessages([], [{ id: "m1", thread_id: "t1", message: "x" }], mapMessage)).toEqual([]);
  });

  it("keeps the caller's thread order and the other thread fields intact", () => {
    const out = supportThreadsWithMessages(
      [{ id: "t2", subject: "Second", status: "open" }, { id: "t1", subject: "First", status: "closed" }],
      [{ id: "m1", thread_id: "t1", message: "x" }],
      mapMessage,
    );
    expect(out.map((t) => t.id)).toEqual(["t2", "t1"]);
    expect(out[0]).toMatchObject({ id: "t2", subject: "Second", status: "open", messages: [] });
    expect(out[1]).toMatchObject({ id: "t1", status: "closed" });
  });
});

/**
 * Where a follow-up lands. The regression this pins: a ticket body's
 * `context.threadId` used to be trusted as-is, so anyone holding a thread id
 * could append a message into another student's support conversation, a row
 * the admin then reads as that student's own words.
 */
describe("ticketThreadIdFor", () => {
  it("starts a new report in its own thread", () => {
    expect(ticketThreadIdFor({ ticketId: "t-new", requestedThreadId: null, callerCanReadThread: false })).toBe("t-new");
  });

  it("joins the named thread when the caller can already read it", () => {
    expect(ticketThreadIdFor({ ticketId: "t-new", requestedThreadId: "t-root", callerCanReadThread: true })).toBe("t-root");
  });

  it("refuses to append to a thread the caller cannot read", () => {
    expect(ticketThreadIdFor({ ticketId: "t-new", requestedThreadId: "t-stranger", callerCanReadThread: false })).toBe("t-new");
  });

  it("treats its own id as its own thread", () => {
    expect(ticketThreadIdFor({ ticketId: "t-same", requestedThreadId: "t-same", callerCanReadThread: false })).toBe("t-same");
  });
});
