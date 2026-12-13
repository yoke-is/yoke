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

  it("says when it is paired but not yet connected", () => {
    expect(linkLine({ kind: "paired", mac: null })).toBe("Paired with your Mac");
    const e = emptyState("projects", { kind: "paired", mac: null })!;
    expect(e.title).toBe("Paired with your Mac");
    expect(e.body).toContain("doesn't connect");
    expect(emptyState("waiting", { kind: "paired", mac: null })).toEqual(e);
    expect(linkLine({ kind: "paired", mac: "Dan’s MacBook" })).toBe("Paired with Dan’s MacBook");
    expect(emptyState("projects", { kind: "paired", mac: "Dan’s MacBook" })!.body).toBe(
      "This version of Yoke for iPhone doesn't connect to Dan’s MacBook yet.",
    );
  });

  it("names the Mac once paired", () => {
    expect(linkLine({ kind: "connected", mac: "Dan's MacBook" })).toBe("Connected to Dan's MacBook");
    expect(linkLine({ kind: "offline", mac: "imac" })).toBe("Not connected to imac");
    expect(emptyState("waiting", { kind: "connected", mac: "imac" })!.title).toBe("Nothing is waiting on you");
    expect(emptyState("projects", { kind: "connected", mac: "imac" })!.title).toBe("No projects yet");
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
