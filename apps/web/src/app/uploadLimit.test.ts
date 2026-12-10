import { describe, expect, it } from "vitest";
import { MAX_UPLOAD_BYTES, uploadTooBig } from "./uploadLimit";

const MB = 1024 * 1024;

describe("upload size", () => {
  it("lets through what the server accepts", () => {
    expect(uploadTooBig([])).toBeNull();
    expect(uploadTooBig([3 * MB, 5 * MB, 8 * MB])).toBeNull();
    expect(uploadTooBig([MAX_UPLOAD_BYTES])).toBeNull();
  });

  it("says to split several files that are too much together", () => {
    expect(uploadTooBig([10 * MB, 9 * MB, 8.5 * MB])).toBe(
      "These 3 files are 27.5 MB together and one upload takes up to 24 MB. Upload them in smaller groups.",
    );
  });

  it("sends one oversized file to the inbox", () => {
    expect(uploadTooBig([30 * MB])).toContain("Email it to the funding inbox");
  });
});
