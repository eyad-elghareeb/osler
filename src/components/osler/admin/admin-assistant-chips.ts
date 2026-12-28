/**
 * Contextual quick actions for the admin assistant, as data.
 *
 * The chips follow the page the admin is on: content offers to review the
 * drafts, tickets to summarize what is open, and so on. A chip is only a
 * ready-made prompt - clicking one sends that prompt as a normal turn, so
 * reads run straight away and anything that would change the platform still
 * waits on the confirmation card. Nothing here executes on its own.
 *
 * Kept apart from the window (like ./admin-nav) so the page-to-chips mapping
 * is testable without a DOM: scripts/test-admin-assistant-chips.mjs pins
 * every admin page to its chips, the fallback for unknown routes, and that
 * every label and prompt exists in both dictionaries.
 */
import type { StringKey } from "@/lib/osler/i18n";

export interface AssistantChip {
  /** Stable within its page; also the React key. */
  id: string;
  /** Short action label shown on the chip. */
  labelKey: StringKey;
  /** The full prompt sent when the chip is clicked. */
  promptKey: StringKey;
}

export interface AssistantChipSet {
  /** The admin section the chips belong to, or "generic" off the map. The
   *  window keys its swap animation on this, so navigating between pages
   *  crossfades the row instead of snapping it. */
  context: string;
  chips: AssistantChip[];
}

/** Chip slugs per admin section. The strings live in the admin dictionaries
 *  as admin.assistant.chip.<section>.<slug> (label) and ...<slug>Prompt. */
const PAGE_CHIPS: Record<string, readonly string[]> = {
  // Health is a Dashboard section now, so its status chip lives here.
  dashboard: ["week", "attention", "status"],
  content: ["drafts", "health", "unpublished"],
  review: ["queue", "oldest", "readiness"],
  tickets: ["open", "urgent", "themes"],
  "question-flags": ["open", "wrongkey", "settings"],
  users: ["numbers", "signups", "engagement"],
  analytics: ["trends", "top", "errors"],
  audit: ["recent", "content", "unusual"],
  settings: ["config", "features", "review"],
  pipeline: ["waiting", "risks", "recent"],
  access: ["joined", "changes", "roles"],
  cohorts: ["batches", "semesters", "guests"],
  billing: ["grants", "catalog", "paid"],
  notifications: ["draft", "recent", "audience"],
  email: ["config", "problems", "checklist"],
  curriculum: ["structure", "gaps", "changes"],
  exams: ["packs", "drafts", "validate"],
  export: ["packs", "recent", "plan"],
  cards: ["promote", "caption", "top"],
};

/** The original three chips, for the admin root and any route without its
 *  own set. Their prompts predate the label/prompt split, so the prompt keys
 *  are the old flat ones and only the labels are new. */
const GENERIC_CHIPS: AssistantChip[] = ["pending", "stats", "tickets"].map((slug) => ({
  id: `generic.${slug}`,
  labelKey: `admin.assistant.chip.generic.${slug}` as StringKey,
  promptKey: `admin.assistant.chip.${slug}` as StringKey,
}));

/**
 * The chips for an admin pathname. Sub-routes inherit their section's chips
 * (/admin/content/raw is still content); anything unrecognized - the admin
 * root, the OAuth consent route, a future page with no set yet - falls back
 * to the generic three rather than showing nothing.
 */
export function assistantChipsForPathname(pathname: string | null | undefined): AssistantChipSet {
  const segments = pathname?.split("/").filter(Boolean);
  // Only an admin route has a section: /content or /student/tickets must not
  // borrow the admin chips just because a segment matches a section name.
  const section = segments?.[0] === "admin" ? segments[1] : undefined;
  const slugs = section ? PAGE_CHIPS[section] : undefined;
  if (!section || !slugs) return { context: "generic", chips: GENERIC_CHIPS };
  return {
    context: section,
    chips: slugs.map((slug) => ({
      id: `${section}.${slug}`,
      labelKey: `admin.assistant.chip.${section}.${slug}` as StringKey,
      promptKey: `admin.assistant.chip.${section}.${slug}Prompt` as StringKey,
    })),
  };
}

/** Every section with its own chips, for tests that walk the whole map. */
export const ASSISTANT_CHIP_SECTIONS: readonly string[] = Object.keys(PAGE_CHIPS);
