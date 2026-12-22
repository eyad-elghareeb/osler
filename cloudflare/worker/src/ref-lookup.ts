/**
 * Exact-number lookup: what "1042" in a search box means.
 *
 * The stored numbers are bare digits, so a typed number is ambiguous between a
 * question and a ticket by design. This module does not guess: it looks in both
 * spaces and returns both, each labelled by its kind, and the reader decides.
 * A bare number is the normal input; `Q1042` / `T1042` narrow it when the
 * reader already knows which space they mean.
 *
 * Questions are resolved through the generated per-category index
 * (`content-files/<category>/qid-index.json`, written by the search-index
 * rebuild), whose keys are the site-wide numbers. The pack title comes from the
 * category manifest, and a pack that is no longer published is not a hit —
 * the index can lag a withdrawal, the manifest cannot.
 *
 * Tickets are resolved in the database, and only the caller's own: a ticket
 * number is not a public handle, and a support thread is between one student
 * and the staff.
 *
 * A category whose index cannot be read makes the answer *incomplete*, not
 * empty. "No such question" and "I could not look" are different sentences and
 * the caller must be able to say which one it is.
 */

/** What a typed reference means, mirroring `parseRefInput` on the client. */
export interface RefInput {
  kind: "question" | "ticket" | "any";
  number: number;
}

export const REF_MAX_NUMBER = 9_999_999;

/** Parse a search-box value as a reference, or null when it is ordinary text.
 *
 * A bare number is the stored form; `Q`/`T` are optional narrowing prefixes.
 * Anything else — "page 1042", "007", "AR-Q-001" — is text, and text search
 * keeps it.
 */
const REF_LABEL = /^(?:سؤال|سوال|تذكرة|تذكره|question|ticket)\s*[:#.\-–—]?\s*/i;

export function parseRefQuery(raw: string): RefInput | null {
  let value = String(raw ?? "").trim();
  if (!value) return null;
  // "سؤال 1042" / "تذكرة 1042": the word beside the number says which space it
  // is, so a reference copied out of the app parses here too.
  const label = REF_LABEL.exec(value);
  if (label) {
    value = value.slice(label[0].length).trim();
    if (!/^[1-9][0-9]{0,6}$/.test(value)) return null;
    const number = Number.parseInt(value, 10);
    if (!Number.isSafeInteger(number) || number > REF_MAX_NUMBER) return null;
    return { kind: /تذك|ticket/i.test(label[0]) ? "ticket" : "question", number };
  }
  const match = /^(?:([qQtT])\s*[-_ ]?\s*)?([1-9][0-9]{0,6})$/.exec(value);
  if (!match) return null;
  const number = Number.parseInt(match[2], 10);
  if (!Number.isSafeInteger(number) || number > REF_MAX_NUMBER) return null;
  const prefix = (match[1] ?? "").toLowerCase();
  return { kind: prefix === "q" ? "question" : prefix === "t" ? "ticket" : "any", number };
}

export interface RefQuestion {
  kind: "question";
  category: string;
  packUid: string;
  packTitle: string;
  /** Category-relative pack folder, no trailing slash. */
  path: string;
  itemId: string;
  /** The site-wide number, as stored. */
  qid: string;
  number: number;
}

export interface RefTicket {
  kind: "ticket";
  ticketId: string;
  ticketNo: number;
  subject: string;
  status: string;
  createdAt: number;
}

export interface RefLookup {
  input: RefInput;
  questions: RefQuestion[];
  tickets: RefTicket[];
  /** True when something could not be read, so an empty list is not proof. */
  incomplete: boolean;
}

export interface RefLookupOptions {
  /** What the reader typed. */
  input: string;
  categories: readonly string[];
  /** The caller's own tickets; null for a guest, who has no searchable space. */
  userId?: string | null;
  /** Paid packs this caller may not open: a hit inside one is not a hit. */
  blockedPacks?: Set<string>;
}

interface ObjectRead {
  status: "ok" | "missing" | "error";
  text?: string;
}

async function readObject(env: any, key: string): Promise<ObjectRead> {
  if (!env?.CONTENT) return { status: "error" };
  try {
    const obj = await env.CONTENT.get(key);
    if (!obj) return { status: "missing" };
    return { status: "ok", text: await obj.text() };
  } catch {
    return { status: "error" };
  }
}

/** `path → { uid, title }` from one category manifest, or null when unreadable. */
async function packTitles(env: any, category: string): Promise<Map<string, { uid: string; title: string }> | null> {
  const read = await readObject(env, `content-manifests/${category}/manifest.json`);
  if (read.status === "error") return null;
  const out = new Map<string, { uid: string; title: string }>();
  if (read.status === "missing") return out;
  let manifest: any;
  try {
    manifest = JSON.parse(read.text ?? "");
  } catch {
    return null;
  }
  const walk = (nodes: any[]) => {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      const files = Array.isArray(node?.files) ? node.files.filter((f: unknown) => typeof f === "string") : [];
      if (files.length && node?.uid) {
        const path = typeof node?.path === "string" ? node.path.replace(/^\/+/, "").replace(/\/+$/, "") : "";
        out.set(path, { uid: String(node.uid), title: String(node.title ?? "") });
      }
      if (Array.isArray(node?.items)) walk(node.items);
    }
  };
  walk(manifest?.items);
  return out;
}

/**
 * Look one typed reference up in both spaces.
 *
 * Never throws: an unreadable index or a database without the ticket column
 * makes the answer incomplete rather than failing the search.
 */
export async function lookupRef(env: any, options: RefLookupOptions): Promise<RefLookup> {
  const input = parseRefQuery(String(options?.input ?? ""));
  if (!input) return { input: { kind: "any", number: 0 }, questions: [], tickets: [], incomplete: false };

  let incomplete = false;
  const questions: RefQuestion[] = [];
  const wantQuestions = input.kind !== "ticket";
  const wantTickets = input.kind !== "question";

  if (wantQuestions) {
    for (const category of options.categories) {
      const read = await readObject(env, `content-files/${category}/qid-index.json`);
      if (read.status === "error") {
        incomplete = true;
        continue;
      }
      if (read.status === "missing") continue;
      let entries: Record<string, unknown>;
      try {
        const parsed = JSON.parse(read.text ?? "");
        entries = parsed && typeof parsed.entries === "object" && parsed.entries ? parsed.entries : {};
      } catch {
        incomplete = true;
        continue;
      }
      const key = String(input.number);
      const hit = entries[key];
      if (!Array.isArray(hit) || hit.length !== 2) continue;
      const [path, itemId] = hit as [unknown, unknown];
      if (typeof path !== "string" || typeof itemId !== "string") continue;
      const packs = await packTitles(env, category);
      if (!packs) {
        incomplete = true;
        continue;
      }
      const pack = packs.get(path);
      // A pack the manifest no longer lists is withdrawn: the index can lag,
      // the manifest cannot, and a withdrawn question is not a hit.
      if (!pack) continue;
      if (options.blockedPacks?.has(pack.uid)) continue;
      questions.push({
        kind: "question",
        category,
        packUid: pack.uid,
        packTitle: pack.title,
        path,
        itemId,
        qid: key,
        number: input.number,
      });
    }
  }

  const tickets: RefTicket[] = [];
  if (wantTickets && options.userId) {
    try {
      const row = (await env.DB.prepare(
        "SELECT id, ticket_no, subject, status, created_at FROM support_tickets WHERE ticket_no = ? AND user_id = ? AND deleted_at IS NULL LIMIT 1",
      )
        .bind(input.number, options.userId)
        .first()) as { id: string; ticket_no: number; subject: string; status: string; created_at: number } | null;
      if (row && typeof row.ticket_no === "number") {
        tickets.push({
          kind: "ticket",
          ticketId: String(row.id),
          ticketNo: row.ticket_no,
          subject: String(row.subject ?? ""),
          status: String(row.status ?? ""),
          createdAt: Number(row.created_at) || 0,
        });
      }
    } catch {
      // A database that predates the ticket counter answers "no ticket" — but
      // it also cannot answer, so the caller is told the answer is incomplete.
      incomplete = true;
    }
  }

  return { input, questions, tickets, incomplete };
}
