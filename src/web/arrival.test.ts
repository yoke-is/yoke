import { describe, expect, it } from "vitest";
import { opensInvite, siteSignIn, startsOnArrival, staySignedOut } from "./arrival";

function store() {
  const kept = new Map<string, string>();
  return { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
}
const tab = (cookie: string, local = store()) => ({ path: "/", sharedItem: false, cookie, issuer: "https://clerk.yoke.is", host: "app.yoke.is", session: store(), local: () => local });

describe("arriving from yoke.is", () => {
  it("reads the time of the last sign-in from Clerk's cookie, plain or suffixed", () => {
    expect(siteSignIn("")).toBe(0);
    expect(siteSignIn("a=1; __client_uat=0; __client_uat_3Yjd6sZs=0")).toBe(0);
    expect(siteSignIn("__client_uat_3Yjd6sZs=1797500000; a=1")).toBe(1797500000);
    expect(siteSignIn("x__client_uat=5; __client_uat=abc; __client_uats=7")).toBe(0);
  });
  it("starts once per tab, and only for someone signed in there", () => {
    const t = tab("__client_uat=10");
    expect([startsOnArrival(t), startsOnArrival(t)]).toEqual([true, false]);
    expect(startsOnArrival(tab("__client_uat=0"))).toBe(false);
    expect(startsOnArrival(tab(""))).toBe(false);
  });
  it("leaves the callback, invites, shared items and a signed-in tab alone", () => {
    const signedIn = tab("__client_uat=10");
    signedIn.session.setItem("yoke.refresh", "token");
    for (const t of [
      { ...tab("__client_uat=10"), path: "/oauth/callback" },
      { ...tab("__client_uat=10"), path: `/join/${"a".repeat(32)}` },
      { ...tab("__client_uat=10"), sharedItem: true },
      signedIn,
    ]) {
      expect(startsOnArrival(t)).toBe(false);
      expect(t.session.getItem("yoke.web.arrived")).toBeNull();
    }
  });
  it("ignores the cookie when the issuer is on another site", () => {
    const t = tab("__client_uat=10");
    expect(startsOnArrival({ ...t, issuer: "https://accepted-rattler-8017.clerk.accounts.dev" })).toBe(false);
    expect(startsOnArrival({ ...t, host: "app.yoke.is.evil.example" })).toBe(false);
  });
  it("stays signed out in new tabs until someone signs in on yoke.is again", () => {
    const local = store();
    const t = tab("__client_uat=10", local);
    staySignedOut(t, true);
    expect(startsOnArrival(t)).toBe(false);
    expect(startsOnArrival(tab("__client_uat=10", local))).toBe(false);
    expect(startsOnArrival(tab("__client_uat=11", local))).toBe(true);
  });
  it("a sign-out from another tab holds this tab only", () => {
    const local = store();
    const t = tab("__client_uat=10", local);
    staySignedOut(t, false);
    expect(startsOnArrival(t)).toBe(false);
    expect(startsOnArrival(tab("__client_uat=10", local))).toBe(true);
  });
  it("works with local storage blocked", () => {
    const blocked = () => { throw new Error("blocked"); };
    expect(() => staySignedOut({ ...tab("__client_uat=10"), local: blocked }, true)).not.toThrow();
    expect(startsOnArrival({ ...tab("__client_uat=10"), local: blocked })).toBe(true);
  });
});

describe("opening an invite's address", () => {
  const link = "https://app.yoke.is/join/x#k=1&i=2";
  const opens = (person: () => unknown, readable = true) => {
    const asked: string[] = [];
    return opensInvite(async (cmd) => {
      asked.push(cmd);
      if (cmd === "auth_person") return person();
      if (!readable) throw new Error("not an invite");
    }, link).then((step) => [step, asked]);
  };
  it("joins at once when signed in, and signs in first otherwise", async () => {
    expect(await opens(() => ({ user_id: "u" }))).toEqual(["join", ["auth_person"]]);
    expect(await opens(() => null)).toEqual(["sign-in", ["auth_person", "web_prepare_invite"]]);
  });
  it("lets the join say what is wrong with a link, or that the server can't be reached", async () => {
    expect(await opens(() => null, false)).toEqual(["join", ["auth_person", "web_prepare_invite"]]);
    expect(await opens(() => { throw new Error("offline"); })).toEqual(["join", ["auth_person"]]);
  });
});
