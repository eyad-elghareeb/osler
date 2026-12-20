import { describe, it, expect } from "vitest";
import { unauthWriteDailyCapFor } from "../shared/access";

describe("the shared unauthenticated-write backstop", () => {
  it("holds a slice back from guests so a guest flood cannot 429 a student", () => {
    const signedIn = unauthWriteDailyCapFor(true);
    const guest = unauthWriteDailyCapFor(false);
    expect(guest).toBeLessThan(signedIn);
    expect(signedIn - guest).toBeGreaterThan(0);
    // The reserve is a slice, never the whole budget: guests must still be
    // able to write on a quiet instance.
    expect(guest).toBeGreaterThan(signedIn / 2);
  });

  it("never returns a negative ceiling", () => {
    expect(unauthWriteDailyCapFor(false)).toBeGreaterThanOrEqual(0);
    expect(unauthWriteDailyCapFor(true)).toBeGreaterThan(0);
  });
});
