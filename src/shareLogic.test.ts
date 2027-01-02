import { describe, expect, it } from "vitest";
import { ASKED_AGAIN_CHECK, LINK_LASTS, copiedNext, lastsWords, inviteMade, inviteRows, inviteState, inviteTitle, joinedNote, joinedText, lastsChangeable, lastsFrom, lastsValue, linkExpiry, linkFor, linkOn, liveLinks, personOutcome, revokedAllNote, ROLE_CARDS, stopsAt, waitingTitle, type InviteView } from "./shareLogic";

describe("share logic", () => {
  it("offers the four roles, most access first, and says what a Team lead can do", () => {
    expect(ROLE_CARDS.map((c) => c.role)).toEqual(["owner", "lead", "collaborator", "viewer"]);
    expect(ROLE_CARDS[1]).toEqual({ role: "lead", label: "Team lead", can: "Can add, like a Collaborator for now" });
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
  it("says how many links and invites Revoke all links closed, and that the people in stay", () => {
    const stay = " People already in the project stay until you remove them.";
    expect(revokedAllNote({ links: 0, invites: 0 })).toBe("Nothing was open, so nothing was revoked.");
    expect(revokedAllNote({ links: 1, invites: 0 })).toBe(`1 secret link revoked. No one else can join with it.${stay}`);
    expect(revokedAllNote({ links: 0, invites: 1 })).toBe(`1 invite withdrawn. No one else can join with it.${stay}`);
    expect(revokedAllNote({ links: 3, invites: 2 })).toBe(`3 secret links revoked and 2 invites withdrawn. No one else can join with them.${stay}`);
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
      expect(inviteTitle({ ...base, role: "owner", reusable: false })).toBe("Admin single-use invite");
      expect(inviteTitle({ ...base, role: "lead", reusable: false })).toBe("Team lead single-use invite");
    });
    it("says who made it, and when, claiming no one when it isn't known", () => {
      expect(inviteMade({ ...base, by: "host" }, nameOf)).toBe("Made by you · Dec 14");
      expect(inviteMade({ ...base, by: { owner: "user_ana" }, created: null }, nameOf)).toBe("Made by Ana");
      expect(inviteMade({ ...base, by: { owner: "user_gone" } }, nameOf)).toBe("Made by a former Admin · Dec 14");
      expect(inviteMade(base, nameOf)).toBe("Made Dec 14");
      expect(inviteMade({ ...base, created: null }, nameOf)).toBe("");
    });
    it("says whether it is open, used, expired or revoked", () => {
      const now = dec(1);
      expect(inviteState(base, nameOf, now)).toBe("Open · never expires");
      expect(inviteState({ ...base, reusable: false, expires: dec(21) }, nameOf, now)).toBe("Open · expires Dec 21");
      expect(inviteState({ ...base, reusable: false, status: "used" }, nameOf)).toBe("Used");
      expect(inviteState({ ...base, reusable: false, status: "expired", expires: dec(10) }, nameOf, dec(20))).toBe("Expired Dec 10");
      // A secret link that runs out says when, as a single-use invite does.
      expect(inviteState({ ...base, expires: dec(21) }, nameOf, now)).toBe("Open · expires Dec 21");
      expect(inviteState({ ...base, status: "expired", expires: dec(10) }, nameOf, dec(20))).toBe("Expired Dec 10");
      expect(inviteState({ ...base, status: "revoked", revoked: dec(15) }, nameOf)).toBe("Revoked Dec 15");
      expect(inviteState({ ...base, status: "revoked", revoked: dec(15), revoked_by: { owner: "user_ana" } }, nameOf)).toBe("Revoked Dec 15 by Ana");
      expect(inviteState({ ...base, status: "revoked", revoked: dec(15), revoked_by: "host" }, nameOf)).toBe("Revoked Dec 15 by you");
    });
    it("names the hour a link stops within a day, and the day after that", () => {
      const soon = new Date(2026, 11, 14, 15, 4).getTime();
      expect(inviteState({ ...base, expires: soon }, nameOf, dec(14))).toBe(`Open · expires ${new Date(soon).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`);
      expect(stopsAt(dec(16), dec(14))).toBe("Dec 16");
      // Within a day but on the next one, the day too, so "3:04 PM" never reads as today's.
      const late = new Date(2026, 11, 14, 20).getTime();
      const morning = new Date(2026, 11, 15, 9).getTime();
      expect(stopsAt(morning, late)).toBe(`Dec 15, ${new Date(morning).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`);
      expect(linkExpiry({ expires: null })).toBe("Never expires");
      expect(linkExpiry({})).toBe("Never expires");
      expect(linkExpiry({ expires: dec(16) }, dec(14))).toBe("Expires Dec 16");
    });
    it("never offers a link that ran out since it was read", () => {
      const at = (expires: number | null) => ({ id: "x", role: "viewer" as const, url: "u", created: 1, joined: 0, expires });
      expect(liveLinks([at(null), at(dec(15)), at(dec(13))], dec(14))?.map((l) => l.expires)).toEqual([null, dec(15)]);
      expect(liveLinks(undefined)).toBeUndefined();
    });
    it("offers to change how long a secret link lasts while it is listed, open or run out", () => {
      expect(lastsChangeable(base)).toBe(true);
      expect(lastsChangeable({ ...base, status: "expired" })).toBe(true);
      expect(lastsChangeable({ ...base, status: "revoked" })).toBe(false);
      expect(lastsChangeable({ ...base, reusable: false })).toBe(false);
    });
    it("offers every length the relay takes, and Never, and reads each choice back", () => {
      expect(LINK_LASTS.map((l) => l.ms)).toEqual([60_000, 3_600_000, 86_400_000, 604_800_000, 2_592_000_000, 31_536_000_000, null]);
      for (const l of LINK_LASTS) expect(lastsFrom(lastsValue(l.ms))).toBe(l.ms);
      expect(lastsFrom("5")).toBe(null);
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
});

describe("the history Share draws", () => {
  const v = (id: string, created: number | null, more = {}) => ({ id, role: "viewer" as const, reusable: true, created, expires: null, status: "active" as const, revoked: null, by: "host" as const, revoked_by: null, people: [], ...more });
  const l = (id: string, created: number) => ({ id, role: "owner" as const, url: "u", created, joined: 0 });

  it("adds a live link the last read doesn't have, once, newest first", () => {
    const rows = inviteRows([v("b", 20), v("a", 10), v("undated", null)], [l("a", 10), l("new", 15)]);
    expect(rows.map((r) => r.id)).toEqual(["b", "new", "a", "undated"]);
    expect(rows[1]).toEqual({ id: "new", role: "owner", reusable: true, created: 15, expires: null, status: "active", revoked: null, by: null, revoked_by: null, people: [] });
  });

  it("shows a secret link that ran out since the read as expired", () => {
    const at = (expires: number, more = {}) => inviteRows([v("a", 1, { expires, ...more })], [], 100)[0].status;
    expect([at(100), at(101), at(50, { status: "revoked" }), at(50, { status: "used", reusable: false })]).toEqual(["expired", "active", "revoked", "used"]);
  });

  it("tells no one joined from couldn't check", () => {
    expect(joinedNote({ joined: 0 }, 0, false)).toBe("");
    expect(joinedNote({ joined: null }, 0, false)).toBe("Couldn't check who joined.");
    expect(joinedNote({ joined: 0 }, 0, true)).toBe("Couldn't check who joined.");
    expect(joinedNote({ joined: 2 }, 2, false)).toBe("");
    expect(joinedNote({ joined: 2 }, 0, false)).toBe("2 joined");
    expect(joinedNote({ joined: 3 }, 1, false)).toBe("2 more joined");
    expect(joinedNote(undefined, 0, true)).toBe("");
  });
});

it("says what to do with a copied link, and when it stops", () => {
  const now = new Date(2026, 11, 14, 12).getTime();
  expect(copiedNext({ role: "owner", expires: null }, now)).toMatch(/joins as Admin\. It works until you revoke it\.$/);
  expect(copiedNext({ role: "viewer", expires: now + 7 * 86_400_000 }, now)).toMatch(/joins as Viewer\. It stops working Dec 21\.$/);
  expect([lastsWords(null), lastsWords(3_600_000)]).toEqual(["never expire", "last 1 hour"]);
});
