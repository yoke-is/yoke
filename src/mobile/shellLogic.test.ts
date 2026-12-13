import { describe, expect, it } from "vitest";
import { emptyState, linkLine, TABS } from "./shellLogic";

describe("the phone shell", () => {
  it("has Projects, Waiting and Settings tabs, in that order", () => {
    expect(TABS.map((t) => t.label)).toEqual(["Projects", "Waiting", "Settings"]);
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
    expect(e.title).toBe("Sign in to reach Dan’s MacBook");
    expect(e.body).toContain("sign in as the person who paired");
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

  it("names the Mac once paired", () => {
    expect(linkLine({ kind: "connected", mac: "Dan's MacBook" })).toBe("Connected to Dan's MacBook");
    expect(linkLine({ kind: "offline", mac: "imac" })).toBe("Not connected to imac");
    // Connected, but nothing the Mac sends is shown yet: no claim that there is nothing.
    expect(emptyState("waiting", { kind: "connected", mac: "imac" })).toEqual({
      title: "Connected to imac",
      body: "What waits on you will show here.",
    });
    expect(emptyState("projects", { kind: "connected", mac: "imac" })!.body).toBe("Its projects will show here.");
  });

  it("says plainly when the phone is signed in as someone else", () => {
    const e = emptyState("projects", { kind: "mismatch", mac: "imac" })!;
    expect(e.title).toBe("Signed in as someone else");
    expect(e.body).toContain("imac");
    expect(linkLine({ kind: "mismatch", mac: "imac" })).toBe("Signed in as someone else");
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
