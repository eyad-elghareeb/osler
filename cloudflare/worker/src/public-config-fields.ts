/**
 * The one allowlist for the public instance config.
 *
 * Both the Worker (`GET /v1/config`) and the frontend build (`next.config.ts`,
 * which bakes the projection into the bundle) import THIS module, so a field
 * added here is published by both, and a field added anywhere else is published
 * by neither. Sections not named here are admin-only and never leave the
 * server.
 *
 * Adding a client feature that needs a new config field means adding it here
 * too; otherwise the feature silently falls back to its default, which is a
 * visible bug rather than a silent leak.
 */

export interface SectionSpec {
  /** "engines" projects one entry per id in `engineIds`, keeping `fields`. */
  kind?: "engines";
  fields: string[];
  nested?: Record<string, string[]>;
  /**
   * Arrays of objects inside the section, by dotted path relative to the
   * section (`"billing.plans"`), each projected item by item. Used for the one
   * published list of plans: students see the name and the price, never the
   * `packIds` a plan bundles or the `paidPacks` catalogue.
   */
  arrays?: Record<string, string[]>;
}

export interface PublicConfigSpec {
  /** Top-level keys copied as they are. */
  scalar: string[];
  /** Sections copied whole (the client renders them verbatim). */
  passthrough: string[];
  engineIds: string[];
  sections: Record<string, SectionSpec>;
}

/**
 * The palette fields a `themes.custom[]` entry may publish — the
 * `CustomThemeConfig` shape in `src/lib/osler/themes.ts`. The array used
 * to ride the projection verbatim, so any extra key an operator (or a
 * compromised admin write) put on a palette was published with it.
 */
export const PUBLIC_THEME_FIELDS = [
  "id", "name", "variant",
  "primary", "primaryForeground", "primaryBright", "primaryHover",
  "accent", "accentForeground", "background", "foreground",
  "card", "cardForeground", "popover", "popoverForeground",
  "secondary", "secondaryForeground", "muted", "mutedForeground",
  "destructive", "destructiveForeground", "success", "successForeground",
  "warning", "warningForeground", "info", "infoForeground",
  "border", "input", "ring",
  "sidebar", "sidebarForeground", "sidebarPrimary", "sidebarPrimaryForeground",
  "sidebarAccent", "sidebarAccentForeground", "sidebarBorder", "sidebarRing",
] as const;

/**
 * A key name that says "this value is a credential": `apiKey`,
 * `turnstileSecret`, `relay_token`, `password`, … The projection scrubs
 * these from passthrough sections at any depth, and the write-side
 * validator refuses to store them under any section that is projected
 * to students — a secret belongs in the Worker environment
 * (`wrangler secret put`), never in the config document. Deliberately
 * narrow: `turnstileSiteKey` and `studentKeyProviders` are public
 * names and must not match, and neither may a curriculum field like
 * `tokenCount`.
 */
const SECRET_KEY = /(^|[_-])(secret|token|password|passwd|api[_-]?key|private[_-]?key|credential|jwt)($|[_-])|Secret$|Token$|Password$|ApiKey$|PrivateKey$|Credential/i;

export function isSecretConfigKey(key: string): boolean {
  return SECRET_KEY.test(key);
}

export const PUBLIC_CONFIG_FIELDS: PublicConfigSpec = {
  scalar: ["schemaVersion"],
  passthrough: ["curriculum", "contentOrder"],
  engineIds: ["quiz", "bank", "written", "flashcard", "osce", "library", "video", "exam"],
  sections: {
    site: {
      fields: ["name", "shortName", "tagline", "githubRepo", "organisation", "supportEmail", "url"],
    },
    engines: {
      kind: "engines",
      fields: ["enabled", "label", "singular", "color", "icon"],
    },
    themes: {
      fields: ["default", "custom"],
    },
    defaults: {
      // Only fields the client reads. The removed view/quiz/sync and
      // ai.enabled/ai.temperature keys had no reader; a legacy document
      // still carrying them projects without them. writtenGradeMode was
      // missing here, so an admin's choice never reached a student.
      fields: [],
      nested: {
        language: ["ui", "content"],
        ai: ["model", "gatewayUrl", "writtenGradeMode"],
      },
    },
    cloud: {
      fields: ["enabled", "apiUrl", "syncQbank", "syncFlashcards", "syncContent", "turnstileSiteKey"],
    },
    email: {
      fields: ["enabled"],
    },
    worker: {
      // Only the shop window: the plans a student is offered, with the name and
      // the price the pricing surface renders. Everything else under `worker`
      // stays on the server - the cohort hosts (`cohorts`), the pack ids a plan
      // bundles (`billing.plans[].packIds`), the catalogue of what is for sale
      // (`billing.paidPacks`), the plan flag, the cache switches, the guest
      // epoch.
      fields: [],
      nested: { billing: [] },
      arrays: {
        "billing.plans": ["id", "name", "priceLabel", "answersPerDay", "voiceMinutesPerDay", "storageBytes"],
      },
    },
  },
};
