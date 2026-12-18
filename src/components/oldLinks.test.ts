// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

let held = [{ id: "v1", role: "viewer", created: Date.UTC(2026, 11, 2, 12) }, { id: "c1", role: "collaborator", created: null }];
let refuse: string | null = null;
const call = vi.fn(async (cmd: string, args: { link?: string } = {}) => {
  if (cmd === "room_old_links") return held;
  if (cmd === "room_old_link_revoke") {
    if (refuse) throw { kind: "failed", message: refuse };
    held = held.filter((l) => l.id !== args.link);
  }
  return null;
});
vi.mock("../app", () => ({ call, render: vi.fn() }));
vi.mock("../context", () => ({ controlContext: vi.fn(), withContext: (el: HTMLElement) => el }));

const p = { id: "p", name: "Yoke" } as never;
const settle = () => new Promise((r) => setTimeout(r));
const { oldLinks, forgetOldLinks } = await import("./oldLinks");
const rows = () => [...(oldLinks(p)?.querySelectorAll(".share-person") ?? [])].map((r) => r.textContent);
const press = (row = 0) => [...oldLinks(p)!.querySelectorAll(".share-person")][row].querySelector("button")!.click();

beforeEach(() => {
  forgetOldLinks();
  call.mockClear();
  held = [{ id: "v1", role: "viewer", created: Date.UTC(2026, 11, 2, 12) }, { id: "c1", role: "collaborator", created: null }];
  refuse = null;
});

it("lists each old secret link with Revoke, and Revoke takes it off the old room", async () => {
  expect(oldLinks(p)).toBeNull();
  await settle();
  expect(rows()).toEqual([expect.stringMatching(/^Viewer linkmade Dec 2, 2026Revoke$/), "Collaborator linkRevoke"]);
  press();
  await settle();
  await settle();
  expect(call).toHaveBeenCalledWith("room_old_link_revoke", { id: "p", link: "v1" });
  expect(rows()).toEqual(["Collaborator linkRevoke"]);
  expect(oldLinks(p)!.textContent).toContain("Revoked the old Viewer link.");
});

it("says why a revoke failed and lists what the old room still holds", async () => {
  oldLinks(p);
  await settle();
  refuse = "The relay couldn't be reached.";
  press();
  await settle();
  await settle();
  expect(rows()).toHaveLength(2);
  expect(oldLinks(p)!.textContent).toContain("The relay couldn't be reached.");
});

it("shows nothing once no old link is left", async () => {
  held = [];
  oldLinks(p);
  await settle();
  expect(oldLinks(p)).toBeNull();
});

it("keeps the list and the revoke's error when reading it again also fails", async () => {
  oldLinks(p);
  await settle();
  refuse = "The relay couldn't be reached.";
  call.mockImplementationOnce(async () => { throw { kind: "failed", message: refuse }; });
  call.mockImplementationOnce(async () => { throw { kind: "failed", message: "read failed" }; });
  press();
  expect(rows()).toHaveLength(2);
  await settle();
  await settle();
  expect(rows()).toHaveLength(2);
  expect(oldLinks(p)!.textContent).toContain("The relay couldn't be reached.");
  expect(oldLinks(p)!.textContent).not.toContain("read failed");
});
