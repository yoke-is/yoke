// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), state: { role: "guest", joined: null as unknown, status: new Map(), relayUp: true } }));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const { guestFacts } = await import("./guest");
const { ownerPeople } = await import("./guestOwner");

const view = (over: object) => ({ room: "r", member: "m1", name: "Sam", connected: true, host_online: true, admitted: true, access: "collaborator", removed: false, problem: null, omitted_beads: 0, outbox: [], ...over });
const project = { id: "r", name: "Yoke" } as never;
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("an Owner guest's people", () => {
  it("shows only to an admitted Owner still in the room", () => {
    for (const [over, shown] of [
      [{ access: "owner" }, true],
      [{ access: "collaborator" }, false],
      [{ access: "viewer" }, false],
      [{ access: "owner", admitted: false }, false],
      [{ access: "owner", removed: true }, false],
    ] as const) {
      app.state.joined = view(over);
      expect(guestFacts(project).textContent?.includes("Copy invite link"), JSON.stringify(over)).toBe(shown);
    }
  });

  it("copies the link the host's app made for the picked role, naming the project", async () => {
    const writeText = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    app.call.mockResolvedValueOnce("https://relay/join/r#k=K&i=I&n=Yoke");
    const el = ownerPeople("Yoke", "m1");
    const pick = el.querySelector("select")!;
    pick.value = "viewer";
    pick.dispatchEvent(new Event("change"));
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Copy invite link")!.click();
    await settle();
    expect(app.call).toHaveBeenCalledWith("guest_invite", { name: "Yoke", role: "viewer" });
    expect(writeText).toHaveBeenCalledWith("https://relay/join/r#k=K&i=I&n=Yoke");
    expect(ownerPeople("Yoke", "m1").textContent).toContain("They join as Viewer");
  });

  it("lists others as the host's app answers, with Admit for those waiting, and says why an ask failed", async () => {
    app.call.mockResolvedValueOnce([
      { id: "m1", name: "Sam", admitted: true, role: "owner" },
      { id: "m2", name: "Kim", admitted: false, role: "viewer" },
    ]);
    [...ownerPeople("Yoke", "m1").querySelectorAll("button")].find((b) => b.textContent === "See who's here")!.click();
    await settle();
    expect(app.call).toHaveBeenLastCalledWith("guest_members", { act: "list" });
    let el = ownerPeople("Yoke", "m1");
    expect(el.textContent).not.toContain("Sam ·");
    expect(el.textContent).toContain("Kim · Viewer · waiting");
    app.call.mockRejectedValueOnce({ kind: "failed", message: "The host's Yoke didn't answer. It has to be open and online for this; try again." });
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Admit Kim")!.click();
    await settle();
    expect(app.call).toHaveBeenLastCalledWith("guest_members", { act: "admit", member: "m2" });
    el = ownerPeople("Yoke", "m1");
    expect(el.textContent).toContain("didn't answer");
    expect(el.textContent).toContain("Kim · Viewer · waiting");
  });

  it("removes someone only on a second click", async () => {
    const click = (el: HTMLElement, text: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === text)!.click();
    app.call.mockResolvedValueOnce([
      { id: "m1", name: "Sam", admitted: true, role: "owner" },
      { id: "m2", name: "Kim", admitted: false, role: "viewer" },
    ]);
    click(ownerPeople("Yoke", "m1"), ownerPeople("Yoke", "m1").textContent?.includes("Check again") ? "Check again" : "See who's here");
    await settle();
    app.call.mockClear();
    click(ownerPeople("Yoke", "m1"), "Remove…");
    let el = ownerPeople("Yoke", "m1");
    expect(el.textContent).toContain("Remove Kim? They'd need a new invite to come back.");
    expect(app.call).not.toHaveBeenCalled();
    click(el, "Keep");
    el = ownerPeople("Yoke", "m1");
    expect(el.textContent).not.toContain("Remove Kim?");
    click(el, "Remove…");
    app.call.mockResolvedValueOnce([{ id: "m1", name: "Sam", admitted: true, role: "owner" }]);
    click(ownerPeople("Yoke", "m1"), "Remove Kim");
    await settle();
    expect(app.call).toHaveBeenCalledWith("guest_members", { act: "remove", member: "m2" });
    expect(ownerPeople("Yoke", "m1").textContent).not.toContain("Kim");
  });
});
