// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), state: { role: "guest", joined: [] as unknown[], status: new Map(), relayUp: true } }));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
const platform = vi.hoisted(() => ({ browser: false }));
vi.mock("./platform", () => ({ get browserGuest() { return platform.browser; } }));

// The panels keep their people, links, role and note in the module, so each test loads a fresh copy.
let guestFacts: typeof import("./guest").guestFacts;
let ownerLinks: typeof import("./guestOwner").ownerLinks;
let ownerPeople: typeof import("./guestOwner").ownerPeople;
beforeEach(async () => {
  vi.resetModules();
  platform.browser = false;
  app.call.mockReset();
  app.render.mockReset();
  Object.assign(app.state, { role: "guest", joined: [], status: new Map(), relayUp: true });
  ({ guestFacts } = await import("./guest"));
  ({ ownerLinks, ownerPeople } = await import("./guestOwner"));
});
afterEach(() => vi.unstubAllGlobals());

const view = (over: object) => ({ room: "r", member: "m1", name: "Sam", connected: true, host_online: true, admitted: true, access: "collaborator", removed: false, problem: null, omitted_beads: 0, outbox: [], ...over });
const project = { id: "r", name: "Yoke" } as never;
const settle = () => new Promise((r) => setTimeout(r, 0));
const yoke = { room: "r", name: "Yoke" };

/** A clipboard that, like WebKit's, refuses any write that starts after the click's own turn. */
function strictClipboard() {
  let inClick = false;
  const copied: string[] = [];
  const refuse = () => Promise.reject(new DOMException("The request is not allowed", "NotAllowedError"));
  class ClipboardItem {
    constructor(readonly items: Record<string, Promise<Blob>>) {}
  }
  vi.stubGlobal("ClipboardItem", ClipboardItem);
  vi.stubGlobal("navigator", {
    clipboard: {
      writeText: (t: string) => (inClick ? (copied.push(t), Promise.resolve()) : refuse()),
      write: (items: ClipboardItem[]) => (inClick ? Promise.resolve(items[0].items["text/plain"]).then((b) => b.text()).then((t) => void copied.push(t)) : refuse()),
    },
  });
  const click = (el: HTMLElement, text: string, allowed = true) => {
    inClick = allowed;
    try {
      [...el.querySelectorAll("button")].find((b) => b.textContent === text)!.click();
    } finally {
      inClick = false;
    }
  };
  return { copied, click };
}

describe("an Owner guest's people", () => {
  it("shows only to an admitted Owner still in the room", () => {
    app.state.joined = [view({ access: "owner" })];
    expect(guestFacts(project).textContent).toContain("See secret links");
    app.state.joined = [view({ access: "collaborator" })];
    expect(guestFacts(project).textContent).not.toContain("secret links");
    for (const [over, shown] of [
      [{ access: "owner" }, true],
      [{ access: "collaborator" }, false],
      [{ access: "viewer" }, false],
      [{ access: "owner", admitted: false }, false],
      [{ access: "owner", removed: true }, false],
    ] as const) {
      app.state.joined = [view(over)];
      expect(guestFacts(project).textContent?.includes("Copy invite link"), JSON.stringify(over)).toBe(shown);
    }
  });

  it("lets an admitted browser Owner see the people without membership controls", async () => {
    platform.browser = true;
    app.state.joined = [view({ access: "owner", host: { name: "Marlow", photo: "https://img.clerk.com/host" } })];
    app.call.mockResolvedValueOnce([
      { id: "m1", name: "Sam", admitted: true, role: "owner" },
      { id: "m2", name: "Kim", admitted: false, role: "viewer", photo: "https://img.clerk.com/kim" },
    ]);
    const buttons = () => [...guestFacts(project).querySelectorAll("button")];
    expect(buttons().map(b => b.textContent)).toEqual(["See who's here", "See jobs", "Leave project…"]);
    buttons()[0].click();
    await settle();
    expect(app.call.mock.calls.filter(([cmd]) => cmd === "guest_members")).toEqual([["guest_members", { id: "r", act: "list" }]]);
    const roster = guestFacts(project);
    expect(roster.textContent).toContain("Marlow · Owner · runs this project");
    expect(roster.textContent).toContain("Kim · Viewer · waiting");
    expect(buttons().map(b => b.textContent)).toEqual(["Check again", "See jobs", "Leave project…"]);
    expect(roster.querySelector("select")).toBeNull();

    for (const person of [{ access: "viewer" }, { access: "collaborator" }, { access: "owner", admitted: false }, { access: "owner", removed: true }, { access: "owner", connected: false }]) {
      app.state.joined = [view(person)];
      expect(buttons().map(b => b.textContent)).toEqual(["See jobs", "Leave project…"]);
      expect(guestFacts(project).textContent).not.toContain("Kim");
    }
    app.state.joined = [view({ access: "owner", member: "m3" })];
    expect(buttons().map(b => b.textContent)).toEqual(["See who's here", "See jobs", "Leave project…"]);
    expect(guestFacts(project).textContent).not.toContain("Kim");
  });

  it("lists the host first, by the name and photo they share, once the people are asked for", async () => {
    const at = "https://img.clerk.com/dan";
    app.call.mockImplementation(async (cmd: string) => (cmd === "guest_members" ? [{ id: "m1", name: "Sam", admitted: true, role: "owner" }, { id: "m2", name: "Kim", admitted: true, role: "viewer" }] : cmd === "person_photo" ? "data:image/png;base64,ZGFu" : null));
    app.state.joined = [view({ access: "owner", host: { name: "Marlow", photo: at } })];
    const people = () => [...ownerPeople(yoke, "m1").children].filter((row) => row.querySelector(".member-avatar"));
    expect(people()).toHaveLength(0);
    [...ownerPeople(yoke, "m1").querySelectorAll("button")].find((b) => b.textContent === "See who's here")!.click();
    await settle();
    people();
    await settle();
    const [host, kim] = people();
    expect(host.textContent).toContain("Marlow · Owner · runs this project");
    expect(host.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,ZGFu");
    expect(app.call).toHaveBeenCalledWith("person_photo", { photo: at });
    // The host can't be removed or let in: only guests have buttons.
    expect(host.querySelector("button")).toBeNull();
    expect(kim.textContent).toContain("Kim · Viewer");
    // An older Yoke doesn't say who its host is.
    app.state.joined = [view({ access: "owner", host: null })];
    expect(people().map((row) => row.textContent)).toEqual([expect.stringContaining("Kim")]);
  });

  it("calls you by the name in your profile now, not the one you joined under", async () => {
    const { loadPerson } = await import("./signin");
    app.state.joined = [view({ member: "user_1", name: "drodio" })];
    expect(guestFacts(project).textContent).toContain("YouDROdio · Collaborator");
    app.state.joined = [view({ member: "user_1", name: "marlow" })];
    expect(guestFacts(project).textContent).toContain("Youmarlow · Collaborator");
    app.call.mockImplementation(async (cmd: string) => (cmd === "auth_person" ? { user_id: "user_1", name: "Marlow", email: "", org: null, org_name: null } : null));
    await loadPerson();
    expect(guestFacts(project).textContent).toContain("YouMarlow · Collaborator");
    // Someone else is signed in on this Mac now: this room was still joined as the one before.
    app.state.joined = [view({ member: "user_2", name: "Sam" })];
    expect(guestFacts(project).textContent).toContain("YouSam · Collaborator");
  });

  it("copies the link the host's app made for the picked role, naming the project", async () => {
    const writeText = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    app.call.mockResolvedValueOnce("https://relay/join/r#k=K&i=I&n=Yoke");
    const el = ownerPeople(yoke, "m1");
    const pick = el.querySelector("select")!;
    pick.value = "viewer";
    pick.dispatchEvent(new Event("change"));
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Copy invite link")!.click();
    await settle();
    expect(app.call).toHaveBeenCalledWith("guest_invite", { id: "r", name: "Yoke", role: "viewer" });
    expect(writeText).toHaveBeenCalledWith("https://relay/join/r#k=K&i=I&n=Yoke");
    expect(ownerPeople(yoke, "m1").textContent).toContain("They join as Viewer");
  });

  it("lists others as the host's app answers, with Admit for those waiting, and says why an ask failed", async () => {
    app.call.mockResolvedValueOnce([
      { id: "m1", name: "Sam", admitted: true, role: "owner" },
      { id: "m2", name: "Kim", admitted: false, role: "viewer", photo: "https://img.clerk.com/kim" },
    ]);
    [...ownerPeople(yoke, "m1").querySelectorAll("button")].find((b) => b.textContent === "See who's here")!.click();
    await settle();
    expect(app.call).toHaveBeenLastCalledWith("guest_members", { id: "r", act: "list" });
    app.call.mockResolvedValueOnce("data:kim");
    let el = ownerPeople(yoke, "m1");
    expect(app.call).toHaveBeenLastCalledWith("person_photo", { photo: "https://img.clerk.com/kim" });
    await settle();
    el = ownerPeople(yoke, "m1");
    expect(el.querySelector(".member-avatar img")!.getAttribute("src")).toBe("data:kim");
    expect(el.textContent).not.toContain("Sam ·");
    expect(el.textContent).toContain("Kim · Viewer · waiting");
    app.call.mockRejectedValueOnce({ kind: "failed", message: "The owner's Yoke didn't answer. It has to be open and online for this; try again." });
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Admit Kim")!.click();
    await settle();
    expect(app.call).toHaveBeenLastCalledWith("guest_members", { id: "r", act: "admit", member: "m2" });
    el = ownerPeople(yoke, "m1");
    expect(el.textContent).toContain("didn't answer");
    expect(el.textContent).toContain("Kim · Viewer · waiting");
  });

  it("removes someone only on a second click", async () => {
    const click = (el: HTMLElement, text: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === text)!.click();
    app.call.mockResolvedValueOnce([
      { id: "m1", name: "Sam", admitted: true, role: "owner" },
      { id: "m2", name: "Kim", admitted: false, role: "viewer" },
    ]);
    click(ownerPeople(yoke, "m1"), "See who's here");
    await settle();
    app.call.mockClear();
    click(ownerPeople(yoke, "m1"), "Remove…");
    let el = ownerPeople(yoke, "m1");
    expect(el.textContent).toContain("Remove Kim? A live secret link to this project would let them back in.");
    expect(app.call).not.toHaveBeenCalled();
    click(el, "Keep");
    el = ownerPeople(yoke, "m1");
    expect(el.textContent).not.toContain("Remove Kim?");
    click(el, "Remove…");
    app.call.mockResolvedValueOnce([{ id: "m1", name: "Sam", admitted: true, role: "owner" }]);
    click(ownerPeople(yoke, "m1"), "Remove Kim");
    await settle();
    expect(app.call).toHaveBeenCalledWith("guest_members", { id: "r", act: "remove", member: "m2" });
    expect(ownerPeople(yoke, "m1").textContent).not.toContain("Kim");
  });

  describe("the host's secret links", () => {
    const click = (el: HTMLElement, text: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === text)!.click();
    const viewer = { id: "l1", role: "viewer", url: "https://relay/join/r#k=K&i=S&n=Yoke", created: 1, joined: null };
    const owner = { ...viewer, id: "l2", role: "owner", url: "https://relay/join/r#k=K&i=O&n=Yoke" };
    const listed = async (links: object[]) => {
      app.call.mockResolvedValueOnce(links);
      click(ownerLinks(yoke), "See secret links");
      await settle();
    };

    it("lists them through the host's app, one row per role, with how many joined", async () => {
      app.call.mockResolvedValueOnce([{ ...viewer, joined: 2 }]);
      click(ownerLinks(yoke), "See secret links");
      await settle();
      expect(app.call).toHaveBeenLastCalledWith("guest_links", { id: "r", name: "Yoke" });
      const text = ownerLinks(yoke).textContent ?? "";
      expect(text).toContain("Admin · Create Admin link");
      expect(text).toContain("Collaborator · Create Collaborator link");
      expect(text).toContain("Viewer · Copy Viewer link · Revoke Viewer link · Never expires · 2 joined");
    });

    it("creates a role's link through the host's app and copies it", async () => {
      const writeText = vi.fn();
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      await listed([viewer]);
      app.call.mockResolvedValueOnce([viewer, owner]);
      click(ownerLinks(yoke), "Create Admin link");
      await settle();
      expect(app.call).toHaveBeenLastCalledWith("guest_link", { id: "r", name: "Yoke", role: "owner", lasts: null });
      expect(writeText).toHaveBeenCalledWith("https://relay/join/r#k=K&i=O&n=Yoke");
      expect(ownerLinks(yoke).textContent).toContain("Admin link copied.");
    });

    it("counts a link made for it, and not one that was there already", async () => {
      vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn() } });
      const count = vi.fn();
      (await import("./called")).onUsed(count);
      await listed([]);
      // Someone else made it since.
      app.call.mockResolvedValueOnce([{ ...owner, joined: null, created: Date.now() - 3_600_000 }]);
      click(ownerLinks(yoke), "Create Admin link");
      await settle();
      expect(count).not.toHaveBeenCalled();
      app.call.mockResolvedValueOnce([owner, { ...viewer, joined: null, created: Date.now() }]);
      click(ownerLinks(yoke), "Create Viewer link");
      await settle();
      expect(count.mock.calls).toEqual([["person_invited"]]);
    });

    it("revokes through the host's app, and says why when it couldn't", async () => {
      await listed([viewer, owner]);
      app.call.mockRejectedValueOnce({ kind: "failed", message: "That isn't one of this project's secret links." });
      click(ownerLinks(yoke), "Revoke Admin link");
      await settle();
      expect(app.call).toHaveBeenLastCalledWith("guest_link_revoke", { id: "r", name: "Yoke", link: "l2" });
      let el = ownerLinks(yoke);
      expect(el.textContent).toContain("isn't one of this project's");
      expect(el.textContent).toContain("Copy Admin link");
      expect(ownerPeople(yoke, "m1").textContent, "the People row keeps its own note").not.toContain("isn't one of");
      app.call.mockResolvedValueOnce([viewer]);
      click(el, "Revoke Admin link");
      await settle();
      el = ownerLinks(yoke);
      expect(el.textContent).toContain("Admin link revoked. No one else can join with it.");
      expect(el.textContent).toContain("Create Admin link");
    });
  });

  it("keeps each project's people and links to that project, for an Owner guest in two", async () => {
    const writeText = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const click = (el: HTMLElement, text: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === text)!.click();
    const ours = { room: "a", name: "Alpha" };
    const theirs = { room: "b", name: "Beta" };
    const alphaOwner = { id: "la", role: "owner", url: "https://relay/join/a#k=A&i=SA&n=Alpha", created: 1, joined: 0 };
    app.call.mockResolvedValueOnce([alphaOwner]);
    click(ownerLinks(ours), "See secret links");
    await settle();
    app.call.mockResolvedValueOnce([{ id: "m9", name: "Ana", admitted: false, role: "viewer" }]);
    click(ownerPeople(ours, "m1"), "See who's here");
    await settle();
    // In Beta, nothing Alpha's host answered shows, and no Copy can hand out Alpha's link.
    app.state.joined = [view({ room: "b", access: "owner" })];
    const facts = guestFacts({ id: "b", name: "Beta" } as never);
    expect(facts.textContent).toContain("See secret links");
    expect(facts.textContent).toContain("See who's here");
    expect(facts.textContent).not.toContain("Copy Admin link");
    expect(facts.textContent).not.toContain("Ana");
    // An answer for Alpha that comes while Beta shows lands in Alpha's, not Beta's.
    let answer!: (v: unknown) => void;
    app.call.mockReturnValueOnce(new Promise((r) => (answer = r)));
    click(ownerLinks(ours), "Check again");
    expect(ownerLinks(theirs).textContent).not.toContain("Asking the project owner's Yoke");
    answer([{ ...alphaOwner, joined: 3 }]);
    await settle();
    expect(ownerLinks(theirs).textContent).not.toContain("Copy Admin link");
    expect(ownerLinks(ours).textContent).toContain("3 joined");
    click(ownerLinks(ours), "Copy Admin link");
    await settle();
    expect(writeText).toHaveBeenLastCalledWith(alphaOwner.url);
  });
});

describe("copying in the app's webview, which allows a write only within the click", () => {
  it("copies the invite link the host's app makes after the click", async () => {
    const { copied, click } = strictClipboard();
    app.call.mockResolvedValueOnce("https://relay/join/r#k=K&i=I&n=Yoke");
    click(ownerPeople(yoke, "m1"), "Copy invite link");
    await settle();
    expect(copied).toEqual(["https://relay/join/r#k=K&i=I&n=Yoke"]);
    expect(ownerPeople(yoke, "m1").textContent).toContain("Invite link copied.");
  });

  it("copies a new secret link the host's app makes after the click", async () => {
    const { copied, click } = strictClipboard();
    const owner = { id: "l2", role: "owner", url: "https://relay/join/r#k=K&i=O&n=Yoke", created: 2, joined: 0 };
    app.call.mockResolvedValueOnce([]);
    click(ownerLinks(yoke), "See secret links");
    await settle();
    app.call.mockResolvedValueOnce([owner]);
    click(ownerLinks(yoke), "Create Admin link");
    await settle();
    expect(copied).toEqual([owner.url]);
    expect(ownerLinks(yoke).textContent).toContain("Admin link copied.");
  });

  it("says what the host's app answered when it couldn't make the link, not that the clipboard failed", async () => {
    const { copied, click } = strictClipboard();
    app.call.mockRejectedValueOnce({ kind: "failed", message: "The owner's Yoke didn't answer. It has to be open and online for this; try again." });
    click(ownerPeople(yoke, "m1"), "Copy invite link");
    await settle();
    expect(copied).toEqual([]);
    expect(ownerPeople(yoke, "m1").textContent).toContain("didn't answer");
    app.call.mockResolvedValueOnce([]);
    click(ownerLinks(yoke), "See secret links");
    await settle();
    app.call.mockResolvedValueOnce([]);
    click(ownerLinks(yoke), "Create Admin link");
    await settle();
    expect(copied).toEqual([]);
    expect(ownerLinks(yoke).textContent).toContain("didn't make the link");
  });

  it("says plainly when the clipboard refused, rather than the browser's error", async () => {
    const { copied, click } = strictClipboard();
    app.call.mockResolvedValueOnce("https://relay/join/r#k=K&i=I&n=Yoke");
    click(ownerPeople(yoke, "m1"), "Copy invite link", false);
    await settle();
    expect(copied).toEqual([]);
    const text = ownerPeople(yoke, "m1").textContent;
    expect(text).toContain("Couldn't copy the invite link.");
    expect(text).not.toContain("not allowed");
  });

  it("keeps a refused one-time invite link in the note, at the end, so it isn't lost", async () => {
    const { click } = strictClipboard();
    app.call.mockResolvedValueOnce("https://relay/join/r#k=K&i=I&n=Yoke");
    click(ownerPeople(yoke, "m1"), "Copy invite link", false);
    await settle();
    expect(ownerPeople(yoke, "m1").textContent?.trim()).toMatch(/Couldn't copy the invite link[^]*https:\/\/relay\/join\/r#k=K&i=I&n=Yoke$/);
  });

  it("says plainly when Copy link is refused, or there's no clipboard at all", async () => {
    const { click } = strictClipboard();
    const viewer = { id: "l1", role: "viewer", url: "https://relay/join/r#k=K&i=V&n=Yoke", created: 1, joined: 0 };
    app.call.mockResolvedValueOnce([viewer]);
    click(ownerLinks(yoke), "See secret links");
    await settle();
    click(ownerLinks(yoke), "Copy Viewer link", false);
    await settle();
    expect(ownerLinks(yoke).textContent).toContain("Couldn't copy the link. Try again.");
    vi.stubGlobal("navigator", {});
    click(ownerLinks(yoke), "Copy Viewer link");
    await settle();
    const text = ownerLinks(yoke).textContent;
    expect(text).toContain("Couldn't copy the link. Try again.");
    expect(text).not.toMatch(/undefined|not allowed/);
  });
});
