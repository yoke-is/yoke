import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PICKUP_NOTE } from "./thread";

// The UI tells Yoke's pickup lines apart by the prefixes pickup.rs gives their ids, so a prefix
// renamed on one side alone would leave the chat misreading every such line.
const pickupRs = readFileSync(new URL("../src-tauri/src/chat/pickup.rs", import.meta.url), "utf8");
const rustPrefix = (name: string) => pickupRs.match(new RegExp(`^const ${name}: &str = "([^"]*)";$`, "m"))?.[1];

describe("pickup note prefixes", () => {
  it("are the ones pickup.rs writes", () => {
    expect(rustPrefix("NOT_PICKED_UP")).toBe("not-picked-up-");
    expect(rustPrefix("CUT_SHORT")).toBe("cut-short-");
    expect(rustPrefix("PICKED_UP")).toBe("picked-up-");
    expect(PICKUP_NOTE).toEqual({ notPickedUp: "not-picked-up-", cutShort: "cut-short-", pickedUp: "picked-up-" });
  });
});
