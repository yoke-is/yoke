import { describe, expect, it } from "vitest";
import { parseInviteLink } from "./invitePath";

const ROOM = "0123456789abcdef0123456789abcdef";

describe("parseInviteLink", () => {
  it("reads a reusable secret link, which carries the room key", () => {
    expect(parseInviteLink(`https://yoke.is/join/Studio-Plans/owner/${ROOM}#k=key&i=secret&relay=https://relay-staging.yoke.is`)).toEqual({
      room: ROOM, project: "Studio Plans", role: "owner", kind: "reusable",
    });
  });

  it("reads a single-use invite, which carries a token and no key", () => {
    expect(parseInviteLink(`https://yoke.is/join/Studio/editor/${ROOM}#i=secret&w=token`)).toEqual({
      room: ROOM, project: "Studio", role: "collaborator", kind: "single-use",
    });
  });

  it("reads the app's own scheme and a bare room path", () => {
    expect(parseInviteLink(`yoke://join/${ROOM}/#k=key&i=secret`)).toEqual({ room: ROOM, kind: "reusable" });
    expect(parseInviteLink(` /join/${ROOM} `)).toEqual({ room: ROOM, kind: "single-use" });
  });

  it("doesn't take a key word elsewhere in the link for the key", () => {
    expect(parseInviteLink(`https://yoke.is/join/k/viewer/${ROOM}#i=secret&w=k`)?.kind).toBe("single-use");
  });

  it("refuses a link that isn't an invite", () => {
    expect(parseInviteLink("https://yoke.is/changelog#k=key")).toBeUndefined();
    expect(parseInviteLink(`https://yoke.is/join/${ROOM}x#k=key`)).toBeUndefined();
  });
});
