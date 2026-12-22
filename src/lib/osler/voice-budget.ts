/**
 * What a voice cap buys, in stations.
 *
 * The admin screen has one job the settings alone cannot do: a cap expressed in
 * dollars is not a decision, and a cap expressed in "stations a day" is. This
 * module is the arithmetic behind that sentence, kept pure so the numbers on
 * the screen are tested rather than eyeballed.
 *
 * The other job is the trap: a model and its rate are two fields, and a rate
 * that does not match the model is a bill metered at the wrong price. Nothing
 * here can prevent that; it can only say, in money, what the pair means.
 */

export interface VoiceModelRow {
  id: string;
  provider: string;
  model: string;
  label: string;
  inputRate: number;
  outputRate: number;
  voices: string[];
  transcripts: "always" | "opt-in";
  /** USD micros per minute. Null for a token-billed model. */
  priceMicrosPerMin: number | null;
  transport: string;
}

export interface VoiceBudgetInput {
  /** The rate the instance will actually meter at. */
  priceMicrosPerMin: number;
  /** The catalog's rate for the selected model, or null when it has none. */
  catalogPriceMicrosPerMin: number | null;
  /** One session's ceiling, in seconds. */
  maxSecondsPerSession: number;
  minutesPerDayPerStudent: number | null;
  usdPerDayPerStudent: number | null;
  usdPerDay: number | null;
}

export interface VoiceBudgetView {
  /** Length of one station at the current ceiling. */
  stationMinutes: number;
  /** Dollars for one station at the metered rate. */
  stationCostUsd: number;
  /** Dollars for one station at the catalog's rate, when it differs. */
  catalogStationCostUsd: number | null;
  /** How many stations each ceiling allows, or null when that ceiling is off. */
  stationsByMinutes: number | null;
  stationsByStudentMoney: number | null;
  stationsByInstanceMoney: number | null;
  /** The tightest of the ceilings above: what a student actually gets. */
  allowedStations: number | null;
  /** Which ceiling is reached first, in the admin's terms. */
  bindsFirst: "minutes" | "student_money" | "instance_money" | "none";
  /** True when one station does not fit under a money ceiling that is set, so
   *  no session can start at all. */
  cannotStart: boolean;
  /** True when the metered rate is not the catalog's rate. */
  rateOverridden: boolean;
}

function stationsFor(cap: number | null, costPerStation: number): number | null {
  if (cap === null || cap <= 0) return null;
  if (costPerStation <= 0) return null;
  return Math.floor(cap / costPerStation);
}

export function voiceBudgetView(input: VoiceBudgetInput): VoiceBudgetView {
  const stationMinutes = Math.max(0, input.maxSecondsPerSession) / 60;
  const stationCostUsd = (Math.max(0, input.priceMicrosPerMin) * stationMinutes) / 1_000_000;
  const catalogStationCostUsd =
    input.catalogPriceMicrosPerMin === null
      ? null
      : (Math.max(0, input.catalogPriceMicrosPerMin) * stationMinutes) / 1_000_000;

  const stationsByMinutes = stationsFor(input.minutesPerDayPerStudent, stationMinutes);
  const stationsByStudentMoney = stationsFor(input.usdPerDayPerStudent, stationCostUsd);
  const stationsByInstanceMoney = stationsFor(input.usdPerDay, stationCostUsd);

  const candidates: Array<{ key: VoiceBudgetView["bindsFirst"]; value: number }> = [];
  if (stationsByMinutes !== null) candidates.push({ key: "minutes", value: stationsByMinutes });
  if (stationsByStudentMoney !== null) candidates.push({ key: "student_money", value: stationsByStudentMoney });
  if (stationsByInstanceMoney !== null) candidates.push({ key: "instance_money", value: stationsByInstanceMoney });

  candidates.sort((a, b) => a.value - b.value);
  const allowedStations = candidates.length ? candidates[0].value : null;
  const bindsFirst = candidates.length ? candidates[0].key : "none";

  // A money ceiling that cannot pay for one station is not a small allowance:
  // it is a configuration in which the route refuses every session, and the
  // screen has to say so rather than showing "0 stations" next to a save button.
  const cannotStart =
    (stationsByStudentMoney !== null && stationsByStudentMoney < 1) ||
    (stationsByInstanceMoney !== null && stationsByInstanceMoney < 1);

  const rateOverridden =
    input.catalogPriceMicrosPerMin !== null &&
    Math.abs(input.priceMicrosPerMin - input.catalogPriceMicrosPerMin) > 0;

  return {
    stationMinutes,
    stationCostUsd,
    catalogStationCostUsd,
    stationsByMinutes,
    stationsByStudentMoney,
    stationsByInstanceMoney,
    allowedStations,
    bindsFirst,
    cannotStart,
    rateOverridden,
  };
}

/** `$0.23`, or `$1.50` when a cap is whole dollars. Two decimals is what the
 *  caps are set in, so it is what they are read back in. */
export function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

/**
 * The one-line answer the screen puts beside the caps, as a descriptor the
 * screen translates. This module stays language-free: returning a finished
 * English sentence put English prose inside the Arabic panel, where the bidi
 * algorithm reordered it ("...reached first 3" with the full stop leading).
 * The count and the binding ceiling travel as data so `t()` can isolate
 * them inside whichever language renders the sentence.
 */
export type VoiceBudgetSentence =
  | { kind: "cannotStart" }
  | { kind: "noCeiling" }
  | {
      kind: "stations";
      count: number;
      bindsFirst: Exclude<VoiceBudgetView["bindsFirst"], "none">;
    };

export function voiceBudgetSentence(view: VoiceBudgetView): VoiceBudgetSentence {
  if (view.cannotStart) return { kind: "cannotStart" };
  if (view.allowedStations === null || view.bindsFirst === "none") return { kind: "noCeiling" };
  return { kind: "stations", count: view.allowedStations, bindsFirst: view.bindsFirst };
}
