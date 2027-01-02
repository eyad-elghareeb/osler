// ---------------------------------------------------------------------------
// Paid access: plans, entitlements and the rules that resolve them.
//
// Osler's access model was already two-dimensional — a deployment holds
// cohorts, a cohort holds people, and everything a batch owns (content tree,
// search slice, exams, invites, guest credentials) hangs off the cohort. This
// module adds the third dimension, and nothing else: **what a person or a
// batch has been given**, as rows, with an expiry.
//
// The rules, and why they are shaped this way (see docs/paid-access.md):
//
// 1. **Terms live in the instance config, never in a row and never in a
//    request.** A grant names a plan id. The plan's AI allowance, voice
//    minutes, storage size and price label are read from
//    `worker.billing.plans`, which only an admin
//    can write. A student cannot propose an allowance, a price or a plan.
// 2. **Resolution is pure.** Given rows, the config and a clock, the answer is
//    computed by functions with no I/O, so the rules are testable without a
//    database and the Worker cannot grow a second, drifting copy of them.
// 3. **Nothing costs anything until it is configured.** An instance that never
//    sets `worker.billing` gets `EMPTY_BILLING`, every resolver returns the
//    free defaults, and no query is made — so an install that does not sell
//    anything behaves exactly as it did before this module existed.
// 4. **Revocation is a column.** A revoked grant stays in the table for the
//    audit trail and stops resolving immediately.
// ---------------------------------------------------------------------------

import type { AiAllowance, VoiceSettings } from "./ai-policy";

/** A tier an operator sells. The price is a label, not a number this code
 *  charges: payments are not wired yet, and an admin takes the money by hand
 *  and grants the plan. Keeping it a string means no rounding, no currency
 *  assumptions, and no code path that could bill the wrong amount. */
export interface PlanDef {
  id: string;
  name: string;
  /** Free text shown to students and to the admin, such as "2 USD / month". */
  priceLabel: string;
  /** The plan's daily AI promise, in the unit an admin can explain to a
   *  buyer: answers a day. This is the field the admin screen edits, and the
   *  only AI number a plan needs. Absent means the instance default applies. */
  answersPerDay?: number;
  /** What the plan raises the student's daily AI ceiling to. Absent means the
   *  instance default applies unchanged. Written by the parser from
   *  `answersPerDay`; also honoured directly for an instance that wants to set
   *  a raw budget by hand. */
  aiAllowance?: Partial<AiAllowance>;
  /** Voice minutes a day the plan includes, in the unit a buyer understands.
   *  Absent means the instance voice default applies unchanged. A plan can
   *  only raise it, never lower it (see voiceLimitsForPlan). */
  voiceMinutesPerDay?: number;
  /** What the plan raises the per-user sync budget to. Absent means the
   *  instance default applies unchanged. */
  storageBytes?: number;
  /** Packs included in the plan, so a tier can bundle content without a second
   *  grant per pack. */
  packIds?: string[];
}

/**
 * What a paid page does about copying, printing, selecting and the context
 * menu. An operator's choice, not a fixed behaviour: a tutor who wants students
 * to quote a paid pack into their notes turns these off.
 *
 * None of this stops a screenshot. The browser offers no way to block capture
 * of text or a PDF (see docs/paid-access.md), so these are friction, and the
 * only honest claim is that they make casual copying a deliberate act.
 */
export interface ProtectionSettings {
  blockCopy: boolean;
  blockPrint: boolean;
  blockSelect: boolean;
  blockContextMenu: boolean;
}

/** On by default for a paid pack: an operator who turns paid content on is
 *  asking for it to be treated as paid. */
export const DEFAULT_PROTECTION: ProtectionSettings = { blockCopy: true, blockPrint: true, blockSelect: true, blockContextMenu: true };

export interface BillingSettings {
  plans: PlanDef[];
  /** Content packs sold on their own, instance-wide (legacy shape). A path
   *  under one of these needs an entitlement in every cohort. */
  paidPacks: string[];
  /** Packs sold inside ONE cohort, keyed by cohort id. The same pack id in
   *  another cohort is different content, so locking a pack from a batch
   *  workspace must not lock its namesake elsewhere (Eyad, 2026-12-29:
   *  paid access lives in Content, inside the batch workspace). */
  cohortPaidPacks: Record<string, string[]>;
  /** Price label per pack, keyed `cohortId|packId` for a cohort pack or
   *  bare `packId` for a legacy instance-wide one. A label, not a charge. */
  packPrices: Record<string, string>;
  /** Copy-protection switches per pack, same keying as packPrices. Absent
   *  means the instance-wide `protection` below. */
  packProtection: Record<string, ProtectionSettings>;
  protection: ProtectionSettings;
}

export const EMPTY_BILLING: BillingSettings = {
  plans: [], paidPacks: [], cohortPaidPacks: {}, packPrices: {}, packProtection: {},
  protection: DEFAULT_PROTECTION,
};

/** The key packPrices/packProtection use for one cohort's pack. */
export function packScopeKey(cohortId: string | null | undefined, packId: string): string {
  return cohortId ? `${cohortId}|${packId}` : packId;
}

/** Every pack sold in one cohort: the legacy instance-wide list plus that
 *  cohort's own. A null cohort reads the legacy list only. */
export function paidPackIds(billing: BillingSettings, cohortId?: string | null): string[] {
  const own = cohortId ? billing.cohortPaidPacks?.[cohortId] ?? [] : [];
  return [...new Set([...billing.paidPacks, ...own])];
}

/** True when anything is sold anywhere — the hot-path gate, which must not
 *  skip a cohort-only paid pack just because the legacy list is empty. */
export function hasPaidPacks(billing: BillingSettings): boolean {
  return billing.paidPacks.length > 0 ||
    Object.values(billing.cohortPaidPacks ?? {}).some((packs) => packs.length > 0);
}

export function packPriceLabel(
  billing: BillingSettings, cohortId: string | null | undefined, packId: string,
): string {
  return billing.packPrices?.[packScopeKey(cohortId, packId)] ?? billing.packPrices?.[packId] ?? "";
}

export function protectionForPack(
  billing: BillingSettings, cohortId: string | null | undefined, packId: string | null,
): ProtectionSettings {
  if (!packId) return billing.protection;
  return billing.packProtection?.[packScopeKey(cohortId, packId)] ??
    billing.packProtection?.[packId] ?? billing.protection;
}

/** Bounds on what an operator can configure, so a typo cannot mint a plan that
 *  hands out a petabyte or an unlimited model budget. */
export const MAX_PLANS = 12;
export const MAX_PAID_PACKS = 200;
export const MAX_COHORT_PAID = 100;
export const MAX_PACK_META = 400;
export const MAX_PLAN_ID = 40;
export const MAX_PRICE_LABEL = 60;
export const MAX_PACK_ID = 160;
/** 8 GiB. Above this a single user's sync documents no longer fit the D1
 *  budget the pool is sized for, whatever the plan says. */
export const MAX_PLAN_STORAGE_BYTES = 8 * 1024 * 1024 * 1024;
/** Answers a plan may promise in a day. Above this the plan is not a study
 *  tier, it is an unlimited one, which is a decision the operator should make
 *  by hand rather than by typing a big number. */
export const MAX_ANSWERS_PER_DAY = 5_000;
/** Voice minutes a plan may promise in a day. A day only holds 1,440 of them,
 *  so anything above that is a typo, not a tier. */
export const MAX_VOICE_MINUTES_PER_DAY = 1_440;

/**
 * What one tutor answer costs in tokens, for turning "answers a day" into the
 * token budget the ledger already counts.
 *
 * Sized from the configured feature caps: the tutor answers at 1,024 output
 * tokens, and a turn carries the conversation with it, so a real answer lands
 * somewhere between 1,500 and 3,000 tokens. 1,800 is the middle of that, and it
 * is deliberately a single named constant: if the models or the caps move, this
 * number moves with them in one place, and the dollars-per-day ledger is still
 * the thing that actually binds, so an estimate that drifts cannot spend money
 * nobody approved.
 */
export const TOKENS_PER_ANSWER = 1_800;

const PLAN_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function finiteNumber(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

/**
 * The categories a paid pack can live under — the content-files tree's
 * categories (backfill-scope's BACKFILL_CATEGORIES; a test pins the two
 * lists together so they cannot drift). The category segment is
 * canonical lowercase, so `QBank/cardio` is a case variant that would
 * never match the pack it names and must be refused at write time
 * rather than stored as a lock on nothing.
 */
export const PAID_PACK_CATEGORIES = ["qbank", "flashcard", "osce", "library", "pdf", "videos"] as const;

const PACK_SEGMENT = /^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u;

/**
 * A paid pack id, strictly: exactly two segments, `<category>/<pack>`,
 * written exactly as the content path spells it. Both segments are
 * compared exactly, so `qbank/a` never matches `qbank/ab`.
 *
 * This used to trim, strip slashes and accept any segment count, so
 * `qbank`, `qbank/cardio/sub`, `QBank/cardio` and `qbank / cardio`
 * all stored happily and locked nothing — the pack an admin meant to
 * sell stayed free, silently. Now every door (billing config, plan
 * packIds, price/protection keys, grants, the admin pack toggle, MCP
 * set_paid_pack, a bank's paidPackId) refuses anything that is not
 * exactly this shape: no leading/trailing/inner whitespace, no case
 * variant of the category, no extra or missing segment, no traversal
 * or URL-encoding spelling. The pack segment keeps its exact case —
 * real folders are spelled `qbank/Opthalmo` — because the id must
 * match the path byte for byte; a differently-cased pack segment is
 * a different (nonexistent) pack, which is why the admin UI and MCP
 * callers must name the pack as published.
 */
export function isValidPaidPackId(value: unknown): value is string {
  if (typeof value !== "string" || value.length > MAX_PACK_ID) return false;
  if (value.trim() !== value || /\s/.test(value)) return false;
  const segments = value.split("/");
  if (segments.length !== 2) return false;
  const [category, pack] = segments;
  if (!(PAID_PACK_CATEGORIES as readonly string[]).includes(category)) return false;
  return PACK_SEGMENT.test(pack) && !pack.includes("..") && !pack.endsWith(".");
}

/** The strict pack id, or null. Kept under its old name for its many
 *  callers; it no longer normalizes — a variant is refused, never
 *  rewritten into a lock on a pack the writer did not name. */
export function normalizePackId(value: unknown): string | null {
  return isValidPaidPackId(value) ? value : null;
}

/** Invalid stored pack ids already warned about in this isolate, so a
 *  hand-edited config does not spam the log on every parse. */
const warnedInvalidPackIds = new Set<string>();

export function __resetBillingWarningsForTests(): void {
  warnedInvalidPackIds.clear();
}

function warnInvalidPackId(where: string, entry: unknown, kept: string[]): void {
  const key = `${where}:${JSON.stringify(entry)}`;
  if (warnedInvalidPackIds.has(key)) return;
  if (warnedInvalidPackIds.size > 100) warnedInvalidPackIds.clear();
  warnedInvalidPackIds.add(key);
  console.warn(
    `[billing] invalid paid pack id in ${where}: ${JSON.stringify(entry)} — ` +
    (kept.length
      ? `kept locked as ${kept.join(", ")}; fix the config to the exact category/pack id`
      : "dropped; fix the config to the exact category/pack id"),
  );
}

/**
 * What an already-stored invalid paid-pack entry keeps locked.
 *
 * Refusing new invalid ids at the write doors does nothing for a
 * config stored before the strict validator: dropping the entry in
 * the parser would open the pack the operator meant to sell, which
 * is the fail-open this fixes. So the parser derives the pack(s) the
 * entry plausibly named and keeps those locked, warning once:
 * trim/slash/extra-segment spellings collapse to their first two
 * segments, a case-variant category lowercases, a case-variant pack
 * locks both spellings, and an entry that names no known category
 * (one segment, or a typo'd category) locks that pack name in every
 * category — over-locking a namesake is visible and fixable, a
 * silently free paid pack is neither. Plan packIds do NOT use this:
 * widening a grant is the fail-open direction, so an invalid bundled
 * id is dropped with the same warning.
 */
export function lockedPackCandidates(entry: unknown): string[] {
  if (isValidPaidPackId(entry)) return [entry];
  if (typeof entry !== "string") return [];
  const trimmed = entry.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  if (!trimmed) return [];
  const segments = trimmed.split("/").map((segment) => segment.trim()).filter(Boolean);
  if (!segments.length) return [];
  const out = new Set<string>();
  if (segments.length >= 2) {
    const category = segments[0].toLowerCase();
    const pack = segments[1];
    if ((PAID_PACK_CATEGORIES as readonly string[]).includes(category)) {
      out.add(`${category}/${pack}`);
      out.add(`${category}/${pack.toLowerCase()}`);
      return [...out];
    }
    // Unknown/typo'd category: the pack name is the only usable half.
    for (const known of PAID_PACK_CATEGORIES) out.add(`${known}/${segments[1]}`);
    return [...out];
  }
  for (const known of PAID_PACK_CATEGORIES) out.add(`${known}/${segments[0]}`);
  return [...out];
}

/** A packPrices/packProtection key: `packId` or `cohortId|packId`, kept
 *  exactly as written or dropped — a key the reader rewrites would price
 *  or protect a different pack than the admin named. */
export function normalizePackScopeKey(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() !== value || !value) return null;
  const bar = value.indexOf("|");
  if (bar === -1) return normalizePackId(value) === value ? value : null;
  const cohort = value.slice(0, bar);
  const pack = value.slice(bar + 1);
  if (!cohort || cohort !== cohort.toLowerCase() || cohort.length > 80 || /[\s|/\\]/.test(cohort)) return null;
  return normalizePackId(pack) === pack ? value : null;
}

/** The scope keys an already-stored invalid price/protection key keeps
 *  applying to: the same keep-locked derivation as the paid lists, so
 *  a variant key does not silently un-price or un-protect its pack.
 *  A malformed cohort half has no derivable scope and drops. */
function lockedPackScopeKeys(key: string): string[] {
  const bar = key.indexOf("|");
  if (bar === -1) return lockedPackCandidates(key);
  const cohort = key.slice(0, bar).trim().toLowerCase();
  if (!cohort || cohort.length > 80 || /[\s|/\\]/.test(cohort)) return [];
  return lockedPackCandidates(key.slice(bar + 1)).map((packId) => `${cohort}|${packId}`);
}

/**
 * Read `worker.billing` out of the instance config.
 *
 * Never a throw: a malformed plan must not take the Worker down. The
 * safe direction differs by field, though — an invalid plan bundle id
 * drops (granting a guessed pack would give content away), while an
 * invalid paid-pack entry keeps its pack locked via
 * lockedPackCandidates (dropping it would give the pack away). Both
 * warn once per isolate so the stored config gets fixed.
 */
export function parseBillingSettings(raw: unknown): BillingSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return EMPTY_BILLING;
  const source = raw as { plans?: unknown; paidPacks?: unknown };
  const plans: PlanDef[] = [];
  const seen = new Set<string>();
  if (Array.isArray(source.plans)) {
    for (const entry of source.plans.slice(0, MAX_PLANS)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const plan = entry as Record<string, unknown>;
      const id = text(plan.id, MAX_PLAN_ID).toLowerCase();
      if (!PLAN_ID.test(id) || seen.has(id)) continue;
      seen.add(id);
      const answersRaw = finiteNumber(plan.answersPerDay);
      const answersPerDay = answersRaw !== null && answersRaw > 0 ? Math.min(Math.floor(answersRaw), MAX_ANSWERS_PER_DAY) : undefined;
      const allowanceRaw = plan.aiAllowance && typeof plan.aiAllowance === "object" && !Array.isArray(plan.aiAllowance) ? (plan.aiAllowance as Record<string, unknown>) : null;
      const tokensPerDay = allowanceRaw ? finiteNumber(allowanceRaw.tokensPerDay) : null;
      const usdPerDay = allowanceRaw ? finiteNumber(allowanceRaw.usdPerDay) : null;
      const aiAllowance: Partial<AiAllowance> = {};
      // "Answers a day" is the promise; tokens are how it is kept. An explicit
      // token budget still wins when an operator sets one, because that is the
      // more specific instruction.
      if (tokensPerDay !== null && tokensPerDay > 0) aiAllowance.tokensPerDay = Math.floor(tokensPerDay);
      else if (answersPerDay) aiAllowance.tokensPerDay = answersPerDay * TOKENS_PER_ANSWER;
      if (usdPerDay !== null && usdPerDay > 0) aiAllowance.usdPerDay = usdPerDay;
      const voiceRaw = finiteNumber(plan.voiceMinutesPerDay);
      const voiceMinutesPerDay =
        voiceRaw !== null && voiceRaw > 0 ? Math.min(Math.floor(voiceRaw), MAX_VOICE_MINUTES_PER_DAY) : undefined;
      const storage = finiteNumber(plan.storageBytes);
      const packIds = Array.isArray(plan.packIds)
        ? [...new Set(plan.packIds.flatMap((entry) => {
            const packId = normalizePackId(entry);
            if (!packId) warnInvalidPackId(`worker.billing.plans.${id}.packIds`, entry, []);
            return packId ? [packId] : [];
          }))].slice(0, MAX_PAID_PACKS)
        : undefined;
      plans.push({
        id,
        name: text(plan.name, 40) || id,
        priceLabel: text(plan.priceLabel, MAX_PRICE_LABEL),
        ...(answersPerDay ? { answersPerDay } : {}),
        ...(aiAllowance.tokensPerDay || aiAllowance.usdPerDay ? { aiAllowance } : {}),
        ...(voiceMinutesPerDay ? { voiceMinutesPerDay } : {}),
        ...(storage !== null && storage > 0 ? { storageBytes: Math.min(Math.floor(storage), MAX_PLAN_STORAGE_BYTES) } : {}),
        ...(packIds && packIds.length ? { packIds } : {}),
      });
    }
  }
  const paidPacks: string[] = [];
  if (Array.isArray(source.paidPacks)) {
    for (const entry of source.paidPacks.slice(0, MAX_PAID_PACKS)) {
      const kept = lockedPackCandidates(entry);
      if (!isValidPaidPackId(entry)) warnInvalidPackId("worker.billing.paidPacks", entry, kept);
      for (const id of kept) if (!paidPacks.includes(id)) paidPacks.push(id);
    }
  }
  const extra = source as Record<string, unknown>;
  const cohortPaidPacks: Record<string, string[]> = {};
  if (extra.cohortPaidPacks && typeof extra.cohortPaidPacks === "object" && !Array.isArray(extra.cohortPaidPacks)) {
    for (const [cohortId, list] of Object.entries(extra.cohortPaidPacks as Record<string, unknown>).slice(0, MAX_COHORT_PAID)) {
      const cohort = text(cohortId, 80).toLowerCase();
      if (!cohort || cohort.includes("|") || !Array.isArray(list)) continue;
      const packs = [...new Set(list.slice(0, MAX_PAID_PACKS).flatMap((entry) => {
        const kept = lockedPackCandidates(entry);
        if (!isValidPaidPackId(entry)) warnInvalidPackId(`worker.billing.cohortPaidPacks.${cohort}`, entry, kept);
        return kept;
      }))];
      if (packs.length) cohortPaidPacks[cohort] = packs;
    }
  }
  const packPrices: Record<string, string> = {};
  if (extra.packPrices && typeof extra.packPrices === "object" && !Array.isArray(extra.packPrices)) {
    for (const [key, value] of Object.entries(extra.packPrices as Record<string, unknown>).slice(0, MAX_PACK_META)) {
      const label = text(value, MAX_PRICE_LABEL);
      if (!label) continue;
      if (normalizePackScopeKey(key)) packPrices[key] = label;
      else {
        const kept = lockedPackScopeKeys(key);
        warnInvalidPackId("worker.billing.packPrices", key, kept);
        for (const keptKey of kept) packPrices[keptKey] ??= label;
      }
    }
  }
  const packProtection: Record<string, ProtectionSettings> = {};
  if (extra.packProtection && typeof extra.packProtection === "object" && !Array.isArray(extra.packProtection)) {
    for (const [key, value] of Object.entries(extra.packProtection as Record<string, unknown>).slice(0, MAX_PACK_META)) {
      if (normalizePackScopeKey(key)) packProtection[key] = parseProtection(value);
      else {
        const kept = lockedPackScopeKeys(key);
        warnInvalidPackId("worker.billing.packProtection", key, kept);
        for (const keptKey of kept) packProtection[keptKey] ??= parseProtection(value);
      }
    }
  }
  return {
    plans, paidPacks, cohortPaidPacks, packPrices, packProtection,
    protection: parseProtection(extra.protection),
  };
}

/** Read the four protection switches. Absent means on, for the reason above;
 *  an explicit `false` is the only way to turn one off, so a typo cannot
 *  quietly disable protection on a paid pack. */
export function parseProtection(raw: unknown): ProtectionSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return DEFAULT_PROTECTION;
  const value = raw as Record<string, unknown>;
  return {
    blockCopy: value.blockCopy !== false,
    blockPrint: value.blockPrint !== false,
    blockSelect: value.blockSelect !== false,
    blockContextMenu: value.blockContextMenu !== false,
  };
}

/**
 * The write-side twin of parseBillingSettings, for every door that stores
 * `worker.billing` (the billing route, admin config PUT, MCP update_config).
 * The reader stays lenient for configs stored before this check, but a save
 * the reader would rewrite must refuse where the admin can fix it: a paid
 * pack id the parser drops opens that pack for free, a typo'd plan field
 * (`answersPerday`) vanishes, answers/voice/storage clamp or floor, a name
 * or price label clips, and protection `"false"` stays on. Absent/null
 * keeps each default; a blank plan name/price keeps the reader's fallback,
 * which is the billing panel's own new-plan shape.
 */
export function validateBillingSettings(raw: unknown): { ok: true } | { ok: false; errors: string[] } {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["worker.billing must be an object"] };
  }
  const billing = raw as Record<string, unknown>;
  const errors: string[] = [];
  for (const key of Object.keys(billing)) {
    if (!["plans", "paidPacks", "cohortPaidPacks", "packPrices", "packProtection", "protection"].includes(key)) {
      errors.push(`worker.billing.${key}: unknown field (known: plans, paidPacks, cohortPaidPacks, packPrices, packProtection, protection)`);
    }
  }
  const intField = (where: string, value: unknown, max: number): void => {
    if (value === undefined) return;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) {
      errors.push(`${where} must be a whole number between 1 and ${max}`);
    }
  };
  const packList = (where: string, value: unknown): void => {
    if (value === undefined) return;
    if (!Array.isArray(value)) {
      errors.push(`${where} must be a list of category/pack ids`);
      return;
    }
    if (value.length > MAX_PAID_PACKS) errors.push(`${where}: at most ${MAX_PAID_PACKS} packs`);
    const seen = new Set<string>();
    for (const entry of value) {
      const id = normalizePackId(entry);
      if (!id || id !== entry) {
        errors.push(`${where}: ${JSON.stringify(entry)} is not an exact category/pack id (exactly two segments, a known lowercase category, no whitespace or case variant)`);
      } else if (seen.has(id)) {
        errors.push(`${where}: "${id}" is listed twice`);
      }
      if (id) seen.add(id);
    }
  };
  if (billing.plans !== undefined) {
    if (!Array.isArray(billing.plans)) {
      errors.push("worker.billing.plans must be a list of plans");
    } else {
      if (billing.plans.length > MAX_PLANS) errors.push(`worker.billing.plans: at most ${MAX_PLANS} plans`);
      const seen = new Set<string>();
      billing.plans.forEach((entry, index) => {
        const where = `worker.billing.plans[${index}]`;
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          errors.push(`${where} must be an object`);
          return;
        }
        const plan = entry as Record<string, unknown>;
        for (const key of Object.keys(plan)) {
          if (!["id", "name", "priceLabel", "answersPerDay", "aiAllowance", "voiceMinutesPerDay", "storageBytes", "packIds"].includes(key)) {
            errors.push(`${where}.${key}: unknown field`);
          }
        }
        if (typeof plan.id !== "string" || !PLAN_ID.test(plan.id)) {
          errors.push(`${where}.id must be lowercase letters, digits and dashes, 1-${MAX_PLAN_ID} characters`);
        } else if (seen.has(plan.id)) {
          errors.push(`${where}.id: "${plan.id}" is listed twice`);
        } else {
          seen.add(plan.id);
        }
        if (plan.name !== undefined && (typeof plan.name !== "string" || plan.name.trim().length > 40)) {
          errors.push(`${where}.name must be a string of at most 40 characters`);
        }
        if (plan.priceLabel !== undefined && (typeof plan.priceLabel !== "string" || plan.priceLabel.trim().length > MAX_PRICE_LABEL)) {
          errors.push(`${where}.priceLabel must be a string of at most ${MAX_PRICE_LABEL} characters`);
        }
        intField(`${where}.answersPerDay`, plan.answersPerDay, MAX_ANSWERS_PER_DAY);
        intField(`${where}.voiceMinutesPerDay`, plan.voiceMinutesPerDay, MAX_VOICE_MINUTES_PER_DAY);
        intField(`${where}.storageBytes`, plan.storageBytes, MAX_PLAN_STORAGE_BYTES);
        if (plan.aiAllowance !== undefined) {
          if (!plan.aiAllowance || typeof plan.aiAllowance !== "object" || Array.isArray(plan.aiAllowance)) {
            errors.push(`${where}.aiAllowance must be an object`);
          } else {
            const allowance = plan.aiAllowance as Record<string, unknown>;
            for (const key of Object.keys(allowance)) {
              if (!["tokensPerDay", "usdPerDay"].includes(key)) errors.push(`${where}.aiAllowance.${key}: unknown field`);
            }
            intField(`${where}.aiAllowance.tokensPerDay`, allowance.tokensPerDay, Number.MAX_SAFE_INTEGER);
            if (
              allowance.usdPerDay !== undefined &&
              (typeof allowance.usdPerDay !== "number" || !Number.isFinite(allowance.usdPerDay) || allowance.usdPerDay <= 0)
            ) {
              errors.push(`${where}.aiAllowance.usdPerDay must be a number of dollars above 0`);
            }
          }
        }
        packList(`${where}.packIds`, plan.packIds);
      });
    }
  }
  packList("worker.billing.paidPacks", billing.paidPacks);
  if (billing.cohortPaidPacks !== undefined) {
    if (!billing.cohortPaidPacks || typeof billing.cohortPaidPacks !== "object" || Array.isArray(billing.cohortPaidPacks)) {
      errors.push("worker.billing.cohortPaidPacks must be an object keyed by cohort id");
    } else {
      const entries = Object.entries(billing.cohortPaidPacks as Record<string, unknown>);
      if (entries.length > MAX_COHORT_PAID) errors.push(`worker.billing.cohortPaidPacks: at most ${MAX_COHORT_PAID} cohorts`);
      for (const [cohortId, list] of entries) {
        if (!cohortId || cohortId !== cohortId.toLowerCase() || cohortId.length > 80 || /[\s|/\\]/.test(cohortId)) {
          errors.push(`worker.billing.cohortPaidPacks: ${JSON.stringify(cohortId)} is not a cohort id the reader keeps as written`);
          continue;
        }
        packList(`worker.billing.cohortPaidPacks.${cohortId}`, list);
      }
    }
  }
  if (billing.packPrices !== undefined) {
    if (!billing.packPrices || typeof billing.packPrices !== "object" || Array.isArray(billing.packPrices)) {
      errors.push("worker.billing.packPrices must be an object keyed by cohortId|packId");
    } else {
      const entries = Object.entries(billing.packPrices as Record<string, unknown>);
      if (entries.length > MAX_PACK_META) errors.push(`worker.billing.packPrices: at most ${MAX_PACK_META} packs`);
      for (const [key, value] of entries) {
        if (!normalizePackScopeKey(key)) errors.push(`worker.billing.packPrices: ${JSON.stringify(key)} is not a pack key the reader keeps as written`);
        else if (typeof value !== "string" || !value.trim() || value.trim().length > MAX_PRICE_LABEL) {
          errors.push(`worker.billing.packPrices.${key} must be a price label of at most ${MAX_PRICE_LABEL} characters`);
        }
      }
    }
  }
  if (billing.packProtection !== undefined) {
    if (!billing.packProtection || typeof billing.packProtection !== "object" || Array.isArray(billing.packProtection)) {
      errors.push("worker.billing.packProtection must be an object keyed by cohortId|packId");
    } else {
      const entries = Object.entries(billing.packProtection as Record<string, unknown>);
      if (entries.length > MAX_PACK_META) errors.push(`worker.billing.packProtection: at most ${MAX_PACK_META} packs`);
      for (const [key, value] of entries) {
        if (!normalizePackScopeKey(key)) {
          errors.push(`worker.billing.packProtection: ${JSON.stringify(key)} is not a pack key the reader keeps as written`);
          continue;
        }
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          errors.push(`worker.billing.packProtection.${key} must be an object`);
          continue;
        }
        for (const [switchKey, switchValue] of Object.entries(value as Record<string, unknown>)) {
          if (!["blockCopy", "blockPrint", "blockSelect", "blockContextMenu"].includes(switchKey)) {
            errors.push(`worker.billing.packProtection.${key}.${switchKey}: unknown switch`);
          } else if (typeof switchValue !== "boolean") {
            errors.push(`worker.billing.packProtection.${key}.${switchKey} must be true or false`);
          }
        }
      }
    }
  }
  if (billing.protection !== undefined) {
    if (!billing.protection || typeof billing.protection !== "object" || Array.isArray(billing.protection)) {
      errors.push("worker.billing.protection must be an object");
    } else {
      for (const [key, value] of Object.entries(billing.protection as Record<string, unknown>)) {
        if (!["blockCopy", "blockPrint", "blockSelect", "blockContextMenu"].includes(key)) {
          errors.push(`worker.billing.protection.${key}: unknown switch`);
        } else if (typeof value !== "boolean") {
          errors.push(`worker.billing.protection.${key} must be true or false`);
        }
      }
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true };
}

/** The `x-osler-protect` value: the switches that are on, or `none`. The app
 *  reads it from the content response itself, so the setting travels with the
 *  bytes it applies to and a student cannot ask for a different answer. */
export function protectionHeaderValue(protection: ProtectionSettings): string {
  const on = [
    protection.blockCopy ? "copy" : null,
    protection.blockPrint ? "print" : null,
    protection.blockSelect ? "select" : null,
    protection.blockContextMenu ? "menu" : null,
  ].filter((entry): entry is string => entry !== null);
  return on.length ? on.join(",") : "none";
}

/** True when this instance sells anything at all. The hot paths check this
 *  first so an install with no billing configured pays neither a query nor a
 *  branch it did not have before. */
export function billingEnabled(billing: BillingSettings): boolean {
  return billing.plans.length > 0 || hasPaidPacks(billing);
}

/**
 * The pack a content path belongs to: the first two path segments.
 *
 * `qbank/2026-cardio/01.json` is the pack `qbank/2026-cardio`; a path with a
 * single segment is its own pack. Returns null for anything that is not a
 * well-formed path, which the caller treats as "not a paid pack" and lets the
 * existing 404 handling deal with.
 */
export function packIdFromContentPath(path: string): string | null {
  const clean = (path || "").replace(/^\/+/, "");
  if (!clean || clean.includes("..")) return null;
  const segments = clean.split("/").filter(Boolean);
  if (!segments.length) return null;
  return segments.length === 1 ? segments[0] : `${segments[0]}/${segments[1]}`;
}

/** Whether a pack is sold on its own. Exact match, never a prefix: a paid pack
 *  must not accidentally gate a sibling whose id merely starts with its own. */
export function isPaidPack(
  billing: BillingSettings, packId: string | null, cohortId?: string | null,
): boolean {
  return !!packId && paidPackIds(billing, cohortId).includes(packId);
}

export interface EntitlementRow {
  id: string;
  subject_type: "user" | "cohort";
  subject_id: string;
  kind: "plan" | "pack";
  item_key: string;
  /** The batch this grant was sold for, or null for a legacy/instance-wide
   *  grant. A scoped grant resolves only while the reader acts in that
   *  cohort: the same pack id published by another batch (or a group
   *  cohort) is different content and a purchase in one must not open it
   *  in the other. Null keeps every pre-0060 grant working everywhere. */
  cohort_id?: string | null;
  /** The semester inside `cohort_id`, or null for the whole batch. A
   *  semester grant resolves only in that semester's scope. */
  semester_id?: string | null;
  source: string;
  note: string | null;
  granted_by: string | null;
  granted_at: number;
  expires_at: number | null;
  revoked_at: number | null;
  revoked_by: string | null;
}

/** A grant is live when it was not revoked and has not expired. A missing
 *  expiry is "no expiry", which is what a permanent pack purchase looks like. */
export function isLive(row: EntitlementRow, nowMs: number): boolean {
  if (row.revoked_at) return false;
  return row.expires_at === null || row.expires_at > nowMs;
}

export function liveRows(rows: EntitlementRow[], nowMs: number): EntitlementRow[] {
  return rows.filter((row) => isLive(row, nowMs));
}

export interface ResolvedAccess {
  /** The plan in force, or null for the free tier. */
  plan: PlanDef | null;
  /** Pack ids this person may open, whether granted directly or by the plan. */
  packs: Set<string>;
  /** The most voice minutes a day any live plan carries, 0 when none does.
   *  Kept apart from the chosen plan, like the packs: the token allowance
   *  picks one plan in force, and that pick must not un-buy the voice
   *  minutes another live plan was sold with. */
  voiceMinutesPerDay: number;
  /** When the current plan lapses, or null for a plan with no expiry. */
  planExpiresAt: number | null;
}

/**
 * The access a person holds, from their own rows and their cohort's.
 *
 * One plan can be in force at a time. When several are live — a cohort plan
 * and a personal upgrade, say — the one with the larger token allowance wins,
 * and a tie goes to the newer grant, so the answer is deterministic and does
 * not depend on row order.
 */
export function resolveAccess(rows: EntitlementRow[], billing: BillingSettings, nowMs: number): ResolvedAccess {
  const live = liveRows(rows, nowMs);
  if (!live.length) return { plan: null, packs: new Set<string>(), voiceMinutesPerDay: 0, planExpiresAt: null };
  const byId = new Map(billing.plans.map((plan) => [plan.id, plan]));
  let chosen: { plan: PlanDef; row: EntitlementRow } | null = null;
  const packs = new Set<string>();
  let voiceMinutesPerDay = 0;
  for (const row of live) {
    if (row.kind === "pack") {
      packs.add(row.item_key);
      continue;
    }
    const plan = byId.get(row.item_key);
    // A grant that names a plan the operator has since deleted grants nothing:
    // the config is the only source of terms, so a row cannot outlive them.
    if (!plan) continue;
    // Every live plan's bundled packs count, not only the chosen one's:
    // a cohort AI plan plus a personal content plan is two purchases, and
    // picking the larger allowance must not silently un-buy the other's
    // packs. The allowance still comes from one plan (below), because two
    // token budgets do not add up to a promise anybody sold.
    for (const packId of plan.packIds ?? []) packs.add(packId);
    voiceMinutesPerDay = Math.max(voiceMinutesPerDay, plan.voiceMinutesPerDay ?? 0);
    const tokens = plan.aiAllowance?.tokensPerDay ?? 0;
    const best = chosen ? chosen.plan.aiAllowance?.tokensPerDay ?? 0 : -1;
    if (!chosen || tokens > best || (tokens === best && row.granted_at > chosen.row.granted_at)) chosen = { plan, row };
  }
  return { plan: chosen?.plan ?? null, packs, voiceMinutesPerDay, planExpiresAt: chosen?.row.expires_at ?? null };
}

/** Whether a paid pack may be opened by this person. */
export function packAllowed(access: ResolvedAccess, packId: string): boolean {
  return access.packs.has(packId);
}

/** The per-user sync budget: the instance default, raised by a plan that says
 *  so. A plan can only raise it, never lower it, so a misconfigured tier cannot
 *  shrink a student's storage below what the free instance gives everyone. */
export function storageLimitFor(base: number, access: ResolvedAccess): number {
  const granted = access.plan?.storageBytes ?? 0;
  return granted > base ? Math.min(granted, MAX_PLAN_STORAGE_BYTES) : base;
}

/** The daily AI ceiling: the plan's values where it sets them, the instance
 *  default everywhere else. A plan is the only thing that can raise it. */
export function allowanceForPlan(base: AiAllowance, access: ResolvedAccess): AiAllowance {
  const override = access.plan?.aiAllowance ?? {};
  return {
    tokensPerDay: Math.max(base.tokensPerDay, override.tokensPerDay ?? 0),
    usdPerDay: Math.max(base.usdPerDay, override.usdPerDay ?? 0),
  };
}

/**
 * The voice ceilings for this person: the instance defaults, raised by a plan
 * that carries voice minutes.
 *
 * The minutes and the money move together. At the default rate the free
 * per-student dollar ceiling binds before the free minute ceiling does, so a
 * plan that raised only the minutes would sell a promise the dollar cap
 * refuses first. The plan's minutes are therefore also priced at the
 * instance's own rate and the per-student ceiling rises to cover them. The
 * instance-wide daily ceiling is untouched: that is the operator's bill, and
 * a plan does not raise it. A null ceiling stays null — an operator who
 * uncapped voice did not ask a plan to cap it again — and a plan can only
 * raise either number, never lower it.
 */
export function voiceLimitsForPlan(
  voice: VoiceSettings,
  access: ResolvedAccess,
): { minutesPerDay: number | null; usdPerDayPerStudent: number | null } {
  const granted = access.voiceMinutesPerDay;
  return {
    minutesPerDay:
      voice.minutesPerDayPerStudent === null ? null : Math.max(voice.minutesPerDayPerStudent, granted),
    usdPerDayPerStudent:
      voice.usdPerDayPerStudent === null
        ? null
        : Math.max(voice.usdPerDayPerStudent, (granted * voice.priceMicrosPerMin) / 1_000_000),
  };
}

/* ─────────────────────────────── storage ─────────────────────────────────── */

/**
 * Every live grant that could affect this person in the scope they are
 * acting in: their own, plus that cohort's, narrowed to grants sold for
 * this cohort/semester (or sold instance-wide, cohort_id/semester_id
 * NULL — every grant written before migration 0060). One statement,
 * because this runs on request paths that already make a D1 read.
 *
 * The scope is the RESOLVED request scope (env.COHORT/env.SEMESTER), not
 * the account's home batch: a student deep-linking into a group cohort
 * they belong to, or switched into it, is judged by that cohort's
 * grants — never by their primary batch's, which would both leak the
 * primary's cohort grant into the group and refuse the group's own.
 */
export async function readEntitlementsForUser(
  db: D1Database,
  userId: string,
  cohortId: string | null,
  semesterId?: string | null,
): Promise<EntitlementRow[]> {
  const cohort = (cohortId ?? "").trim();
  const semester = (semesterId ?? "").trim();
  const subject = "(subject_type = 'user' AND subject_id = ?" +
    (cohort ? " OR (subject_type = 'cohort' AND subject_id = ?)" : "") + ")";
  const binds = cohort ? [userId, cohort] : [userId];
  try {
    const rows = await db
      .prepare(
        `SELECT * FROM entitlements WHERE revoked_at IS NULL AND ${subject}` +
          " AND (cohort_id IS NULL OR cohort_id = ?)" +
          " AND (semester_id IS NULL OR semester_id = ?)",
      )
      .bind(...binds, cohort, semester)
      .all<EntitlementRow>();
    return rows.results ?? [];
  } catch (error) {
    // A database that has not applied 0060 has no scope columns; every
    // grant there is instance-wide by construction, so the legacy read
    // is the same answer. Any other failure propagates.
    if (!/no such column/i.test(error instanceof Error ? error.message : String(error))) throw error;
    const rows = await db
      .prepare(`SELECT * FROM entitlements WHERE revoked_at IS NULL AND ${subject}`)
      .bind(...binds)
      .all<EntitlementRow>();
    return rows.results ?? [];
  }
}

export interface GrantInput {
  subjectType: "user" | "cohort";
  subjectId: string;
  kind: "plan" | "pack";
  itemKey: string;
  /** Cohort the grant is sold for; null = instance-wide (legacy shape). */
  cohortId: string | null;
  /** Semester inside cohortId; null = the whole batch. */
  semesterId: string | null;
  note: string | null;
  expiresAt: number | null;
}

const SCOPE_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const MAX_GRANT_DAYS = 730;

/**
 * Validate a grant an admin asked for. The plan id must exist in the current
 * config — the config is the only place terms live, so a grant naming a plan
 * that does not exist would be a row that silently grants nothing.
 */
export function parseGrant(body: unknown, billing: BillingSettings, nowMs: number): { ok: true; value: GrantInput } | { ok: false; error: string } {
  const raw = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const subjectType = raw.subjectType === "cohort" ? "cohort" : raw.subjectType === "user" ? "user" : null;
  if (!subjectType) return { ok: false, error: "subjectType must be user or cohort" };
  // Identity fields are refused past their ceiling, never clipped:
  // text() cut subjectId at 80, planId at 40 and packId at 160, so a
  // grant could land on the subject/plan/pack sharing that prefix
  // while answering ok — paid access for the wrong name.
  if (typeof raw.subjectId !== "string" || !raw.subjectId.trim()) return { ok: false, error: "subjectId is required" };
  if (raw.subjectId.trim().length > 80) return { ok: false, error: "subjectId must be at most 80 characters" };
  // A cohort subject is a cohort id, and cohort ids are lowercase
  // slugs everywhere else (the registry CHECK, the URL seam): a
  // mixed-case or non-slug spelling stored as-is was a grant no
  // reader could ever match, answering ok. Canonicalise the case,
  // refuse the rest — the same rule normalizeCohortId applies.
  const subjectId = subjectType === "cohort" ? raw.subjectId.trim().toLowerCase() : raw.subjectId.trim();
  if (subjectType === "cohort" && !SCOPE_SLUG.test(subjectId)) {
    return { ok: false, error: "subjectId must be a cohort slug" };
  }
  const kind = raw.kind === "pack" ? "pack" : raw.kind === "plan" ? "plan" : null;
  if (!kind) return { ok: false, error: "kind must be plan or pack" };
  const itemRaw = kind === "plan" ? raw.planId : raw.packId;
  const itemMax = kind === "plan" ? MAX_PLAN_ID : MAX_PACK_ID;
  if (typeof itemRaw === "string" && itemRaw.trim().length > itemMax) {
    return { ok: false, error: `${kind === "plan" ? "planId" : "packId"} must be at most ${itemMax} characters` };
  }
  const itemKey = kind === "plan" ? text(raw.planId, MAX_PLAN_ID).toLowerCase() : normalizePackId(raw.packId) ?? "";
  if (!itemKey) {
    if (kind === "pack" && typeof raw.packId === "string" && raw.packId.trim()) {
      return { ok: false, error: "packId must be an exact category/pack id (exactly two segments, a known lowercase category, no whitespace or case variant)" };
    }
    return { ok: false, error: kind === "plan" ? "planId is required" : "packId is required" };
  }
  if (kind === "plan" && !billing.plans.some((plan) => plan.id === itemKey)) return { ok: false, error: "Unknown plan" };
  let expiresAt: number | null = null;
  // Absent/null is the one spelling of "never expires". A present value
  // that is not a positive number of days used to fall through to null —
  // a paid grant that never ends, answering ok. Invites refuse exactly
  // this shape; grants now match.
  if (raw.expiresInDays !== undefined && raw.expiresInDays !== null) {
    const days = finiteNumber(raw.expiresInDays);
    if (days === null || days <= 0) {
      return { ok: false, error: `expiresInDays must be a number of days between 0 and ${MAX_GRANT_DAYS}, or null for no expiry` };
    }
    if (days > MAX_GRANT_DAYS) return { ok: false, error: `expiresInDays must be at most ${MAX_GRANT_DAYS}` };
    expiresAt = nowMs + Math.floor(days * 86_400_000);
  }
  if (raw.note !== undefined && raw.note !== null && typeof raw.note !== "string") {
    return { ok: false, error: "note must be a string" };
  }
  if (typeof raw.note === "string" && raw.note.trim().length > 200) {
    return { ok: false, error: "note must be at most 200 characters" };
  }
  const note = text(raw.note, 200) || null;
  // Optional scope: the batch/semester this grant was sold for. A cohort
  // subject IS its scope, so a cohort grant's cohort is the subject
  // itself unless the admin narrows it to one semester of it. Slugs only;
  // the route additionally checks the pair against the registry.
  // A present-but-non-string scope used to drop to null — an
  // instance-wide grant where a batch-scoped one was asked for — and
  // text() clipped a long slug to a valid 63-char one, re-pointing
  // the grant at the batch/semester sharing the prefix.
  for (const key of ["cohortId", "semesterId"] as const) {
    const value = raw[key];
    if (value !== undefined && value !== null && typeof value !== "string") {
      return { ok: false, error: `${key} must be a string` };
    }
    if (typeof value === "string" && value.trim().length > 63) {
      return { ok: false, error: `${key} must be at most 63 characters` };
    }
  }
  const cohortRaw = text(raw.cohortId, 63).toLowerCase();
  const semesterRaw = text(raw.semesterId, 63).toLowerCase();
  if (cohortRaw && !SCOPE_SLUG.test(cohortRaw)) return { ok: false, error: "cohortId must be a cohort slug" };
  if (semesterRaw && !SCOPE_SLUG.test(semesterRaw)) return { ok: false, error: "semesterId must be a semester slug" };
  if (subjectType === "cohort" && cohortRaw && cohortRaw !== subjectId) {
    return { ok: false, error: "cohortId must match the cohort subject" };
  }
  // A cohort subject's cohort IS the subject, and it is stored that
  // way on every door. Leaving it null here while the batch panel
  // stamped the effective cohort gave one purchase two identities:
  // the live-row index and the extend update keyed on the raw
  // column, so the two doors stacked two live rows and revoking one
  // left the twin opening the pack for the whole cohort. A pre-0060
  // database still writes the legacy shape (grantEntitlement knows
  // this spelling is not a narrowing).
  const cohortId = subjectType === "cohort" ? subjectId : cohortRaw || null;
  return {
    ok: true,
    value: { subjectType, subjectId, kind, itemKey, cohortId, semesterId: semesterRaw || null, note, expiresAt },
  };
}

/**
 * Write a grant, extending the live row if one already exists for the same
 * subject and item.
 *
 * Extending rather than inserting is what makes a retried admin action and a
 * replayed payment webhook harmless: the second call moves the expiry, it does
 * not create a second source of access. A revoked row is history and is never
 * revived — a new grant gets a new row, so the audit trail shows both.
 *
 * The extension is attempted first, by identity, in one UPDATE …
 * RETURNING (efficiency 114): the replay/extend path used to read the
 * live row and then update it by id — two statements where the update
 * alone carries the answer, guarded on the row still being live so a
 * racing revoke is never extended. A miss (no live row, or it was
 * revoked first) falls through to the guarded insert below, so a new
 * grant still costs two statements, exactly as read-then-insert did.
 */
export async function grantEntitlement(
  db: D1Database,
  rawInput: GrantInput,
  meta: { id: string; actorId: string; source?: string; nowMs: number },
): Promise<{ id: string; extended: boolean }> {
  // Canonicalise at the write, whichever door spelled it: a cohort
  // subject's cohort is the subject (parseGrant already stamps it;
  // direct callers may still pass the legacy null), and absent scope
  // fields are null, never undefined binds.
  const input: GrantInput = {
    ...rawInput,
    subjectId: rawInput.subjectType === "cohort" ? rawInput.subjectId.toLowerCase() : rawInput.subjectId,
    cohortId: rawInput.subjectType === "cohort" && (!rawInput.cohortId || rawInput.cohortId.toLowerCase() === rawInput.subjectId.toLowerCase())
      ? rawInput.subjectId.toLowerCase()
      : rawInput.cohortId ?? null,
    semesterId: rawInput.semesterId ?? null,
  };
  // The live-row identity includes the scope: the same pack sold for two
  // batches is two purchases, and extending one must not move the other.
  // Two spellings of ONE scope must not split it, though:
  //  - a cohort subject with cohort_id NULL (written before the
  //    canonical stamp) is the same grant as cohort_id = subject;
  //  - a semester-scoped user grant's cohort column is redundant —
  //    semester ids are global and name their cohort — so the
  //    semester-only spelling (cohort_id NULL, the MCP door's old
  //    shape) and the stamped spelling are one purchase.
  // The predicate below is that identity, shared by the extend, the
  // guarded insert and the winner lookup so they cannot drift.
  const identity = (): { clause: string; binds: unknown[] } => {
    const base = "subject_type = ? AND subject_id = ? AND kind = ? AND item_key = ?";
    const head = [input.subjectType, input.subjectId, input.kind, input.itemKey];
    if (input.subjectType === "cohort") {
      return {
        clause: `${base} AND COALESCE(semester_id, '') = ? AND COALESCE(cohort_id, '') IN ('', ?)`,
        binds: [...head, input.semesterId ?? "", input.subjectId],
      };
    }
    if (input.semesterId) {
      return { clause: `${base} AND semester_id = ?`, binds: [...head, input.semesterId] };
    }
    return {
      clause: `${base} AND COALESCE(cohort_id, '') = ? AND COALESCE(semester_id, '') = ''`,
      binds: [...head, input.cohortId ?? ""],
    };
  };
  const scoped = async (): Promise<{ id: string } | null> => {
    const idn = identity();
    return db
      .prepare(`SELECT id FROM entitlements WHERE ${idn.clause} AND revoked_at IS NULL`)
      .bind(...idn.binds)
      .first<{ id: string }>();
  };
  // Extend-by-id, for the guarded insert's loser below. Guarded on
  // the row still being live, and null when it is not: extending a
  // row a revoke just killed would answer ok and audit an extension
  // while the student has no access, and rewrite the revoked history
  // row with the new expiry. Null sends the caller to its guarded
  // insert, which lands a fresh live row (or extends whoever won).
  const extend = async (id: string): Promise<{ id: string; extended: true } | null> => {
    const result = await db
      .prepare("UPDATE entitlements SET expires_at = ?, granted_by = ?, granted_at = ?, note = ? WHERE id = ? AND revoked_at IS NULL")
      .bind(input.expiresAt, meta.actorId, meta.nowMs, input.note, id)
      .run();
    return (result.meta?.changes ?? 0) > 0 ? { id, extended: true } : null;
  };
  // Extend-first, by live-row identity: one statement on the replay
  // path. Already-split twins (both spellings live) both move, so
  // their expiry can never disagree about the one purchase.
  const extendLive = async (withScope: boolean): Promise<{ id: string; extended: true } | null> => {
    const idn = withScope
      ? identity()
      : {
          clause: "subject_type = ? AND subject_id = ? AND kind = ? AND item_key = ?",
          binds: [input.subjectType, input.subjectId, input.kind, input.itemKey] as unknown[],
        };
    const row = await db
      .prepare(
        "UPDATE entitlements SET expires_at = ?, granted_by = ?, granted_at = ?, note = ?" +
          ` WHERE ${idn.clause} AND revoked_at IS NULL RETURNING id`,
      )
      .bind(input.expiresAt, meta.actorId, meta.nowMs, input.note, ...idn.binds)
      .first<{ id: string }>();
    return row ? { id: row.id, extended: true } : null;
  };
  try {
    const extended = await extendLive(true);
    if (extended) return extended;
  } catch (error) {
    if (!/no such column/i.test(error instanceof Error ? error.message : String(error))) throw error;
    // Pre-0060 database: no scope columns, and a scoped grant cannot be
    // recorded as scoped. Refuse a scoped grant rather than silently
    // widening it instance-wide; an unscoped one writes as before. A
    // cohort subject's stamped cohort_id is not a narrowing — the
    // subject already scopes it — so it writes the legacy shape.
    const cohortSubjectStamp = input.subjectType === "cohort" && input.cohortId === input.subjectId;
    if ((input.cohortId && !cohortSubjectStamp) || input.semesterId) {
      throw new Error("entitlement scope needs migration 0060");
    }
    const unscoped = async (): Promise<{ id: string } | null> =>
      db
        .prepare("SELECT id FROM entitlements WHERE subject_type = ? AND subject_id = ? AND kind = ? AND item_key = ? AND revoked_at IS NULL")
        .bind(input.subjectType, input.subjectId, input.kind, input.itemKey)
        .first<{ id: string }>();
    const extended = await extendLive(false);
    if (extended) return extended;
    // Guarded insert: a concurrent grant for the same subject and item
    // lands between the extend attempt above and this write, and the live-row
    // unique index turned the loser into a 500 instead of an extension.
    // The guard makes the loser insert nothing, then extend the winner.
    const inserted = await db
      .prepare(
        "INSERT INTO entitlements (id, subject_type, subject_id, kind, item_key, source, note, granted_by, granted_at, expires_at)" +
          " SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS" +
          " (SELECT 1 FROM entitlements WHERE subject_type = ? AND subject_id = ? AND kind = ? AND item_key = ? AND revoked_at IS NULL)",
      )
      .bind(meta.id, input.subjectType, input.subjectId, input.kind, input.itemKey, meta.source ?? "manual", input.note, meta.actorId, meta.nowMs, input.expiresAt,
        input.subjectType, input.subjectId, input.kind, input.itemKey)
      .run();
    if ((inserted.meta?.changes ?? 0) > 0) return { id: meta.id, extended: false };
    const winner = await unscoped();
    if (winner) {
      const extended = await extend(winner.id);
      if (extended) return extended;
    }
    throw new Error("entitlement grant raced a revoke; retry");
  }
  const idn = identity();
  const inserted = await db
    .prepare(
      "INSERT INTO entitlements (id, subject_type, subject_id, kind, item_key, cohort_id, semester_id, source, note, granted_by, granted_at, expires_at)" +
        " SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS" +
        ` (SELECT 1 FROM entitlements WHERE ${idn.clause} AND revoked_at IS NULL)`,
    )
    .bind(meta.id, input.subjectType, input.subjectId, input.kind, input.itemKey, input.cohortId, input.semesterId, meta.source ?? "manual", input.note, meta.actorId, meta.nowMs, input.expiresAt,
      ...idn.binds)
    .run();
  if ((inserted.meta?.changes ?? 0) > 0) return { id: meta.id, extended: false };
  const winner = await scoped();
  if (winner) {
    const extended = await extend(winner.id);
    if (extended) return extended;
  }
  throw new Error("entitlement grant raced a revoke; retry");
}

/**
 * Revoke one grant. The row stays; `revoked_at` stops it resolving.
 *
 * An already-split twin dies with it: rows written before the
 * canonical stamp can hold one purchase under both spellings (a
 * cohort subject with cohort_id NULL beside cohort_id = subject, a
 * semester grant with and without its cohort), and revoking the
 * named row while its twin kept resolving answered ok for a pack
 * that stayed open. The twin test is grantEntitlement's identity,
 * spelled against the target row; the target must itself be live,
 * so re-revoking a history row cannot kill a later regrant.
 */
export async function revokeEntitlement(db: D1Database, id: string, actorId: string, nowMs: number): Promise<boolean> {
  try {
    const result = await db
      .prepare(
        "UPDATE entitlements SET revoked_at = ?, revoked_by = ? WHERE revoked_at IS NULL AND (id = ? OR EXISTS (" +
          "SELECT 1 FROM entitlements t WHERE t.id = ? AND t.revoked_at IS NULL" +
          " AND entitlements.subject_type = t.subject_type AND entitlements.subject_id = t.subject_id" +
          " AND entitlements.kind = t.kind AND entitlements.item_key = t.item_key AND (" +
          "(t.subject_type = 'cohort' AND COALESCE(entitlements.semester_id, '') = COALESCE(t.semester_id, '')" +
          " AND COALESCE(entitlements.cohort_id, '') IN ('', t.subject_id)" +
          " AND COALESCE(t.cohort_id, '') IN ('', t.subject_id))" +
          " OR (t.subject_type = 'user' AND t.semester_id IS NOT NULL AND entitlements.semester_id = t.semester_id)" +
          ")))",
      )
      .bind(nowMs, actorId, id, id)
      .run();
    return (result.meta?.changes ?? 0) > 0;
  } catch (error) {
    // Pre-0060 database: no scope columns, no twins to kill.
    if (!/no such column/i.test(error instanceof Error ? error.message : String(error))) throw error;
    const result = await db
      .prepare("UPDATE entitlements SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL")
      .bind(nowMs, actorId, id)
      .run();
    return (result.meta?.changes ?? 0) > 0;
  }
}

/** Every grant for one subject, live and historical, newest first, for the
 *  admin screen. Bounded: a subject with thousands of rows is a bug, not a
 *  view. */
export async function listEntitlements(db: D1Database, subjectType: "user" | "cohort", subjectId: string, limit = 100): Promise<EntitlementRow[]> {
  const rows = await db
    .prepare("SELECT * FROM entitlements WHERE subject_type = ? AND subject_id = ? ORDER BY granted_at DESC LIMIT ?")
    .bind(subjectType, subjectId, Math.min(Math.max(limit, 1), 200))
    .all<EntitlementRow>();
  return rows.results ?? [];
}
