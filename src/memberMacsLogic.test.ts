import { expect, it } from "vitest";
import { macsByMember, noCounts, otherHostMacs, roleOf, roleWords, sharedCounts, type SharedMac } from "./memberMacsLogic";

const none = { working: 0, idle: 0, blocked: 0, other: 0 };

it("groups the invited people's Macs by account, not by name, and leaves out the viewer's own", () => {
  const all: SharedMac[] = [
    { name: "Studio", here: true },
    { member: "a", owner: "Sam", name: "One" },
    { member: "b", owner: "Sam", name: "Two" },
    { member: "a", owner: "Sam", name: "Three" },
    { member: "c", owner: " ", name: "Four" },
  ];
  expect(macsByMember(all).map((g) => [g.member, g.name, g.macs.map((m) => m.name)])).toEqual([
    ["a", "Sam", ["One", "Three"]],
    ["b", "Sam", ["Two"]],
    ["c", "Someone who joined", ["Four"]],
  ]);
  expect(macsByMember(all, "a").map((g) => g.member)).toEqual(["b", "c"]);
});

it("gives a row of its own only to a host's Mac that has none", () => {
  const all: SharedMac[] = [{ name: "Studio", here: true }, { name: "attic" }, { name: "Bravo", role: "ci", by_hand: true }, { member: "a", name: "Bravo" }];
  expect(otherHostMacs(all, ["Attic "]).map((m) => m.name)).toEqual(["Bravo"]);
  expect(roleOf(all, "bravo")).toBe("ci");
  expect(roleOf(all, "attic")).toBeUndefined();
});

it("never says a Mac has no agents when that isn't known", () => {
  expect(noCounts({ name: "a", agents: none })).toBe("No agents");
  expect(noCounts({ name: "a" })).toBe("Agents unknown");
  expect(noCounts({ name: "a", by_hand: true })).toBe("Yoke can't see its agents");
  expect(noCounts({ name: "a", by_hand: true, role: "ci" })).toBeNull();
  expect(noCounts({ name: "a", agents: { ...none, other: 1 } })).toBeNull();
});

it("counts a held agent as waiting, not as needing whoever looks", () => {
  expect(sharedCounts({ name: "a", agents: { working: 4, idle: 3, blocked: 2, other: 1 } })).toEqual({ green: 4, gray: 3, amber: 3, red: 0, stopped: 0 });
});

it("shows no role this version doesn't know", () => {
  expect(roleWords("ci")?.label).toBe("Runs CI");
  expect(roleWords("coffee")).toBeNull();
  expect(roleWords(undefined)).toBeNull();
});
