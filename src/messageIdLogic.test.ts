import { describe, expect, it } from "vitest";
import { newMessageId } from "./messageIdLogic";

describe("newMessageId", () => {
  it("is a ULID: the time, then random characters", () => {
    expect(newMessageId(1797821618073, (n) => new Uint8Array(n))).toBe("01MAB89NWS0000000000000000");
    expect(newMessageId(0, (n) => new Uint8Array(n).fill(31))).toBe("0000000000ZZZZZZZZZZZZZZZZ");
  });
  it("differs between two made at once", () => {
    expect(newMessageId(1)).not.toBe(newMessageId(1));
    expect(newMessageId()).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });
});
