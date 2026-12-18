import { describe, expect, it } from "vitest";
import { shipping, shippedIn, type PrStage } from "./shipStageLogic";

const open: PrStage = { state: "open", live: null };
const merged: PrStage = { state: "merged", live: null };
const live: PrStage = { state: "merged", live: "release v0.1.12" };
const closed: PrStage = { state: "closed", live: null };

describe("shippedIn", () => {
  it("reads the pull requests a close reason names, once each", () => {
    expect(shippedIn("Closed on merge: yoke-is/yoke#1472 merged as cfc6ccad33")).toEqual([{ repo: "yoke-is/yoke", number: 1472 }]);
    expect(shippedIn("Merged in #379 (c38c9287); follow-up #379 and #380")).toEqual([{ repo: null, number: 379 }, { repo: null, number: 380 }]);
    expect(shippedIn("Merged in https://github.com/yoke-is/yoke/pull/1482 (b4a64ea).")).toEqual([{ repo: "yoke-is/yoke", number: 1482 }]);
  });
  it("finds none in a reason without one", () => {
    for (const reason of [null, undefined, "", "Closed", "Spec amended; rev4 PASS after one fix round"]) expect(shippedIn(reason)).toEqual([]);
  });
});

describe("shipping", () => {
  const one = [{ repo: null, number: 7 }];
  const two = [{ repo: null, number: 7 }, { repo: "team/app", number: 8 }];

  it("is plain Done without a pull request, or until each one is read", () => {
    expect(shipping([], [])).toBeNull();
    expect(shipping(one, [undefined])).toBeNull();
    expect(shipping(one, [null])).toBeNull();
    expect(shipping(one, [{ state: null, live: null }])).toBeNull();
    expect(shipping(two, [live, undefined])).toBeNull();
  });

  it("names each stage", () => {
    expect(shipping(one, [open])).toEqual({ key: "pr_open", words: "PR open", title: "#7 not merged yet" });
    expect(shipping(one, [merged])).toEqual({ key: "merged", words: "Merged", title: "#7 merged" });
    expect(shipping(one, [live])).toEqual({ key: "in_production", words: "In production", title: "#7 in release v0.1.12" });
  });

  it("takes the least shipped pull request, leaving out one closed unmerged", () => {
    expect(shipping(two, [live, open])?.key).toBe("pr_open");
    expect(shipping(two, [live, merged])?.key).toBe("merged");
    expect(shipping(two, [live, { ...live, live: "the latest production deployment" }])?.title).toBe("#7 and team/app#8 in release v0.1.12 and the latest production deployment");
    expect(shipping(two, [closed, live])).toEqual({ key: "in_production", words: "In production", title: "team/app#8 in release v0.1.12" });
    expect(shipping(one, [closed])).toBeNull();
  });
});
