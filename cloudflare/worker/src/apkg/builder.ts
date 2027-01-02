/**
 * The .apkg export builder: claims queued `apkg_exports` rows, joins the
 * student's own flashcard state (the synced `flashcards` document) to the
 * flashcard content they are entitled to, writes a real Anki package, and
 * stores it in R2 for seven days.
 *
 * Product limits (owner-approved): at most 5,000 cards, at most 50MB of
 * bundled media, download expires seven days after the build. An export that
 * would exceed a limit fails with a named error instead of silently
 * truncating — the student narrows the scope and retries.
 *
 * Entitlement is checked twice: packs the student may not open are dropped
 * at build time, and the download route re-checks the recorded source packs
 * so a revoked grant cannot keep serving the file until expiry.
 */
import type { Env } from "../env";
import { isPaidPack, packIdFromContentPath, type BillingSettings } from "../entitlements";
import { blockedPacksFor } from "../pack-access";
import { withScope } from "../request-scope";
import { isStaffRole } from "../roles";
import { getDocument } from "../sync-store";
import { billingSettings, engineCategoryEnabled, isBillingConfigKnown, refreshWorkerPlan } from "../worker-plan";
import { buildApkg, type ApkgMedia, type ApkgNote } from "./collection";

export const APKG_MAX_CARDS = 5000;
export const APKG_MAX_MEDIA_BYTES = 50 * 1024 * 1024;
export const APKG_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_BUILD_MS = 30 * 60 * 1000;

export interface ApkgExportRow {
  id: string;
  user_id: string;
  cohort_id: string;
  semester_id: string | null;
  scope: string;
  scope_ref: string | null;
  status: string;
  r2_key: string | null;
  bytes: number | null;
  card_count: number | null;
  media_count: number | null;
  error: string | null;
  created_at: number;
  ready_at: number | null;
  expires_at: number | null;
  include_media: number | null;
  source_packs: string | null;
  claimed_at: number | null;
}

class ExportFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/* ── content shapes (the published flashcard packs) ──────────────────── */

interface ManifestNode {
  uid?: string;
  title?: string;
  path?: string;
  files?: string[];
  tags?: string[];
  itemCount?: number;
  items?: ManifestNode[];
}

interface PackLeaf {
  uid: string;
  title: string;
  /** Path inside the flashcard category, trailing slash stripped. */
  path: string;
  /** Ancestor titles, outermost first, for the Anki deck hierarchy. */
  titles: string[];
  ancestorUids: string[];
  tags: string[];
  itemCount: number;
  /** Data files in the leaf; a leaf may split cards across several JSON. */
  files: string[];
}

interface RawCard {
  id?: string;
  type?: string;
  front?: string;
  back?: string;
  text?: string;
  extra?: string;
  image?: unknown;
  backImage?: unknown;
  audio?: string | { src?: string } | null;
  tags?: string[];
  subdeckId?: string;
}

interface RawPack {
  cards?: RawCard[];
  subdecks?: Array<{ id?: string; title?: string; name?: string }>;
  meta?: { title?: string };
}

function collectLeaves(manifest: ManifestNode): PackLeaf[] {
  const leaves: PackLeaf[] = [];
  const walk = (nodes: ManifestNode[], titles: string[], ancestorUids: string[]) => {
    for (const node of nodes) {
      const title = typeof node.title === "string" && node.title.trim() ? node.title.trim() : "Deck";
      const uid = typeof node.uid === "string" ? node.uid : "";
      if (Array.isArray(node.items) && node.items.length) {
        walk(node.items, [...titles, title], uid ? [...ancestorUids, uid] : ancestorUids);
        continue;
      }
      const files = (Array.isArray(node.files) ? node.files : []).filter(
        (f): f is string => typeof f === "string" && f.endsWith(".json"),
      );
      if (!files.length) continue;
      leaves.push({
        uid,
        title,
        path: String(node.path ?? "").replace(/^\/+|\/+$/g, ""),
        titles: [...titles, title],
        ancestorUids,
        tags: Array.isArray(node.tags) ? node.tags.filter((t): t is string => typeof t === "string") : [],
        itemCount: Number(node.itemCount) || 0,
        files,
      });
    }
  };
  walk(Array.isArray(manifest.items) ? manifest.items : [], [], []);
  return leaves;
}

function leafSelected(leaf: PackLeaf, scope: string, ref: string | null): boolean {
  if (scope === "all") return true;
  const wanted = (ref ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (!wanted || wanted === "*") return scope === "due";
  if (leaf.uid === wanted || leaf.path === wanted) return true;
  if (scope === "pack") {
    // A paid-pack id (`flashcard/<first segment>`) selects every leaf in it.
    return packIdFromContentPath(`flashcard/${leaf.path}`) === wanted;
  }
  // deck / due: a branch uid or a path prefix selects the subtree.
  return leaf.ancestorUids.includes(wanted) || leaf.path.startsWith(`${wanted}/`);
}

/* ── markdown → Anki field HTML ──────────────────────────────────────── */

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const IMAGE_MD_RE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

interface CardImage { src: string; alt?: string; caption?: string }

/** Normalize image/backImage: canonical {src}, legacy bare string, or a
 *  mixed array — the same shapes the client's asImageList accepts. */
function asImageList(field: unknown): CardImage[] {
  if (!field) return [];
  const raw = Array.isArray(field) ? field : [field];
  const out: CardImage[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      if (entry.trim()) out.push({ src: entry });
    } else if (entry && typeof entry === "object") {
      const src = (entry as CardImage).src;
      if (typeof src === "string" && src.trim()) out.push(entry as CardImage);
    }
  }
  return out;
}

const IMAGE_HTML_RE = /<img\s[^>]*?src=["']([^"']+)["'][^>]*>/gi;

/** Media references a card carries, before resolution: markdown and inline
 *  HTML images in its text (live packs embed most images inline) plus the
 *  structured image/audio fields. */
function cardMediaRefs(card: RawCard): string[] {
  const refs: string[] = [];
  for (const field of [card.front, card.back, card.text, card.extra]) {
    if (!field) continue;
    for (const match of field.matchAll(IMAGE_MD_RE)) refs.push(match[2]);
    for (const match of field.matchAll(IMAGE_HTML_RE)) refs.push(match[1]);
  }
  for (const image of [...asImageList(card.image), ...asImageList(card.backImage)]) refs.push(image.src);
  const audio = typeof card.audio === "string" ? card.audio : card.audio?.src;
  if (audio) refs.push(audio);
  return refs;
}

/** Resolve a media reference to a content-files key, or null when it is not
 *  bundleable (external URL, data URI, or escaping the flashcard tree). */
function mediaKeyFor(packPath: string, ref: string): string | null {
  const clean = ref.trim();
  if (!clean || /^(https?:|data:|blob:)/i.test(clean)) return null;
  let path = clean.replace(/^\/+/, "");
  if (path.startsWith("content-files/")) path = path.slice("content-files/".length);
  if (!path.startsWith("flashcard/")) {
    // A bare filename resolves against the pack's images/ folder, exactly as
    // the client's resolveContentAsset does; a path is pack-relative.
    const base = path.includes("/") ? path : `images/${path}`;
    path = `flashcard/${packPath ? `${packPath}/` : ""}${base}`;
  }
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (segments.length <= 1) return null;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  if (segments[0] !== "flashcard" || segments.length < 2) return null;
  return `content-files/${segments.join("/")}`;
}

/**
 * The pack a media key belongs to, or null when no published pack owns
 * it. The longest manifest leaf containing the key owns it; media at
 * pack level (shared by the pack's leaves, under no single leaf) is
 * owned by that pack when the pack has published leaves. A key under
 * a folder no leaf publishes — a withdrawn pack's leftover media —
 * has no owner and is never bundled.
 */
function mediaOwnerPack(key: string, allLeaves: PackLeaf[]): string | null {
  const rel = key.slice("content-files/".length);
  let owner: PackLeaf | null = null;
  for (const leaf of allLeaves) {
    if (leaf.path && rel.startsWith(`flashcard/${leaf.path}/`)
      && (!owner || leaf.path.length > owner.path.length)) owner = leaf;
  }
  if (owner) return packIdFromContentPath(`flashcard/${owner.path}`);
  const packId = packIdFromContentPath(rel);
  if (!packId) return null;
  return allLeaves.some((leaf) => packIdFromContentPath(`flashcard/${leaf.path}`) === packId) ? packId : null;
}

/**
 * May this card bundle the media at `key`? Ported from anki.ts's
 * mediaKeyAllowed, whose rule the .apkg builder lacked: an authored
 * ref is untrusted relative to the card carrying it, so
 * `../../paid-pack/img.png` (or an absolute `flashcard/paid-pack/…`)
 * must not smuggle another pack's media into a free/entitled card.
 * Media inside the card's own leaf is fine (that pack's access was
 * already decided by the leaf filter). Anything else needs a
 * published owner pack the student may open, and paid-pack media
 * never rides on a free card. Returns the owner pack to record in
 * sourcePacks, so the download re-check covers media packs too —
 * a grant revoked after the build must not keep serving the file.
 */
function mediaKeyAllowed(args: {
  leaf: PackLeaf;
  key: string;
  allLeaves: PackLeaf[];
  blocked: Set<string>;
  billing: BillingSettings;
  cohortId: string;
}): string | null {
  const rel = args.key.slice("content-files/".length);
  const cardPack = packIdFromContentPath(`flashcard/${args.leaf.path}`);
  if (args.leaf.path && rel.startsWith(`flashcard/${args.leaf.path}/`)) return cardPack;
  const ownerPack = mediaOwnerPack(args.key, args.allLeaves);
  if (!ownerPack) return null;
  if (args.blocked.has(ownerPack)) return null;
  const ownerPaid = isPaidPack(args.billing, ownerPack, args.cohortId);
  const cardPaid = cardPack !== null && isPaidPack(args.billing, cardPack, args.cohortId);
  if (ownerPaid && !cardPaid) return null;
  return ownerPack;
}

function renderField(markdown: string, mediaName: (ref: string) => string | null): string {
  const codeSpans: string[] = [];
  let text = escapeHtml(markdown.replace(/\r\n?/g, "\n"));
  text = text.replace(/`([^`]+)`/g, (_m, code: string) => {
    codeSpans.push(`<code>${code}</code>`);
    return `\u0001${codeSpans.length - 1}\u0002`;
  });
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_m, alt: string, ref: string) => {
    const name = mediaName(ref.replace(/&amp;/g, "&"));
    return name ? `<img src="${escapeHtml(name)}" alt="${alt}">` : alt;
  });
  text = text.replace(/&lt;img\s[^&]*?src=&quot;([^&]+?)&quot;[^&]*?&gt;/gi, (_m, ref: string) => {
    const name = mediaName(ref.replace(/&amp;/g, "&"));
    return name ? `<img src="${escapeHtml(name)}">` : "";
  });
  text = text
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+|mailto:[^)\s]+)\)/g, '<a href="$2">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/__([^_]+)__/g, "<b>$1</b>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<i>$2</i>")
    .replace(/~~([^~]+)~~/g, "<s>$1</s>");
  const lines = text.split("\n").map((line) => {
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) return `<b>${heading[1]}</b>`;
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    if (bullet) return `• ${bullet[1]}`;
    return line.replace(/^&gt;\s?/, "");
  });
  return lines
    .join("<br>\n")
    .replace(/\u0001(\d+)\u0002/g, (_m, i: string) => codeSpans[Number(i)] ?? "");
}

function clozeOrds(text: string): number[] {
  const ords = new Set<number>();
  for (const match of text.matchAll(/\{\{c(\d+)::/g)) ords.add(Math.max(0, Number(match[1]) - 1));
  return [...ords].sort((a, b) => a - b);
}

/* ── the build ───────────────────────────────────────────────────────── */

interface ReviewRecord {
  dueDate?: number;
  deletedAt?: number;
}

function cardDue(records: Record<string, ReviewRecord>, leafUid: string, card: RawCard, nowMs: number): boolean {
  const base = `${leafUid}:${card.id}`;
  const units = card.type === "cloze" || (card.text && /\{\{c\d+::/.test(card.text))
    ? clozeOrds(card.text ?? "").map((ord) => `${base}::c${ord + 1}`)
    : [base];
  const relevant = (units.length ? units : [base]).map((key) => records[key]).filter(Boolean);
  if (!relevant.length) return true; // never studied counts as due
  // A deletedAt record is a deck-reset/undo tombstone with dueDate 0: the
  // card is new again, not gone, so it counts as due like the client does.
  return relevant.some((r) => (Number(r.dueDate) || 0) <= nowMs);
}

async function readerFor(env: Env, row: ApkgExportRow) {
  const user = await env.DB.prepare("SELECT id, role, sync_shard FROM users WHERE id = ?")
    .bind(row.user_id)
    .first<{ id: string; role: string; sync_shard: number | null }>();
  if (!user) throw new ExportFailure("export_user_gone");
  return {
    user,
    reader: {
      kind: isStaffRole(user.role) ? ("staff" as const) : ("student" as const),
      userId: user.id,
      role: user.role,
      cohort: row.cohort_id,
      semester: row.semester_id,
    },
  };
}

/** Packs among `sourcePacks` the owner may no longer open; empty = allowed. */
export async function blockedSourcePacks(env: Env, row: ApkgExportRow): Promise<string[]> {
  let sourcePacks: string[] = [];
  try {
    const parsed = JSON.parse(row.source_packs ?? "[]");
    if (Array.isArray(parsed)) sourcePacks = parsed.filter((p): p is string => typeof p === "string");
  } catch { /* a corrupt list re-checks as empty; build wrote it, so this is defensive */ }
  if (!sourcePacks.length) return [];
  await refreshWorkerPlan(env);
  // Unknown billing cannot prove any source pack is still openable:
  // every recorded pack counts as blocked until a config read answers.
  if (!isBillingConfigKnown()) return sourcePacks;
  // The flashcard engine switched off after the build: the content route
  // 404s the whole category, so the stored package (whole card backs)
  // must stop downloading too, exactly as a revoked grant does.
  if (!engineCategoryEnabled("flashcard")) return sourcePacks;
  const { reader } = await readerFor(env, row);
  const blocked = await blockedPacksFor({ db: env.DB, reader });
  return sourcePacks.filter((packId) => blocked.has(packId));
}

async function buildOne(env: Env, row: ApkgExportRow, nowMs: number): Promise<void> {
  const scoped = withScope(env, { cohortId: row.cohort_id, semesterId: row.semester_id });
  if (!scoped.CONTENT) throw new ExportFailure("export_no_content_store");
  await refreshWorkerPlan(env);
  // Unknown billing would read as "nothing is sold" and bundle paid
  // packs whole. A plain Error, not an ExportFailure: the row stays
  // claimable and the stale-reclaim retry builds it once the config
  // answers, instead of failing the export terminally.
  if (!isBillingConfigKnown()) throw new Error("billing configuration unavailable");
  // A disabled flashcard engine exports nothing: building anyway would
  // bundle whole card backs from a category students can no longer open.
  if (!engineCategoryEnabled("flashcard")) throw new ExportFailure("export_scope_empty");
  const billing = billingSettings();
  const { user, reader } = await readerFor(env, row);
  const blocked = await blockedPacksFor({ db: env.DB, reader, billing });

  const manifestObject = await scoped.CONTENT.get("content-manifests/flashcard/manifest.json");
  if (!manifestObject) throw new ExportFailure("export_no_flashcard_content");
  const manifest = (await manifestObject.json()) as ManifestNode;
  const allLeaves = collectLeaves(manifest);
  const leaves = allLeaves.filter(
    (leaf) => leafSelected(leaf, row.scope, row.scope_ref)
      && !blocked.has(packIdFromContentPath(`flashcard/${leaf.path}`) ?? ""),
  );
  if (!leaves.length) throw new ExportFailure("export_scope_empty");
  const declared = leaves.reduce((n, leaf) => n + leaf.itemCount, 0);
  if (row.scope !== "due" && declared > APKG_MAX_CARDS) throw new ExportFailure("export_too_many_cards");

  // The student's own review state, for due filtering.
  const records = (await getDocument(env, user, "flashcards")).records as Record<string, ReviewRecord>;

  interface PendingCard { leaf: PackLeaf; pack: RawPack; card: RawCard }
  const pending: PendingCard[] = [];
  const sourcePacks = new Set<string>();
  for (const leaf of leaves) {
    // A leaf may split its cards across several JSON files; merge them the
    // way the client's loadNodeContent does.
    const pack: RawPack = { cards: [], subdecks: [] };
    for (const file of leaf.files) {
      const object = await scoped.CONTENT.get(`content-files/flashcard/${leaf.path}/${file}`);
      if (!object) continue;
      try {
        const part = (await object.json()) as RawPack;
        if (Array.isArray(part.cards)) pack.cards!.push(...part.cards);
        if (Array.isArray(part.subdecks)) pack.subdecks!.push(...part.subdecks);
      } catch { /* one unreadable file does not void the leaf */ }
    }
    const cards = pack.cards ?? [];
    let kept = 0;
    for (const card of cards) {
      if (!card.id) continue;
      if (row.scope === "due" && !cardDue(records, leaf.uid, card, nowMs)) continue;
      pending.push({ leaf, pack, card });
      kept += 1;
      if (pending.length > APKG_MAX_CARDS) throw new ExportFailure("export_too_many_cards");
    }
    if (kept) {
      const packId = packIdFromContentPath(`flashcard/${leaf.path}`);
      if (packId) sourcePacks.add(packId);
    }
  }
  if (!pending.length) throw new ExportFailure("export_empty");

  // Media: fetch each referenced file once, under the 50MB ceiling.
  const includeMedia = row.include_media !== 0;
  const media: ApkgMedia[] = [];
  const mediaNameByKey = new Map<string, string>();
  const usedNames = new Set<string>();
  if (includeMedia) {
    const wanted = new Map<string, string>(); // key -> owner pack
    for (const { leaf, card } of pending) {
      for (const ref of cardMediaRefs(card)) {
        const key = mediaKeyFor(leaf.path, ref);
        if (!key || wanted.has(key)) continue;
        const ownerPack = mediaKeyAllowed({ leaf, key, allLeaves, blocked, billing, cohortId: row.cohort_id });
        if (ownerPack) wanted.set(key, ownerPack);
      }
    }
    let mediaBytes = 0;
    for (const [key, ownerPack] of wanted) {
      const object = await scoped.CONTENT.get(key);
      if (!object) continue; // a broken reference drops the image, not the export
      mediaBytes += object.size;
      if (mediaBytes > APKG_MAX_MEDIA_BYTES) throw new ExportFailure("export_media_too_large");
      const data = new Uint8Array(await object.arrayBuffer());
      let filename = key.split("/").pop() || "media";
      filename = filename.replace(/[^\p{L}\p{N}._-]+/gu, "-");
      if (usedNames.has(filename)) {
        const dot = filename.lastIndexOf(".");
        const stem = dot > 0 ? filename.slice(0, dot) : filename;
        const ext = dot > 0 ? filename.slice(dot) : "";
        let suffix = 2;
        while (usedNames.has(`${stem}-${suffix}${ext}`)) suffix += 1;
        filename = `${stem}-${suffix}${ext}`;
      }
      usedNames.add(filename);
      mediaNameByKey.set(key, filename);
      media.push({ filename, data });
      // The media's owner pack joins the card packs: the download
      // re-check must cover a cross-pack image's pack too.
      sourcePacks.add(ownerPack);
    }
  }

  const notes: ApkgNote[] = pending.map(({ leaf, pack, card }) => {
    const nameFor = (ref: string) => {
      const key = mediaKeyFor(leaf.path, ref);
      if (!key) return null;
      // Per-card, not per-key: the same file bundled for an entitled
      // paid card must not render on a free card that referenced it.
      if (!mediaKeyAllowed({ leaf, key, allLeaves, blocked, billing, cohortId: row.cohort_id })) return null;
      return mediaNameByKey.get(key) ?? null;
    };
    const imageHtml = (field: unknown) => asImageList(field).map((image) => {
      const name = nameFor(image.src);
      if (!name) return "";
      const caption = image.caption ? `<br><i>${escapeHtml(image.caption)}</i>` : "";
      return `<br><img src="${escapeHtml(name)}" alt="${escapeHtml(image.alt ?? "")}">${caption}`;
    }).join("");
    const audioRef = typeof card.audio === "string" ? card.audio : card.audio?.src;
    const audioName = audioRef ? nameFor(audioRef) : null;
    const audioHtml = audioName ? `<br>[sound:${audioName}]` : "";
    const isCloze = card.type === "cloze" || Boolean(card.text && /\{\{c\d+::/.test(card.text));
    const subdeck = pack.subdecks?.find((s) => s.id && s.id === card.subdeckId);
    const deckParts = ["Osler", ...leaf.titles, ...(subdeck ? [subdeck.title || subdeck.name || ""] : [])]
      .map((part) => part.replace(/::/g, ":").trim())
      .filter(Boolean);
    return {
      guidSeed: `${leaf.path}/${card.id}`,
      deckName: deckParts.join("::"),
      type: isCloze ? "cloze" : "basic",
      fields: isCloze
        ? [renderField(card.text ?? card.front ?? "", nameFor), renderField(card.extra ?? card.back ?? "", nameFor) + imageHtml(card.backImage) + audioHtml]
        : [renderField(card.front ?? "", nameFor) + imageHtml(card.image), renderField(card.back ?? "", nameFor) + imageHtml(card.backImage) + audioHtml],
      tags: ["osler", ...leaf.tags, ...(card.tags ?? [])],
      clozeOrds: isCloze ? clozeOrds(card.text ?? "") : undefined,
    };
  });

  const built = await buildApkg({ notes, media, nowMs });
  const r2Key = `exports/${row.user_id}/${row.id}.apkg`;
  await scoped.CONTENT.put(r2Key, new Blob(built.parts as unknown as ArrayBuffer[], { type: "application/octet-stream" }), {
    httpMetadata: { contentType: "application/octet-stream" },
  });
  // Guard on this attempt's claim stamp, not just 'building': a build
  // that outlived the stale window may have been reclaimed by a newer
  // attempt, and the stale finisher must not flip that attempt's row
  // to ready (the newer finisher would then see claim-lost and delete
  // the shared R2 key under a ready row).
  const updated = await env.DB.prepare(
    `UPDATE apkg_exports SET status = 'ready', r2_key = ?, bytes = ?, card_count = ?, media_count = ?,
       ready_at = ?, expires_at = ?, source_packs = ?, error = NULL
     WHERE id = ? AND status = 'building' AND claimed_at = ?`,
  ).bind(r2Key, built.bytes, built.cardCount, media.length, nowMs, nowMs + APKG_EXPIRY_MS, JSON.stringify([...sourcePacks]), row.id, nowMs).run();
  if (!updated.meta.changes) {
    // Delete the object only when nobody owns the key now: a newer
    // building attempt (or the ready row it produced) writes the same
    // key, so deleting here would remove the winner's file. A missing
    // or terminal row owns nothing — that object is an orphan.
    const current = await env.DB.prepare("SELECT status FROM apkg_exports WHERE id = ?")
      .bind(row.id).first<{ status: string }>().catch(() => null);
    if (!current || (current.status !== "building" && current.status !== "ready")) {
      await scoped.CONTENT.delete(r2Key).catch(() => undefined);
    }
    throw new ExportFailure("export_claim_lost");
  }
}

/**
 * Claim one export row for building, or answer null when it is not
 * claimable (unknown, already building elsewhere, or done). The claim
 * UPDATE RETURNs the row it claimed, so the build reads it from the
 * claim itself instead of paying a third statement to re-read it.
 * `priorClaimedAt` is read before the claim overwrites it: the retry
 * ceiling in buildApkgExport is a day of retries, not a day in the
 * queue — a first attempt that waited out a backlog must not go
 * terminal on one transient error.
 */
export async function claimApkgExport(
  db: D1Database,
  id: string,
  nowMs: number,
): Promise<{ row: ApkgExportRow; priorClaimedAt: number | null } | null> {
  const prior = await db.prepare("SELECT claimed_at FROM apkg_exports WHERE id = ?")
    .bind(id).first<{ claimed_at: number | null }>();
  if (!prior) return null;
  const row = await db.prepare(
    `UPDATE apkg_exports SET status = 'building', claimed_at = ?
     WHERE id = ? AND (status = 'queued' OR (status = 'building' AND COALESCE(claimed_at, created_at) < ?))
     RETURNING *`,
  ).bind(nowMs, id, nowMs - STALE_BUILD_MS).first<ApkgExportRow>();
  if (!row) return null;
  return { row, priorClaimedAt: prior.claimed_at };
}

/** Claim and build one export by id. Returns false when it was not claimable
 *  (already building elsewhere, done, or unknown). */
export async function buildApkgExport(env: Env, id: string, nowMs = Date.now()): Promise<boolean> {
  const claimed = await claimApkgExport(env.DB, id, nowMs);
  if (!claimed) return false;
  const { row, priorClaimedAt } = claimed;
  try {
    await buildOne(env, row, nowMs);
  } catch (error) {
    if (error instanceof ExportFailure) {
      // Deterministic product failure: terminal, named. Guarded on
      // this attempt's claim stamp so a stale finisher cannot fail a
      // newer attempt's row (claim-lost above is the sharp case).
      await env.DB.prepare("UPDATE apkg_exports SET status = 'failed', error = ? WHERE id = ? AND status = 'building' AND claimed_at = ?")
        .bind(error.code, id, nowMs).run().catch(() => undefined);
    } else if (priorClaimedAt !== null && nowMs - row.created_at > 24 * 3600 * 1000) {
      // A deterministic non-ExportFailure (corrupt manifest, build bug)
      // would otherwise retry hourly forever as a poison row occupying
      // a batch slot. A day of retries is the ceiling.
      await env.DB.prepare("UPDATE apkg_exports SET status = 'failed', error = 'export_build_failed' WHERE id = ? AND status = 'building' AND claimed_at = ?")
        .bind(id, nowMs).run().catch(() => undefined);
      console.error("apkg export build failed for over a day; giving up", id, error);
    } else {
      // Transient infra failure (subrequest wall, R2/D1 error): leave
      // the row 'building' so stale-reclaim retries it instead of
      // recording a permanent failure for a legal export.
      console.error("apkg export build failed transiently; will retry", id, error);
    }
  }
  return true;
}

/** Cron entry: build a bounded batch of queued exports, oldest first. */
export async function processApkgExports(env: Env, limit = 3, nowMs = Date.now()): Promise<number> {
  const rows = await env.DB.prepare(
    `SELECT id FROM apkg_exports
     WHERE status = 'queued' OR (status = 'building' AND COALESCE(claimed_at, created_at) < ?)
     ORDER BY created_at ASC LIMIT ?`,
  ).bind(nowMs - STALE_BUILD_MS, limit).all<{ id: string }>();
  let built = 0;
  for (const row of rows.results ?? []) {
    // One row's claim throw must not poison the rest of the batch.
    try {
      if (await buildApkgExport(env, row.id, nowMs)) built += 1;
    } catch (error) {
      console.error("apkg export claim failed", row.id, error);
    }
  }
  return built;
}

/** Delete expired export objects and mark their rows expired. */
export async function cleanupExpiredApkgExports(env: Env, nowMs = Date.now()): Promise<number> {
  const rows = await env.DB.prepare(
    "SELECT * FROM apkg_exports WHERE status = 'ready' AND expires_at IS NOT NULL AND expires_at <= ? LIMIT 50",
  ).bind(nowMs).all<ApkgExportRow>();
  let cleaned = 0;
  for (const row of rows.results ?? []) {
    if (row.r2_key) {
      const scoped = withScope(env, { cohortId: row.cohort_id, semesterId: row.semester_id });
      await scoped.CONTENT?.delete(row.r2_key).catch(() => undefined);
    }
    await env.DB.prepare("UPDATE apkg_exports SET status = 'expired', r2_key = NULL WHERE id = ? AND status = 'ready'")
      .bind(row.id).run();
    cleaned += 1;
  }
  // The expired/failed rows themselves accumulated forever — no list
  // reads them (the student door reads queued/building and one row by
  // id), so 30 days past creation they are pure dead weight naming a
  // student and their packs. Bounded like the object sweep above;
  // queued/building rows are live work and never pruned here.
  await env.DB.prepare(
    "DELETE FROM apkg_exports WHERE id IN (SELECT id FROM apkg_exports WHERE status IN ('expired', 'failed') AND created_at < ? LIMIT 500)",
  ).bind(nowMs - 30 * 24 * 60 * 60 * 1000).run().catch(() => undefined);
  return cleaned;
}

/**
 * Remove a deleted account's export files (and their rows).
 *
 * `apkg_exports.user_id` cascades with the users row, so account
 * deletion used to drop the rows and orphan the .apkg objects in R2:
 * the expiry sweep only walks rows, and the row naming the object was
 * gone. A deleted student's card file — paid packs included — then sat
 * in the bucket forever, unlisted and undeletable by any sweep. The
 * deletion flow calls this before the users row goes; rows are deleted
 * here too so paging cannot re-read the same head page.
 */
export async function deleteUserExportObjects(env: Env, userId: string): Promise<number> {
  let removed = 0;
  for (let page = 0; page < 25; page += 1) {
    const rows = await env.DB.prepare(
      "SELECT id, cohort_id, semester_id, r2_key FROM apkg_exports WHERE user_id = ? AND r2_key IS NOT NULL ORDER BY created_at ASC LIMIT 200",
    ).bind(userId).all<Pick<ApkgExportRow, "id" | "cohort_id" | "semester_id" | "r2_key">>();
    const batch = rows.results ?? [];
    if (!batch.length) break;
    for (const row of batch) {
      if (row.r2_key) {
        const scoped = withScope(env, { cohortId: row.cohort_id, semesterId: row.semester_id });
        await scoped.CONTENT?.delete(row.r2_key).catch(() => undefined);
        removed += 1;
      }
      await env.DB.prepare("DELETE FROM apkg_exports WHERE id = ? AND user_id = ?").bind(row.id, userId).run();
    }
    if (batch.length < 200) break;
  }
  return removed;
}
