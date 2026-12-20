import { describe, expect, it } from "vitest";
import { utcDateString } from "../shared/daily";

// `utcDateString` decides which day a daily counter belongs to, and five seams
// call it. It moved out of index.ts into shared/daily.ts; these pin the
// boundary behaviour so the move cannot have shifted a timezone, and so a
// second copy elsewhere would have to disagree with this file to exist.

describe("utcDateString", () => {
  it("is the UTC day, not the local one", () => {
    expect(utcDateString(0)).toBe("1970-01-01");
  });

  it("keeps the last millisecond of a UTC day in that day", () => {
    const lastMs = Date.UTC(2026, 11, 20, 23, 59, 59, 999);
    expect(utcDateString(lastMs)).toBe("2026-12-20");
  });

  it("rolls over on the first millisecond of the next UTC day", () => {
    const firstMs = Date.UTC(2026, 11, 21, 0, 0, 0, 0);
    expect(utcDateString(firstMs)).toBe("2026-12-21");
  });

  it("does not depend on the process timezone", () => {
    const noon = Date.UTC(2026, 5, 15, 12, 0, 0);
    const original = process.env.TZ;
    for (const tz of ["UTC", "Africa/Cairo", "Pacific/Kiritimati", "Pacific/Midway"]) {
      process.env.TZ = tz;
      expect(utcDateString(noon)).toBe("2026-06-15");
    }
    process.env.TZ = original;
  });
});
