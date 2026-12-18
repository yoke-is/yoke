import { describe, expect, it } from "vitest";
import { ASKED_AGAIN_CHECK, domainRemoved, domainRemoveTitle, inviteMade, inviteState, inviteTitle, joinedText, linkFor, linkOn, personOutcome, ROLE_CARDS, waitingTitle, type InviteView } from "./shareLogic";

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

  describe("invite history", () => {
    const dec = (d: number) => new Date(2026, 11, d, 12).getTime();
    const nameOf = (id: string) => (id === "user_ana" ? "Ana" : undefined);
    const base: InviteView = { id: "a", role: "viewer", reusable: true, created: dec(14), expires: null, status: "active", revoked: null, by: null, revoked_by: null, people: [] };
    it("names the kind of invite and its role", () => {
      expect(inviteTitle(base)).toBe("Viewer secret link");
      expect(inviteTitle({ ...base, role: "owner", reusable: false })).toBe("Owner single-use invite");
    });
    it("says who made it, and when, claiming no one when it isn't known", () => {
      expect(inviteMade({ ...base, by: "host" }, nameOf)).toBe("Made by you · Dec 14");
      expect(inviteMade({ ...base, by: { owner: "user_ana" }, created: null }, nameOf)).toBe("Made by Ana");
      expect(inviteMade({ ...base, by: { owner: "user_gone" } }, nameOf)).toBe("Made by a former Owner · Dec 14");
      expect(inviteMade(base, nameOf)).toBe("Made Dec 14");
      expect(inviteMade({ ...base, created: null }, nameOf)).toBe("");
    });
    it("says whether it is open, used, expired or revoked", () => {
      expect(inviteState(base, nameOf)).toBe("Open · never expires");
      expect(inviteState({ ...base, reusable: false, expires: dec(21) }, nameOf)).toBe("Open · expires Dec 21");
      expect(inviteState({ ...base, reusable: false, status: "used" }, nameOf)).toBe("Used");
      expect(inviteState({ ...base, reusable: false, status: "expired", expires: dec(10) }, nameOf)).toBe("Expired Dec 10");
      expect(inviteState({ ...base, status: "revoked", revoked: dec(15) }, nameOf)).toBe("Revoked Dec 15");
      expect(inviteState({ ...base, status: "revoked", revoked: dec(15), revoked_by: { owner: "user_ana" } }, nameOf)).toBe("Revoked Dec 15 by Ana");
      expect(inviteState({ ...base, status: "revoked", revoked: dec(15), revoked_by: "host" }, nameOf)).toBe("Revoked Dec 15 by you");
    });
    it("says what became of each person", () => {
      expect([personOutcome({ admitted: true }), personOutcome({ admitted: false })]).toEqual(["In the project", "Waiting for Admit"]);
    });
    it("says when someone already let in is asking to join again", () => {
      expect(personOutcome({ admitted: false, asked_again: true })).toBe("Asked to join again");
      expect(waitingTitle({ name: "Ada", asked_again: true })).toBe("Ada asked to join again");
      expect(waitingTitle({ name: "Ada" })).toBe("Ada is waiting to join");
      expect(ASKED_AGAIN_CHECK).toBe("They were in before. Check with them that it's them before you admit them.");
    });
  });
  it("says how many people go with a domain before and after it is removed", () => {
    expect(domainRemoveTitle({ domain: "ibm.com", joined: 4 })).toBe("Remove ibm.com and the 4 people who joined through it?");
    expect(domainRemoveTitle({ domain: "ibm.com", joined: 1 })).toBe("Remove ibm.com and the 1 person who joined through it?");
    expect(domainRemoveTitle({ domain: "ibm.com", joined: 0 })).toBe("Remove ibm.com?");
    expect(domainRemoveTitle({ domain: "ibm.com", joined: null })).toBe("Remove ibm.com and the people who joined through it?");
    expect(domainRemoved("ibm.com", 0)).toBe("ibm.com removed. No one else can join with its link.");
    expect(domainRemoved("ibm.com", 2)).toBe("ibm.com removed. No one else can join with its link. 2 people who joined through it were removed.");
  });
});
