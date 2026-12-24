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
