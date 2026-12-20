import { describe, expect, it } from "vitest";
import {
  DEFAULT_VOICE,
  MAX_VOICE_SECONDS,
  MIN_VOICE_SECONDS,
  readAiSettings,
  readVoiceSettings,
} from "../ai-policy";

// Voice settings are configuration, not constants: every number here is one the
// admin can change, and every one of them has to survive a missing or malformed
// value without switching a ceiling off.

describe("voice settings", () => {
  it("takes the shipped numbers when the section is absent", () => {
    expect(readVoiceSettings(undefined)).toEqual(DEFAULT_VOICE);
  });

  it("reads the fields the admin sets", () => {
    const voice = readVoiceSettings({
      enabled: false,
      model: "openai/gpt-live-1.2",
      maxSecondsPerSession: 480,
      minutesPerDayPerStudent: 12,
      usdPerDayPerStudent: 3,
      usdPerDay: 25,
      priceMicrosPerMin: 50_000,
    });
    expect(voice).toEqual({
      enabled: false,
      model: "openai/gpt-live-1.2",
      maxSecondsPerSession: 480,
      minutesPerDayPerStudent: 12,
      usdPerDayPerStudent: 3,
      usdPerDay: 25,
      priceMicrosPerMin: 50_000,
    });
  });

  it("clamps a session ceiling to what a session can be", () => {
    expect(readVoiceSettings({ maxSecondsPerSession: 1 }).maxSecondsPerSession).toBe(MIN_VOICE_SECONDS);
    expect(readVoiceSettings({ maxSecondsPerSession: 99_999 }).maxSecondsPerSession).toBe(MAX_VOICE_SECONDS);
  });

  it("treats an explicit null minute cap as no minute cap, and a typo as the default", () => {
    expect(readVoiceSettings({ minutesPerDayPerStudent: null }).minutesPerDayPerStudent).toBeNull();
    expect(readVoiceSettings({ minutesPerDayPerStudent: "lots" }).minutesPerDayPerStudent).toBe(
      DEFAULT_VOICE.minutesPerDayPerStudent,
    );
    expect(readVoiceSettings({ minutesPerDayPerStudent: 0 }).minutesPerDayPerStudent).toBe(
      DEFAULT_VOICE.minutesPerDayPerStudent,
    );
  });

  it("never lets a zero or negative price become a free session", () => {
    expect(readVoiceSettings({ priceMicrosPerMin: 0 }).priceMicrosPerMin).toBe(DEFAULT_VOICE.priceMicrosPerMin);
    expect(readVoiceSettings({ priceMicrosPerMin: -5 }).priceMicrosPerMin).toBe(DEFAULT_VOICE.priceMicrosPerMin);
  });

  it("is reachable from the settings the routes actually read", () => {
    const settings = readAiSettings({ ai: { voice: { minutesPerDayPerStudent: 5 } } });
    expect(settings.voice?.minutesPerDayPerStudent).toBe(5);
    // Everything else keeps its default, so a config that only sets voice does
    // not accidentally clear the chat caps.
    expect(settings.caps.instanceUsdPerDay).toBeGreaterThan(0);
  });
});
