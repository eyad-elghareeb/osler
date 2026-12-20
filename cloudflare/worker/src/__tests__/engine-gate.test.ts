import { describe, it, expect, afterEach, vi } from "vitest";
import {
  CATEGORY_ENGINES,
  ENGINE_IDS,
  categoryEnabledIn,
  engineEnabledIn,
  parseEngineSettings,
} from "../engine-gate";
import { engineCategoryEnabled, engineEnabled, invalidateWorkerPlan, refreshWorkerPlan } from "../worker-plan";

afterEach(() => invalidateWorkerPlan());

function env(cfg: unknown): any {
  return {
    CONTENT: { get: vi.fn(async () => ({ text: async () => JSON.stringify(cfg) })) },
  };
}

describe("engine settings", () => {
  it("defaults every engine on except exams", () => {
    const settings = parseEngineSettings(null);
    for (const id of ENGINE_IDS) {
      expect(engineEnabledIn(settings, id)).toBe(id !== "exam");
    }
  });

  it("reads a literal false as off and a literal true as on", () => {
    const settings = parseEngineSettings({
      osce: { enabled: false },
      exam: { enabled: true },
      library: { enabled: true },
    });
    expect(settings.osce).toBe(false);
    expect(settings.exam).toBe(true);
    expect(settings.library).toBe(true);
  });

  it("ignores malformed entries instead of hiding a surface", () => {
    const settings = parseEngineSettings({
      osce: { enabled: "false" },
      video: false,
      flashcard: { enabled: null },
      quiz: [],
    });
    expect(settings.osce).toBe(true);
    expect(settings.video).toBe(true);
    expect(settings.flashcard).toBe(true);
    expect(settings.quiz).toBe(true);
  });

  it("ignores unknown engine ids", () => {
    const settings = parseEngineSettings({ hologram: { enabled: false } });
    expect(Object.keys(settings).sort()).toEqual([...ENGINE_IDS].sort());
  });
});

describe("category gating", () => {
  it("keeps qbank open while any of its engines is on", () => {
    const settings = parseEngineSettings({ written: { enabled: false } });
    expect(categoryEnabledIn(settings, "qbank")).toBe(true);
  });

  it("closes qbank only when quiz, bank and written are all off", () => {
    const settings = parseEngineSettings({
      quiz: { enabled: false },
      bank: { enabled: false },
      written: { enabled: false },
    });
    expect(categoryEnabledIn(settings, "qbank")).toBe(false);
  });

  it("closes the single-engine categories", () => {
    const settings = parseEngineSettings({ osce: { enabled: false } });
    expect(categoryEnabledIn(settings, "osce")).toBe(false);
    expect(categoryEnabledIn(settings, "flashcard")).toBe(true);
  });

  it("treats the pdf folder as library content", () => {
    const settings = parseEngineSettings({ library: { enabled: false } });
    expect(categoryEnabledIn(settings, "pdf")).toBe(false);
  });

  it("never gates a category it does not know", () => {
    const settings = parseEngineSettings({ osce: { enabled: false } });
    expect(categoryEnabledIn(settings, "announcements")).toBe(true);
  });

  it("covers every category the worker serves", () => {
    // A category that is served but missing here would silently skip the gate.
    for (const category of ["qbank", "flashcard", "osce", "library", "pdf", "videos"]) {
      expect(CATEGORY_ENGINES[category]).toBeDefined();
    }
  });
});

describe("the cached read the routes use", () => {
  it("answers from the config the isolate already fetched", async () => {
    await refreshWorkerPlan(env({ engines: { osce: { enabled: false } } }));
    expect(engineEnabled("osce")).toBe(false);
    expect(engineEnabled("quiz")).toBe(true);
    expect(engineCategoryEnabled("osce")).toBe(false);
    expect(engineCategoryEnabled("qbank")).toBe(true);
  });

  it("leaves every engine at its default when the config is unreadable", async () => {
    const broken = env({});
    broken.CONTENT.get = vi.fn(async () => {
      throw new Error("R2 down");
    });
    await refreshWorkerPlan(broken);
    expect(engineEnabled("osce")).toBe(true);
    expect(engineEnabled("exam")).toBe(false);
  });
});
