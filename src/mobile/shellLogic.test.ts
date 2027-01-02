import { describe, expect, it } from "vitest";
import { emptyState, linkLine, TABS } from "./shellLogic";
import type { Mirror } from "./controlLogic";

describe("the phone shell", () => {
  it("has Projects, Inbox and Settings tabs, in that order", () => {
    expect(TABS.map((t) => t.label)).toEqual(["Projects", "Inbox", "Settings"]);
  });

  it("asks to pair before anything else", () => {
    const e = emptyState("projects", { kind: "unpaired" })!;
    expect(e.title).toBe("Pair with your Mac");
    expect(e.body).toContain("Pair iPhone");
    expect(emptyState("waiting", { kind: "unpaired" })).toEqual(e);
    expect(linkLine({ kind: "unpaired" })).toBe("Not paired");
  });

  it("asks for a sign-in when paired but signed out", () => {
    const link = { kind: "signed_out", mac: "Dan’s MacBook" } as const;
    expect(linkLine(link)).toBe("Signed out, paired with Dan’s MacBook");
    const e = emptyState("projects", link)!;
    expect(e.title).toBe("Log in to reach Dan’s MacBook");
    expect(e.body).toBe("To connect this phone to Dan’s MacBook, log in from Settings with the same Yoke account as on that Mac. The Mac shows the account's email address in its Settings, under Your phone.");
    expect(emptyState("waiting", link)).toEqual(e);
  });

  it("tells an account the relay no longer knows apart from someone else's", () => {
    const link = { kind: "removed", mac: "imac" } as const;
    expect(linkLine(link)).toBe("Can't reach imac");
    const e = emptyState("projects", link)!;
    expect(e.title).toBe("This account can't reach imac");
    expect(e.body).toContain("Ask the Mac's owner to add you back");
    expect(e.title).not.toBe(emptyState("projects", { kind: "mismatch", mac: "imac" })!.title);
  });

  it("says when the Mac unpaired this phone, and what to do", () => {
    const link = { kind: "retired", mac: "imac" } as const;
    expect(linkLine(link)).toBe("Unpaired by imac");
    expect(emptyState("projects", link)).toEqual({
      title: "imac unpaired this phone",
      body: "In Settings, unpair, then scan the new code on your Mac.",
    });
  });

  it("says when the Mac's owner deleted this phone's pairing, and what to do", () => {
    const link = { kind: "deleted", mac: "imac" } as const;
    expect(linkLine(link)).toBe("Pairing deleted on imac");
    expect(emptyState("projects", link)).toEqual({
      title: "imac's pairing was deleted",
      body: "This phone's pairing with the Mac was deleted, so it won't reconnect. In Settings, unpair, then pair again from Yoke on your Mac.",
    });
  });

  it("names the Mac once paired", () => {
    expect(linkLine({ kind: "connected", mac: "Dan's MacBook" })).toBe("Connected to Dan's MacBook");
    expect(linkLine({ kind: "offline", mac: "imac" })).toBe("Not connected to imac");
    // Connected, but nothing the Mac sends is shown yet: no claim that there is nothing.
    expect(emptyState("waiting", { kind: "connected", mac: "imac" })).toEqual({
      title: "Waiting for the Mac's Inbox",
      body: "Update Yoke on the Mac if its Inbox doesn't appear here. The phone can't read a complete Inbox from older versions.",
    });
    expect(emptyState("projects", { kind: "connected", mac: "imac" })!.body).toBe("Its projects will show here.");
  });

  it("fills a tab with what the Mac said, and says so plainly when it said there is nothing", () => {
    const connected = { kind: "connected", mac: "imac" } as const;
    const mirror = (projects: Mirror["projects"], asks: Mirror["asks"] = []): Mirror => ({
      version: 1,
      projects,
      boards: {},
      threads: {},
      asks,
      inbox: asks.map((a) => ({ id: a.id, revision: "r1", project: a.project, section: "Needs you", title: a.question, body: a.question, actions: [] })),
    });
    const one = [{ id: "p1", name: "yoke", agents: [] }];
    expect(emptyState("projects", connected, mirror(one))).toBeNull();
    expect(emptyState("projects", connected, mirror([]))!.title).toBe("No projects on imac");
    expect(emptyState("waiting", connected, mirror(one))!.title).toBe("Nothing needs you right now.");
    expect(emptyState("waiting", connected, mirror(one, [{ id: "a1", project: "p1", question: "Run it?" }]))).toBeNull();
    // Before the roster arrives nothing is claimed either way.
    expect(emptyState("waiting", connected, { ...mirror(null), inbox: null })!.title).toBe("Waiting for the Mac's Inbox");
  });

  it("doesn't call the phone connected while the Mac itself isn't there", () => {
    const away = { kind: "away", mac: "imac" } as const;
    expect(linkLine(away)).toBe("imac isn't answering");
    expect(emptyState("projects", away)!.title).toBe("imac isn't answering");
    // What it said last stays readable under that line.
    const said: Mirror = { version: 2, projects: [{ id: "p1", name: "yoke", agents: [] }], boards: {}, threads: {}, asks: [] };
    expect(emptyState("projects", away, said)).toBeNull();
    expect(emptyState("waiting", away, said)!.title).toBe("imac isn't answering");
  });

  it("says plainly when the phone is signed in with a different account, and what to do", () => {
    const e = emptyState("projects", { kind: "mismatch", mac: "imac" })!;
    expect(e.title).toBe("Signed in with a different account");
    expect(e.body).toBe("This phone is signed in with a different Yoke account from the one imac uses. In Settings, sign out, then log in with the account the Mac shows in its Settings, under Your phone. If it shows none, sign in on the Mac. If it still shows none, unpair all phones there and pair again.");
    expect(linkLine({ kind: "mismatch", mac: "imac" })).toBe("Signed in with a different account");
  });

  it("says when it is connecting and when it can't reach the Mac", () => {
    expect(linkLine({ kind: "connecting", mac: "imac" })).toBe("Connecting to imac");
    expect(emptyState("projects", { kind: "connecting", mac: "imac" })!.title).toBe("Connecting to imac…");
    expect(emptyState("waiting", { kind: "offline", mac: "imac" })!.title).toBe("Can't reach imac");
  });

  it("has no empty state for Settings", () => {
    expect(emptyState("settings", { kind: "unpaired" })).toBeNull();
  });
});

it("explains incompatible pairing versions instead of claiming connectivity or empty projects", () => {
  const link = { kind: "incompatible", mac: "imac" } as const;
  expect(linkLine(link)).toBe("Update Yoke to connect to imac");
  expect(emptyState("projects", link)).toEqual({ title: "Update Yoke on both devices", body: "This pairing uses a different message version. Update Yoke on this phone and imac, then reconnect." });
});
