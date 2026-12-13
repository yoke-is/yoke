import { describe, expect, it } from "vitest";
import { blobToBase64, fromBase64, toBase64 } from "./base64";

describe("base64", () => {
  it("encodes bytes the way btoa does", () => {
    expect(toBase64(new Uint8Array([]))).toBe("");
    expect(toBase64(new TextEncoder().encode("yoke"))).toBe(btoa("yoke"));
  });

  it("round-trips every byte value across chunk boundaries", () => {
    const bytes = new Uint8Array(0x8000 * 3 + 17).map((_, i) => (i * 31) % 256);
    expect(fromBase64(toBase64(bytes))).toEqual(bytes);
  });

  it("encodes a Blob's bytes", async () => {
    const bytes = new Uint8Array([0, 1, 254, 255, 137, 80, 78, 71]);
    expect(await blobToBase64(new Blob([bytes]))).toBe(toBase64(bytes));
  });
});
