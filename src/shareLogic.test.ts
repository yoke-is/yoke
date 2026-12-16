import { describe, expect, it } from "vitest";
import { joinedText, linkFor, linkOn, ROLE_CARDS } from "./shareLogic";

describe("share logic", () => {
  it("offers the three roles, most access first", () => {
    expect(ROLE_CARDS.map((c) => c.role)).toEqual(["owner", "collaborator", "viewer"]);
  });
  it("finds a role's link, and none before the list is read", () => {
    const l = { id: "a", role: "viewer" as const, url: "u", created: 0, joined: 0 };
    expect(linkFor([l], "viewer")).toBe(l);
    expect(linkFor([l], "owner")).toBeUndefined();
    expect(linkFor(undefined, "owner")).toBeUndefined();
  });
  it("opens the link on the card it was shared from", () => {
    expect(linkOn("https://yoke.is/join/r#k=K&i=S")).toBe("https://yoke.is/join/r#k=K&i=S");
    expect(linkOn("https://yoke.is/join/r#k=K&i=S", "yoke-1.2")).toBe("https://yoke.is/join/r#k=K&i=S&b=yoke-1.2");
    expect(linkOn("https://yoke.is/join/r#k=K&i=S", "yoke-1.2", "c2")).toBe("https://yoke.is/join/r#k=K&i=S&b=yoke-1.2&c=c2");
  });
  it("says who joined, and nothing when the relay couldn't count", () => {
    expect([joinedText(0), joinedText(1), joinedText(4), joinedText(null)]).toEqual(["No one yet", "1 joined", "4 joined", ""]);
  });
});
