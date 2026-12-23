import { describe, it, expect } from "vitest";
import { publicConfig } from "../public-config";

const ADMIN_CONFIG = {
  $schema: "../src/lib/osler/config.ts",
  $comment: "admin notes",
  schemaVersion: 1,
  site: {
    name: "Osler",
    shortName: "Osler",
    tagline: "Medical Study Platform",
    githubRepo: "https://github.com/eyad-elghareeb/osler",
    organisation: "Osler Team",
    supportEmail: "",
    url: "https://example.test",
    internalOwnerEmail: "owner@example.test",
  },
  engines: {
    quiz: { enabled: true, label: "Quiz", singular: "Quiz", color: "oklch(0.62 0.16 250)", icon: "clipboard", notes: "internal" },
    osce: { enabled: false },
    hologram: { enabled: true },
  },
  themes: { default: "dark", custom: [{ id: "midnight", name: "Midnight", variant: "dark" }] },
  defaults: {
    view: "dashboard",
    language: { ui: "en", content: "all" },
    quiz: { questionCount: 10, secondsPerQuestion: 60, tutorMode: false, shuffle: true },
    ai: { model: "gemini-3.5-flash-lite", enabled: true, temperature: 0.4, gatewayUrl: "", writtenGradeMode: "full", apiKey: "leaked-if-here" },
    sync: { method: "network", defaultRoom: "osler-default" },
  },
  cloud: {
    enabled: true,
    apiUrl: "https://worker.example.test",
    syncQbank: true,
    syncFlashcards: true,
    syncContent: true,
    turnstileSiteKey: "0x4AAAAAAA",
    turnstileSecret: "never-public",
  },
  email: { enabled: true, relayToken: "secret" },
  wizard: { completed: true, version: 1 },
  curriculum: { courses: [] },
  contentOrder: { "qbank/cardiology": 1 },
  worker: {
    paidPlan: true,
    guestEpoch: 3,
    cohorts: { "a.example.test": "a" },
    billing: {
      plans: [
        { id: "pro", name: "Pro", priceLabel: "2 USD / month", answersPerDay: 200, storageBytes: 1000, packIds: ["qbank/paid"] },
      ],
      paidPacks: ["qbank/paid"],
    },
  },
  futureSection: { secret: "not yet thought of" },
};

describe("publicConfig", () => {
  const out = publicConfig(ADMIN_CONFIG) as Record<string, any>;

  it("drops every admin-only section", () => {
    expect(out.wizard).toBeUndefined();
    expect(out.$schema).toBeUndefined();
    expect(out.$comment).toBeUndefined();
    expect(out.futureSection).toBeUndefined();
  });

  it("publishes the shop window and nothing else under worker", () => {
    expect(out.worker.billing.plans[0]).toEqual({
      id: "pro",
      name: "Pro",
      priceLabel: "2 USD / month",
      answersPerDay: 200,
      storageBytes: 1000,
    });
    expect(out.worker.billing.plans[0].packIds).toBeUndefined();
    expect(out.worker.billing.paidPacks).toBeUndefined();
    expect(out.worker.cohorts).toBeUndefined();
    expect(out.worker.paidPlan).toBeUndefined();
    expect(out.worker.guestEpoch).toBeUndefined();
  });

  it("keeps the sections the client reads", () => {
    expect(out.schemaVersion).toBe(1);
    expect(out.site.name).toBe("Osler");
    expect(out.engines.quiz.enabled).toBe(true);
    expect(out.engines.osce.enabled).toBe(false);
    expect(out.themes.default).toBe("dark");
    expect(out.defaults.language.ui).toBe("en");
    expect(out.defaults.view).toBeUndefined();
    expect(out.defaults.quiz).toBeUndefined();
    expect(out.defaults.sync).toBeUndefined();
    expect(out.cloud.apiUrl).toBe("https://worker.example.test");
    expect(out.cloud.turnstileSiteKey).toBe("0x4AAAAAAA");
    expect(out.email.enabled).toBe(true);
    expect(out.curriculum).toEqual({ courses: [] });
    expect(out.contentOrder).toEqual({ "qbank/cardiology": 1 });
  });

  it("keeps only the fields the client reads inside a section", () => {
    expect(out.site.internalOwnerEmail).toBeUndefined();
    expect(out.defaults.ai.apiKey).toBeUndefined();
    expect(out.defaults.ai.model).toBe("gemini-3.5-flash-lite");
    expect(out.defaults.ai.writtenGradeMode).toBe("full");
    expect(out.defaults.ai.enabled).toBeUndefined();
    expect(out.defaults.ai.temperature).toBeUndefined();
    expect(out.cloud.turnstileSecret).toBeUndefined();
    expect(out.email.relayToken).toBeUndefined();
    expect(out.engines.quiz.notes).toBeUndefined();
    expect(out.engines.quiz.label).toBe("Quiz");
  });

  it("drops engine ids the client does not know", () => {
    expect(out.engines.hologram).toBeUndefined();
  });

  it("leaves absent fields absent so client defaults still apply", () => {
    const sparse = publicConfig({ site: { name: "Only a name" } }) as Record<string, any>;
    expect(sparse.site).toEqual({ name: "Only a name" });
    expect(sparse.cloud).toBeUndefined();
    expect(sparse.engines).toBeUndefined();
  });

  it("never mutates the document it projects", () => {
    const copy = JSON.parse(JSON.stringify(ADMIN_CONFIG));
    publicConfig(copy);
    expect(copy).toEqual(ADMIN_CONFIG);
  });

  it("returns null for a non-object", () => {
    expect(publicConfig(null)).toBeNull();
    expect(publicConfig("config")).toBeNull();
    expect(publicConfig([1, 2])).toBeNull();
  });
});
