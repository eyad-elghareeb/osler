import { readR2JsonMemo } from "./caching";
import { packIdFromContentPath } from "./entitlements";
import { engineCategoryEnabled } from "./worker-plan";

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

/**
 * The qid index as one reader may see it.
 *
 * The generated file is a projection of every pack in the category, and it
 * is served through the content route — raw, it named every withdrawn pack
 * (until the next rebuild) and every blocked paid pack's path and item ids,
 * the same miniature the manifest and search filters exist to withhold.
 * An entry survives only when its pack is in the manifest right now and is
 * not blocked for this reader. Paths compare slash-trimmed: manifest paths
 * carry a trailing slash, index entries do not.
 */
export function filterQidIndexEntries(
  entries: Record<string, unknown>,
  category: string,
  publishedPaths: ReadonlySet<string>,
  blockedPacks: ReadonlySet<string>,
): Record<string, [string, string]> {
  const trim = (value: string) => value.replace(/^\/+/, "").replace(/\/+$/, "");
  const published = new Set([...publishedPaths].map(trim));
  const out: Record<string, [string, string]> = {};
  for (const [ref, hit] of Object.entries(entries ?? {})) {
    if (!Array.isArray(hit) || hit.length !== 2) continue;
    const [path, itemId] = hit as [unknown, unknown];
    if (typeof path !== "string" || typeof itemId !== "string") continue;
    if (!published.has(trim(path))) continue;
    const packId = packIdFromContentPath(`${category}/${trim(path)}`);
    if (packId && blockedPacks.has(packId)) continue;
    out[ref] = [path, itemId];
  }
  return out;
}

/** `path → { uid, title }` from one category manifest, or null when unreadable.
 *  The raw manifest comes through the shared R2 JSON memo: a typed number
 *  used to re-read (and re-parse) every category manifest on every lookup,
 *  on top of the qid indexes below. The memo holds the raw document only;
 *  the withdrawal and paid checks still run per lookup on top of it, and a
 *  publish clears it in the publishing isolate (30s TTL elsewhere — the
 *  same window the unversioned manifest edge cache already allows). */
async function packTitles(env: any, category: string): Promise<Map<string, { uid: string; title: string }> | null> {
  const read = await readR2JsonMemo(env, `content-manifests/${category}/manifest.json`);
  if (read.status === "error" || read.status === "throttled") return null;
  const out = new Map<string, { uid: string; title: string }>();
  if (read.status === "missing") return out;
  const manifest: any = read.parsed;
  if (!manifest || typeof manifest !== "object") return null;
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
    // Categories in parallel, through the R2 JSON memo: the sequential
    // loop paid one R2 get per category per typed number (three gets,
    // serialised, before the manifest read on a hit), so a class typing
    // question numbers billed 3N reads for one shared index document.
    // A disabled engine's category 404s on the content route; its packs
    // are not exact-number hits either (gone, not unreadable, so this
    // does not mark the answer incomplete).
    const perCategory = await Promise.all(options.categories.filter((c) => engineCategoryEnabled(c)).map(async (category) => {
      const found: RefQuestion[] = [];
      const read = await readR2JsonMemo(env, `content-files/${category}/qid-index.json`);
      if (read.status === "error" || read.status === "throttled") return { found, incomplete: true };
      if (read.status === "missing") return { found, incomplete: false };
      const parsed: any = read.parsed;
      if (!parsed || typeof parsed !== "object") return { found, incomplete: true };
      const entries: Record<string, unknown> =
        parsed.entries && typeof parsed.entries === "object" ? parsed.entries : {};
      const hit = entries[String(input.number)];
      if (!Array.isArray(hit) || hit.length !== 2) return { found, incomplete: false };
      const [path, itemId] = hit as [unknown, unknown];
      if (typeof path !== "string" || typeof itemId !== "string") return { found, incomplete: false };
      const packs = await packTitles(env, category);
      if (!packs) return { found, incomplete: true };
      const pack = packs.get(path);
      // A pack the manifest no longer lists is withdrawn: the index can lag,
      // the manifest cannot, and a withdrawn question is not a hit.
      if (!pack) return { found, incomplete: false };
      // Blocked packs are named by pack id (`category/first-folder`, what
      // blockedPacksFor returns), not by uid — comparing the uid alone let
      // a paid pack's title and path through whenever the two differed.
      const packId = packIdFromContentPath(`${category}/${path}`);
      if (options.blockedPacks?.has(pack.uid) || (packId && options.blockedPacks?.has(packId))) {
        return { found, incomplete: false };
      }
      found.push({
        kind: "question",
        category,
        packUid: pack.uid,
        packTitle: pack.title,
        path,
        itemId,
        qid: String(input.number),
        number: input.number,
      });
      return { found, incomplete: false };
    }));
    for (const part of perCategory) {
      questions.push(...part.found);
      if (part.incomplete) incomplete = true;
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
