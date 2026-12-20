import { describe, expect, it, vi } from "vitest";
import { parseSharedItem, sharedItemFragment, takeStartupLinks } from "./sharedItemLink";

const room = "a".repeat(32);
const message = { project: room, kind: "message", id: "01M9WEST#2" } as const;

describe("member item links", () => {
  it("scrubs the startup fragment and decodes the exact reply position", () => {
    const replaceState = vi.fn();
    const fragment = sharedItemFragment(message);
    expect(fragment).toContain("id=01M9WEST%232");
    expect(takeStartupLinks(new URL(`https://app.yoke.is/#${fragment}`), { replaceState })).toEqual({
      invite: null,
      sharedItem: message,
    });
    expect(replaceState).toHaveBeenCalledOnce();
    expect(replaceState).toHaveBeenCalledWith(null, "", "https://app.yoke.is/");
    expect(parseSharedItem(fragment)).toEqual(message);
  });

  it.each(["task", "epic"] as const)("accepts a %s bead without a reply position", kind => {
    const item = { project: room, kind, id: "project-abc.4" };
    expect(parseSharedItem(sharedItemFragment(item))).toEqual(item);
    expect(parseSharedItem(`room=${room}&kind=${kind}&id=project-abc.4%232`)).toBeNull();
  });

  it.each([
    `room=${room}&kind=canvas&id=demo-1`,
    "room=short&kind=task&id=demo-1",
    `room=${room}&kind=task&kind=epic&id=demo-1`,
    `room=${room}&kind=task&id=demo-1&k=shared-key`,
    `room=${room}&kind=task&id=%2Fjoin%2Funrelated`,
    `room=${room}&kind=task&id=demo..1`,
    `room=${room}&kind=message&id=demo.1`,
    `room=${room}&kind=message&id=${"m".repeat(129)}`,
  ])("scrubs and rejects invalid root fragment %s", fragment => {
    const replaceState = vi.fn();
    expect(takeStartupLinks(new URL(`https://app.yoke.is/#${fragment}`), { replaceState })).toEqual({
      invite: null,
      sharedItem: null,
    });
    expect(replaceState).toHaveBeenCalledOnce();
  });

  it("accepts a 128-byte message target", () => {
    const item = { ...message, id: `${"m".repeat(126)}#0` };
    expect(parseSharedItem(sharedItemFragment(item))).toEqual(item);
  });

  it("preserves the normal invite flow on its own path", () => {
    const path = `https://app.yoke.is/join/${room}`;
    const invite = `${path}#k=invite-key&i=invite-id&relay=https://yoke.is`;
    const replaceState = vi.fn();
    expect(takeStartupLinks(new URL(invite), { replaceState })).toEqual({ invite, sharedItem: null });
    expect(replaceState).toHaveBeenCalledWith(null, "", path);
  });
});
