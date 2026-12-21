import { expect, it } from "vitest";
import { REVOKED, offersPair, refusalText, seenText, yourMacRows, type NodeMac } from "./yourMacsLogic";

const NOW = 1_800_000_000_000;
const mac = (over: Partial<NodeMac>): NodeMac => ({ id: "n1", name: "Studio", online: false, seen: null, this_mac: false, ...over });

it("says online, when an offline Mac was last seen, or that it never connected", () => {
  expect(seenText(mac({ online: true, seen: NOW - 5_000 }), NOW)).toBe("Online");
  expect(seenText(mac({ seen: NOW - 3 * 3_600_000 }), NOW)).toBe("Last seen 3 h ago");
  expect(seenText(mac({ seen: NOW - 30_000 }), NOW)).toBe("Last seen just now");
  expect(seenText(mac({}), NOW)).toBe("Not seen yet");
  // A clock a little ahead of this Mac's never reads as a time in the future.
  expect(seenText(mac({ seen: NOW + 60_000 }), NOW)).toBe("Last seen just now");
});

it("lists this Mac first, then the ones online, then by name", () => {
  const rows = yourMacRows(
    [
      mac({ id: "a", name: "Air", seen: NOW - 86_400_000 }),
      mac({ id: "s", name: "Studio", online: true }),
      mac({ id: "m", name: "Mini", online: true }),
      mac({ id: "t", name: "Zed's MacBook", this_mac: true, online: true }),
    ],
    NOW,
  );
  expect(rows.map((r) => [r.name, r.thisMac, r.status, r.tone])).toEqual([
    ["Zed's MacBook", true, "Online", "ok"],
    ["Mini", false, "Online", "ok"],
    ["Studio", false, "Online", "ok"],
    ["Air", false, "Last seen 24 h ago", "muted"],
  ]);
});

it("offers Pair only once the list is read and this Mac isn't on it", () => {
  expect(offersPair(null)).toBe(false);
  expect(offersPair([])).toBe(true);
  expect(offersPair([mac({})])).toBe(true);
  expect(offersPair([mac({ this_mac: true })])).toBe(false);
  // Its key no longer works, so it isn't paired, though it still has the old pairing to undo.
  expect(offersPair([mac({ this_mac: true, revoked: { at: 1, reason: "revoked" } })])).toBe(true);
});

it("shows the backend's fixed words for a refusal, or a plain fallback", () => {
  expect(refusalText("Sign in to Yoke first, then try again.")).toBe("Sign in to Yoke first, then try again.");
  expect(refusalText({ message: "This Mac is already pairing." })).toBe("This Mac is already pairing.");
  expect(refusalText(undefined)).toBe("That didn't work. Try again.");
  expect(refusalText({})).toBe("That didn't work. Try again.");
});

it("never says a Mac whose key was revoked is online or was last seen", () => {
  const [row] = yourMacRows([mac({ this_mac: true, online: true, seen: NOW, revoked: { at: 1, reason: "revoked" } })], NOW);
  expect([row.status, row.tone]).toEqual([REVOKED, "warn"]);
});
