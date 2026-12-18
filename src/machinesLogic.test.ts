import { expect, it } from "vitest";
import { busy, machineLine, type Machine } from "./machinesLogic";

const at = (m: Partial<Machine> & { state: Machine["state"] }) => ({ host: "imac", ...m }) as Machine;

it("offers to keep agents connected on an unpaired Mac, and nothing in a build that can't pair", () => {
  expect(machineLine("imac", undefined, true)).toEqual({ text: null, tone: "muted", action: { kind: "pair", label: "Keep agents connected" } });
  expect(machineLine("imac", at({ state: "unpaired" }), false).action).toBeNull();
});

it("says what pairing is doing, and what holds it up in words", () => {
  expect(machineLine("imac", at({ state: "pairing", step: "copy", reason: null }), true)).toEqual({ text: "Copying Yoke's node…", tone: "muted", action: null });
  expect(machineLine("imac", at({ state: "pairing", step: "welcome", reason: "Log in on imac to finish pairing" }), true)).toEqual({
    text: "Pairing waits: Log in on imac to finish pairing", tone: "warn", action: null,
  });
});

it("names the step that failed and offers to pair again", () => {
  const line = machineLine("imac", at({ state: "failed", step: "agent", reason: "imac didn't answer over SSH" }), true);
  expect(line).toEqual({ text: "Couldn't start Yoke's node: imac didn't answer over SSH", tone: "error", action: { kind: "pair", label: "Keep agents connected" } });
});

it("offers Unpair when paired and Update when the node speaks another protocol", () => {
  expect(machineLine("imac", at({ state: "paired", version: "0.1.28" }), true)).toEqual({ text: "Agents stay connected", tone: "ok", action: { kind: "unpair", label: "Unpair" } });
  expect(machineLine("imac", at({ state: "needs_update", version: "0.2.0" }), true)).toEqual({
    text: "imac needs Yoke's node updated", tone: "warn", action: { kind: "update", label: "Update" },
  });
});

it("is busy only while a Mac is pairing", () => {
  expect(busy({ available: true, machines: [at({ state: "paired", version: "1" })] })).toBe(false);
  expect(busy({ available: true, machines: [at({ state: "pairing", step: "key", reason: null })] })).toBe(true);
});

it("offers only Unpair, or Remove after a failure, on a Mac where no project of the person's runs", () => {
  expect(machineLine("old", undefined, true, false).action).toBeNull();
  expect(machineLine("old", at({ state: "failed", step: "copy", reason: "x" }), true, false).action).toEqual({ kind: "unpair", label: "Remove" });
  expect(machineLine("old", at({ state: "needs_update", version: "2" }), true, false).action).toEqual({ kind: "unpair", label: "Unpair" });
});

it("says what an unpair left behind and what an update that didn't go said", () => {
  expect(machineLine("imac", at({ state: "leftover", reason: "its node keeps running until imac is reachable" }), true)).toEqual({
    text: "Unpaired, but its node keeps running until imac is reachable", tone: "warn", action: { kind: "unpair", label: "Try again" },
  });
  expect(machineLine("imac", at({ state: "paired", version: "1", problem: "imac didn't answer over SSH" }), true).text).toBe(
    "Agents stay connected. Updating Yoke's node didn't work: imac didn't answer over SSH",
  );
});

it("refuses a Mac that answered with another key, in words, and offers only Unpair", () => {
  expect(machineLine("imac", at({ state: "key_changed" }), true)).toEqual({
    text: "imac answered with a different key, so Yoke stopped using it. Unpair, then pair it again if you changed it",
    tone: "error",
    action: { kind: "unpair", label: "Unpair" },
  });
});
