import { describe, expect, it } from "vitest";
import { SEND_FAILED, toVoiceError } from "./backend";

describe("toVoiceError", () => {
  it("keeps a voice error, an Error's message and a plain string", () => {
    expect(toVoiceError({ kind: "mic-denied", message: "Off." })).toEqual({ kind: "mic-denied", message: "Off." });
    expect(toVoiceError(new TypeError("Failed to fetch")).message).toBe("Failed to fetch");
    expect(toVoiceError("chat_send timed out").message).toBe("chat_send timed out");
    expect(toVoiceError({ message: "From a command." })).toEqual({ kind: "failed", message: "From a command." });
  });

  it("says something readable when there is nothing to show", () => {
    for (const e of [undefined, null, "", "  ", new Error(""), { kind: "x", message: "" }]) {
      expect(toVoiceError(e).message).toBe("It didn't work.");
    }
    for (const e of [undefined, "  ", new Error(""), { message: "" }, { message: 42 }]) {
      expect(toVoiceError(e, SEND_FAILED)).toEqual({ kind: "failed", message: SEND_FAILED });
    }
  });
});
