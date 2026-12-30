import { expect, it } from "vitest";
import { moveQuestion, moveRefusal, moveRow } from "./serverMoveLogic";

it("shows nothing before the server has said who made the project, or when it can't move", () => {
  expect(moveRow(undefined)).toBeNull();
  expect(moveRow({ state: "hidden" })).toBeNull();
});

it("offers the move only when it can be made", () => {
  expect(moveRow({ state: "ready", people: 0 })?.button).toBe("Move to a project server");
  expect(moveRow({ state: "unfinished", people: 0 })?.button).toBe("Finish the move");
  expect(moveRow({ state: "share_first" })?.button).toBeUndefined();
  expect(moveRow({ state: "live_server_first" })?.button).toBeUndefined();
  const moved = moveRow({ state: "moved", by: "Ada", at: Date.UTC(2026, 11, 20, 12) });
  expect(moved?.button).toBeUndefined();
  expect(moved?.text).toContain("Ada moved it on");
  expect(moveRow({ state: "moved", by: "drodio", at: 0 })?.text).toContain("DROdio moved it on");
});

it("names what can't be undone, and who is affected", () => {
  const alone = moveQuestion("Site", 0);
  expect(alone.title).toBe("Move Site to its project server?");
  expect(alone.detail[0]).toBe("This can't be undone. You also won't be able to stop sharing the project or remove it from Yoke.");
  const said = alone.detail.join(" ");
  for (const fact of ["plain text it can read", "every earlier version", "read-only copy", "encrypted copy of the tasks that sharing kept is deleted", "chat so far stay on this Mac", "A private channel stays private there, and can never be opened to everyone again.", "with the pictures in those comments", "Its Library, chat pictures and direct messages do too.", "Anyone who uses this Mac can read what stays here, even when you're signed out of Yoke."])
    expect(said).toContain(fact);
  expect(said).not.toContain("you let in stop");
  expect(moveQuestion("Site", 1).detail.at(-1)).toMatch(/^The person you let in stops seeing/);
  expect(moveQuestion("Site", 3).detail.at(-1)).toMatch(/^The 3 people you let in stop seeing/);
});

it("says why a project whose bd another one uses can't move, with nothing to agree to", () => {
  const why = "Blue uses the same bd as this project.";
  expect(moveRefusal("Site", { state: "ready", people: 2, refused: why })).toEqual({ title: "Site can't move to a project server yet", detail: why });
  expect(moveRefusal("Site", { state: "ready", people: 2 })).toBeNull();
  expect(moveRefusal("Site", { state: "unfinished", people: 2 })).toBeNull();
});

it("says when it can't tell whether the project moved, with nothing to press", () => {
  expect(moveRow({ state: "unreadable", why: "Yoke can't read its record." })).toEqual({ text: "Yoke can't read its record." });
});
