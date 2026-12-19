import { describe, expect, it } from "vitest";
import { measureR2Bytes, R2_SIZE_PAGE_CAP } from "../r2-size";

function listSource(totalPages: number) {
  let calls = 0;
  const bucket: Pick<R2Bucket, "list"> = {
    list: async (options) => {
      calls++;
      expect(options?.cursor).toBe(calls === 1 ? undefined : String(calls - 1));
      expect(options?.limit).toBe(1000);
      return { objects: [{ size: 3 }], truncated: calls < totalPages, cursor: String(calls), delimitedPrefixes: [] } as R2Objects;
    },
  };
  return { bucket, calls: () => calls };
}

describe("quota card R2 size fallback", () => {
  it("reports a measured sum only after the listing completes", async () => {
    const fixture = listSource(3);
    expect(await measureR2Bytes(fixture.bucket)).toBe(9);
    expect(fixture.calls()).toBe(3);
  });

  it("does not spend more than the page budget or report a partial total", async () => {
    const fixture = listSource(R2_SIZE_PAGE_CAP + 1);
    expect(await measureR2Bytes(fixture.bucket)).toBeNull();
    expect(fixture.calls()).toBe(R2_SIZE_PAGE_CAP);
  });
});
