// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), state: { role: "guest", joined: null as unknown, status: new Map(), relayUp: true } }));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

// The panels keep their people, links, role and note in the module, so each test loads a fresh copy.
let guestFacts: typeof import("./guest").guestFacts;
let ownerLinks: typeof import("./guestOwner").ownerLinks;
let ownerPeople: typeof import("./guestOwner").ownerPeople;
beforeEach(async () => {
  vi.resetModules();
  app.call.mockReset();
  app.render.mockReset();
  Object.assign(app.state, { role: "guest", joined: null, status: new Map(), relayUp: true });
  ({ guestFacts } = await import("./guest"));
  ({ ownerLinks, ownerPeople } = await import("./guestOwner"));
});
afterEach(() => vi.unstubAllGlobals());

const view = (over: object) => ({ room: "r", member: "m1", name: "Sam", connected: true, host_online: true, admitted: true, access: "collaborator", removed: false, problem: null, omitted_beads: 0, outbox: [], ...over });
const project = { id: "r", name: "Yoke" } as never;
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("an Owner guest's people", () => {
  it("shows only to an admitted Owner still in the room", () => {
    app.state.joined = view({ access: "owner" });
    expect(guestFacts(project).textContent).toContain("See secret links");
    app.state.joined = view({ access: "collaborator" });
    expect(guestFacts(project).textContent).not.toContain("secret links");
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
    click(ownerPeople("Yoke", "m1"), "See who's here");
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

  describe("the host's secret links", () => {
    const click = (el: HTMLElement, text: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === text)!.click();
    const viewer = { id: "l1", role: "viewer", url: "https://relay/join/r#k=K&i=S&n=Yoke", created: 1, joined: null };
    const owner = { ...viewer, id: "l2", role: "owner", url: "https://relay/join/r#k=K&i=O&n=Yoke" };
    const listed = async (links: object[]) => {
      app.call.mockResolvedValueOnce(links);
      click(ownerLinks("Yoke"), "See secret links");
      await settle();
    };

    it("lists them through the host's app, one row per role, with how many joined", async () => {
      app.call.mockResolvedValueOnce([{ ...viewer, joined: 2 }]);
      click(ownerLinks("Yoke"), "See secret links");
      await settle();
      expect(app.call).toHaveBeenLastCalledWith("guest_links", { name: "Yoke" });
      const text = ownerLinks("Yoke").textContent ?? "";
      expect(text).toContain("Owner · Create Owner link");
      expect(text).toContain("Collaborator · Create Collaborator link");
      expect(text).toContain("Viewer · Copy Viewer link · Revoke Viewer link · 2 joined");
    });

    it("creates a role's link through the host's app and copies it", async () => {
      const writeText = vi.fn();
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      await listed([viewer]);
      app.call.mockResolvedValueOnce([viewer, owner]);
      click(ownerLinks("Yoke"), "Create Owner link");
      await settle();
      expect(app.call).toHaveBeenLastCalledWith("guest_link", { name: "Yoke", role: "owner" });
      expect(writeText).toHaveBeenCalledWith("https://relay/join/r#k=K&i=O&n=Yoke");
      expect(ownerLinks("Yoke").textContent).toContain("Owner link copied.");
    });

    it("revokes through the host's app, and says why when it couldn't", async () => {
      await listed([viewer, owner]);
      app.call.mockRejectedValueOnce({ kind: "failed", message: "That isn't one of this project's secret links." });
      click(ownerLinks("Yoke"), "Revoke Owner link");
      await settle();
      expect(app.call).toHaveBeenLastCalledWith("guest_link_revoke", { name: "Yoke", link: "l2" });
      let el = ownerLinks("Yoke");
      expect(el.textContent).toContain("isn't one of this project's");
      expect(el.textContent).toContain("Copy Owner link");
      expect(ownerPeople("Yoke", "m1").textContent, "the People row keeps its own note").not.toContain("isn't one of");
      app.call.mockResolvedValueOnce([viewer]);
      click(el, "Revoke Owner link");
      await settle();
      el = ownerLinks("Yoke");
      expect(el.textContent).toContain("Owner link revoked. No one else can join with it.");
      expect(el.textContent).toContain("Create Owner link");
    });
  });
});
