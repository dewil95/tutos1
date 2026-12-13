import { describe, expect, it } from "vitest";
import { BULK_LIMIT, bulkBack, bulkIds, median } from "./bulk";

describe("a bulk change on the deals list", () => {
  it("takes the ticked ids once each, drops anything that is not an id, and caps the count", () => {
    expect(bulkIds(["cmxh1fb6k001gzdae7fj5i2zt", "cmxh1fb6k001gzdae7fj5i2zt", "abc12345"])).toEqual(
      ["cmxh1fb6k001gzdae7fj5i2zt", "abc12345"],
    );
    expect(bulkIds(["", "x", "../etc", "a b c d e f g h", 7, null])).toEqual([]);
    const many = Array.from({ length: 150 }, (_, i) => `deal${String(i).padStart(6, "0")}`);
    expect(bulkIds(many)).toHaveLength(BULK_LIMIT);
  });

  it("goes back to the deals list only", () => {
    expect(bulkBack("/")).toBe("/");
    expect(bulkBack("/?stage=offers&rep=abc")).toBe("/?stage=offers&rep=abc");
    expect(bulkBack("https://elsewhere.example/")).toBe("/");
    expect(bulkBack("//elsewhere.example")).toBe("/");
    expect(bulkBack("/settings")).toBe("/");
    expect(bulkBack("")).toBe("/");
  });

  it("finds the middle value for the board's column headers", () => {
    expect(median([])).toBeNull();
    expect(median([9])).toBe(9);
    expect(median([30, 1, 5])).toBe(5);
    expect(median([1, 3, 5, 100])).toBe(4);
  });
});
