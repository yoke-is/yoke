import { expect, it } from "vitest";
import { agesOf, checkedIn, type Read } from "./checkInsLogic";

const T = 1_800_000_000_000, MIN = 60_000;
const read: Read = { ages: { host: 20, people: { ana: 0, kim: 240, bo: 3540 } }, at: T };
const words = (who: "host" | string, now: number, r: Read | null = read) => {
  const said = checkedIn(r, who === "host" ? who : { member: who }, now);
  return [said.words, said.recent];
};

it("gives each person their own check-in, which ages after the answer came", () => {
  expect(words("host", T)).toEqual(["Checked in just now", true]);
  expect(words("ana", T)).toEqual(["Checked in just now", true]);
  expect(words("ana", T + MIN)).toEqual(["Checked in 1 min ago", true]);
  expect(words("kim", T)).toEqual(["Checked in 4 min ago", true]);
  expect(words("kim", T + MIN - 1)).toEqual(["Checked in 4 min ago", true]);
  expect(words("kim", T + MIN)).toEqual(["Checked in 5 min ago", false]);
});

it("says none is known, never that they are away, once a check-in or the answer is too old", () => {
  const unknown = ["No recent check-in known", false];
  expect(words("bo", T)).toEqual(["Checked in 59 min ago", false]);
  expect(words("bo", T + MIN)).toEqual(unknown);
  expect(words("ana", T + 2 * MIN - 1)).toEqual(["Checked in 1 min ago", true]);
  expect(words("ana", T + 2 * MIN)).toEqual(unknown);
  // The clock was set back since the answer.
  expect(words("ana", T - 1)).toEqual(unknown);
  expect(words("dee", T)).toEqual(unknown);
  expect(words("toString", T)).toEqual(unknown);
  expect(words("ana", T, null)).toEqual(unknown);
  expect(words("host", T, { ages: { host: null, people: { ana: 0 } }, at: T })).toEqual(unknown);
});

it("leaves out of an answer what isn't an age", () => {
  expect(agesOf({ host: 3, people: { ana: 5, bo: -1, cy: "9", dee: null } })).toEqual({ host: 3, people: { ana: 5 } });
  expect(agesOf({ host: "now", people: {} })).toEqual({ host: null, people: {} });
  for (const bad of [null, undefined, "x", {}, { host: 1 }]) expect(agesOf(bad)).toBeNull();
});
