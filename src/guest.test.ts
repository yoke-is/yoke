// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h } from "./dom";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), setMode: vi.fn(), setView: vi.fn(), select: vi.fn(), loadProjects: vi.fn(async () => {}), state: { role: "guest", mode: { kind: "view" }, joined: [] as unknown[], selected: null as string | null, projects: [] as unknown[], status: new Map(), beads: new Map(), relayUp: true } }));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
const platform = vi.hoisted(() => ({ browser: false }));
vi.mock("./platform", () => ({ get browserGuest() { return platform.browser; } }));
const setup = vi.hoisted(() => ({ startSetup: vi.fn(), roleAtSetup: "", SETUP_PENDING: "yoke.setupPending" }));
vi.mock("./setup", () => setup);
setup.startSetup.mockImplementation(() => void (setup.roleAtSetup = app.state.role));
const stored = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k) });

type Guest = typeof import("./guest");
let addOrJoin: Guest["addOrJoin"], browserMacBanner: Guest["browserMacBanner"], guestAddProject: Guest["guestAddProject"];
let guestBanner: Guest["guestBanner"], pendingTurns: Guest["pendingTurns"], welcome: Guest["welcome"];
let resetClosedBanners: typeof import("./components/bannerClose")["resetClosedBanners"];
let encodeReply: typeof import("./replyLogic")["encodeReply"];

// guest.ts and the modules it uses keep state in module variables (a host setup under way, closed
// banners), so each test loads them anew with an empty store and the app's starting state.
beforeEach(async () => {
  vi.useRealTimers();
  vi.resetModules();
  document.body.replaceChildren();
  stored.clear();
  platform.browser = false;
  setup.roleAtSetup = "";
  for (const key of Object.keys(app.state)) delete (app.state as Record<string, unknown>)[key];
  Object.assign(app.state, { role: "guest", mode: { kind: "view" }, joined: [], selected: null, projects: [], status: new Map(), beads: new Map(), relayUp: true });
  for (const mock of [app.call, app.render, app.setMode, app.select]) mock.mockReset();
  ({ addOrJoin, browserMacBanner, guestAddProject, guestBanner, pendingTurns, welcome } = await import("./guest"));
  ({ resetClosedBanners } = await import("./components/bannerClose"));
  ({ encodeReply } = await import("./replyLogic"));
});

// A watcher an earlier test's module added to the window would still answer its events.
const added: [EventTarget, string, EventListenerOrEventListenerObject | null, unknown][] = [];
for (const target of [window, document] as EventTarget[]) {
  const add = target.addEventListener.bind(target);
  target.addEventListener = (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => {
    added.push([target, type, listener, options]);
    add(type, listener, options);
  };
}
afterEach(() => {
  for (const [target, type, listener, options] of added.splice(0)) target.removeEventListener(type, listener, options as never);
});

/** The joined project on screen, as `view` names its room. */
const HERE = { id: "r", name: "Rocket" } as never;
const view = (over: object) => ({ room: "r", member: "m1", name: "Sam", connected: true, host_online: false, admitted: false, removed: false, problem: null, omitted_beads: 0, outbox: [], ...over });

describe("the web app's first screen", () => {
  it("tells a signed-in person with no joined projects why it is empty", async () => {
    platform.browser = true;
    const { loadPerson } = await import("./signin");
    Object.assign(app.state, { role: "fresh" });
    app.call.mockImplementation(async (cmd: string) => cmd === "auth_person" ? { user_id: "u", name: "Sam Rivera", email: "", org: null, org_name: null } : true);
    expect(welcome(() => {}).querySelector(".web-no-projects")).toBeNull();
    await loadPerson();
    const empty = welcome(() => {});
    expect(empty.querySelector(".web-no-projects")?.textContent).toContain("You're signed in as Sam Rivera.");
    expect(empty.querySelector(".web-no-projects")?.textContent).toContain("Coming: see and use the projects on your Mac right here. For now, a project on your Mac shows here once you share it from Yoke there, and opens fully here once it moves to Yoke's server.");
    expect([...empty.querySelectorAll(".web-choice strong")].map((b) => b.textContent)).toEqual(["Create project", "Join project"]);
    app.state.projects = [{ id: "r", name: "Rocket" }];
    const listed = welcome(() => {});
    expect(listed.querySelector(".web-no-projects")).toBeNull();
    expect(listed.textContent).toContain("Rocket");
  });
});

describe("the web app's window once signed in", () => {
  const onMac = { id: "mac", name: "Flower shop", on_mac: true, kitchen: { host: "Dana's Mac" }, subtitle: "later" };
  const onServer = { id: "srv", name: "Garden", kitchen: { host: "" } };
  beforeEach(() => { platform.browser = true; Object.assign(app.state, { role: "fresh" }); sessionStorage.clear(); });

  it("lands on a project still on a Mac, with its one line and no start page", async () => {
    const { landInBrowser, laterView, webStartShown } = await import("./guest");
    app.state.projects = [onMac];
    expect(webStartShown()).toBe(true);
    landInBrowser();
    expect(app.state.selected).toBe("mac");
    expect(webStartShown()).toBe(false);
    expect(laterView(onMac as never).textContent).toContain("This project is still on Dana's Mac. It opens fully here once it moves to Yoke's server.");
  });

  it("offers the list instead when one on the server could be opened, and the first step with none", async () => {
    const { landInBrowser, webStartShown } = await import("./guest");
    app.state.projects = [onMac, onServer];
    landInBrowser();
    expect(app.state.selected).toBeNull();
    expect(webStartShown()).toBe(true);
    app.state.projects = [];
    landInBrowser();
    expect(app.state.selected).toBeNull();
    expect(webStartShown()).toBe(true);
  });

  it("shows Create and Join when the sidebar asks, also with a project open", async () => {
    const { webStartShown } = await import("./guest");
    Object.assign(app.state, { role: "guest", projects: [onServer], selected: "srv" });
    expect(webStartShown()).toBe(false);
    Object.assign(app.state, { mode: { kind: "add" } });
    expect(webStartShown()).toBe(true);
    const page = welcome(() => {});
    expect([...page.querySelectorAll(".web-choice strong")].map((b) => b.textContent)).toEqual(["Create project", "Join project"]);
    expect(page.textContent).not.toContain("Garden");
  });

  it.each(["fresh", "guest"])("goes back to the project from Add project's Join step, which starts over next time (%s)", async (role) => {
    const { webStartShown } = await import("./guest");
    Object.assign(app.state, { role, projects: [onMac], selected: "mac", mode: { kind: "add" } });
    expect(webStartShown()).toBe(true);
    [...welcome(() => {}).querySelectorAll<HTMLButtonElement>(".web-choice")].find((b) => b.textContent!.includes("Join project"))!.click();
    expect(welcome(() => {}).querySelector("textarea[name=link]")).not.toBeNull();
    app.state.mode = { kind: "view" };
    expect(webStartShown()).toBe(false);
    app.state.mode = { kind: "add" };
    expect(webStartShown()).toBe(true);
    expect(welcome(() => {}).querySelector("textarea[name=link]")).toBeNull();
  });

  it("keeps a Mac project picked while another was still opening", async () => {
    const { openBrowserRoom, showLater } = await import("./guest");
    app.state.projects = [onMac, onServer];
    let opened!: (v: unknown) => void;
    app.call.mockImplementation((cmd: string) => cmd === "guest_open" ? new Promise((r) => (opened = r)) : Promise.resolve(null));
    const opening = openBrowserRoom("srv");
    await vi.waitFor(() => expect(opened).toBeDefined());
    showLater("mac");
    opened(view({ room: "srv" }));
    await opening;
    expect(app.state.selected).toBe("mac");
    expect(app.select).not.toHaveBeenCalled();
    // One picked after that takes the window as ever.
    const again = openBrowserRoom("srv");
    await vi.waitFor(() => expect(app.call.mock.calls.filter(([cmd]) => cmd === "guest_open")).toHaveLength(2));
    opened(view({ room: "srv" }));
    await again;
    expect(app.select).toHaveBeenCalledWith("srv");
  });

  it("says nothing over a Mac project when the one left opening behind it fails", async () => {
    const { openBrowserRoom, showLater } = await import("./guest");
    app.state.projects = [onMac, onServer];
    let fail!: (e: unknown) => void;
    app.call.mockImplementation((cmd: string) => cmd === "guest_open" ? new Promise((_, no) => (fail = no)) : Promise.resolve(null));
    const opening = openBrowserRoom("srv");
    showLater("mac");
    fail({ kind: "project", message: "The server didn't answer." });
    await opening;
    expect(document.querySelector(".toast")).toBeNull();
    expect(app.state.selected).toBe("mac");
  });

  it("opens the Mac project on screen once it has moved to the server, though another is still opening behind it", async () => {
    const { loadInvitations, openBrowserRoom, showLater } = await import("./guest");
    app.state.projects = [onMac, onServer];
    const asked: unknown[] = [];
    app.call.mockImplementation(async (cmd: string, args: { room?: string }) => {
      if (cmd === "web_invites") return { invites: [], failed: false };
      if (cmd === "guest_open") asked.push(args.room);
      return cmd === "guest_open" ? new Promise(() => {}) : null;
    });
    void openBrowserRoom("srv");
    showLater("mac");
    app.state.projects = [{ id: "mac", name: "Flower shop" }, onServer];
    await loadInvitations();
    expect(asked).toEqual(["srv", "mac"]);
  });

  it("opens the Mac project on screen once it has moved to the server, and leaves one that hasn't", async () => {
    const { loadInvitations } = await import("./guest");
    Object.assign(app.state, { projects: [onMac], selected: "mac" });
    let listed: object = onMac;
    app.call.mockImplementation(async (cmd: string) => cmd === "web_invites" ? { invites: [], failed: false } : cmd === "list_projects" ? [listed] : cmd === "guest_open" ? view({ room: "mac" }) : null);
    await loadInvitations();
    expect(app.call.mock.calls.map((c) => c[0])).not.toContain("guest_open");
    listed = { ...onMac, on_mac: undefined };
    app.state.mode = { kind: "add" };
    await loadInvitations();
    expect(app.call.mock.calls.map((c) => c[0])).not.toContain("guest_open");
    app.state.mode = { kind: "view" };
    await loadInvitations();
    await vi.waitFor(() => expect(app.select).toHaveBeenCalledWith("mac"));
    expect(app.call).toHaveBeenCalledWith("guest_open", { room: "mac" });
  });

  it("opens a moved project with another one open, and tries again after an open that failed", async () => {
    const { loadInvitations } = await import("./guest");
    Object.assign(app.state, { role: "guest", joined: [view({ room: "srv" })], projects: [onServer, onMac], selected: "mac" });
    app.loadProjects.mockImplementationOnce(async () => void (app.state.projects = [onServer, { ...onMac, on_mac: undefined }]));
    let refuse = true;
    const opens = () => app.call.mock.calls.filter((c) => c[0] === "guest_open").length;
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd === "guest_open" && refuse) throw { kind: "failed", message: "no answer" };
      return cmd === "web_invites" ? { invites: [], failed: false } : cmd === "guest_open" ? view({ room: "mac" }) : null;
    });
    await loadInvitations();
    await vi.waitFor(() => expect(opens()).toBe(1));
    refuse = false;
    await new Promise((r) => setTimeout(r));
    await loadInvitations();
    await vi.waitFor(() => expect(app.select).toHaveBeenCalledWith("mac"));
    app.state.selected = "mac";
    await loadInvitations();
    expect(opens()).toBe(2);
  });

  it("keeps a Create left for sign-in while still signed out, also when the window comes back to the front", async () => {
    const { loadInvitations } = await import("./guest");
    sessionStorage.setItem("yoke.web.createAfterSignIn", String(Date.now()));
    app.state.projects = [onMac];
    app.state.selected = "mac";
    app.call.mockImplementation(async (cmd: string) => cmd === "web_invites" ? { invites: [], failed: false } : cmd === "list_projects" ? [{ ...onMac, on_mac: undefined }] : null);
    await loadInvitations();
    expect(sessionStorage.getItem("yoke.web.createAfterSignIn")).not.toBeNull();
  });

  it("says the projects couldn't be loaded when only their own read fails", async () => {
    const { loadInvitations, noneListed } = await import("./guest");
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd === "list_projects") throw { kind: "auth", message: "Your browser account changed. Try again." };
      return cmd === "web_invites" ? { invites: [], failed: false } : null;
    });
    await loadInvitations();
    expect(noneListed()).toBe("Couldn't load your projects");
  });

  it("goes on to naming a new project after sign-in, over the project the window opened on, once", async () => {
    const { finishCreate } = await import("./guest");
    app.call.mockImplementation(async (cmd: string) => cmd === "auth_person" ? { user_id: "u", name: "Sam Rivera", email: "", org: null, org_name: null } : null);
    await (await import("./signin")).loadPerson();
    Object.assign(app.state, { role: "guest", joined: [view({ room: "srv" })], projects: [onServer], selected: "srv" });
    finishCreate();
    expect(app.setMode).not.toHaveBeenCalled();
    sessionStorage.setItem("yoke.web.createAfterSignIn", String(Date.now()));
    finishCreate();
    expect(app.setMode.mock.calls).toEqual([[{ kind: "add" }]]);
    app.state.mode = { kind: "add" };
    expect(welcome(() => {}).querySelector("input[name=project-name]")).not.toBeNull();
    expect(sessionStorage.getItem("yoke.web.createAfterSignIn")).toBeNull();
    finishCreate();
    expect(app.setMode).toHaveBeenCalledTimes(1);
  });

  it("lists the projects when only the window's first read of them failed", async () => {
    const { loadInvitations } = await import("./guest");
    app.call.mockImplementation(async (cmd: string) => cmd === "web_invites" ? { invites: [], failed: false } : cmd === "list_projects" ? [onMac] : null);
    app.render.mockClear();
    await loadInvitations();
    expect(app.state.projects).toEqual([onMac]);
    expect(app.state.selected).toBe("mac");
    expect(app.render).toHaveBeenCalled();
  });

  it("lists the projects, not an empty start, once a list that couldn't be read can be", async () => {
    const { loadInvitations, noneListed, webStartShown } = await import("./guest");
    let failed = true;
    app.call.mockImplementation(async (cmd: string) => cmd === "web_invites" ? { invites: [], failed } : cmd === "list_projects" ? (failed ? [] : [onMac]) : null);
    await loadInvitations();
    expect(noneListed()).toBe("Couldn't load your projects");
    failed = false;
    await loadInvitations();
    expect(app.state.projects).toEqual([onMac]);
    expect(app.state.selected).toBe("mac");
    expect(webStartShown()).toBe(false);
    expect(noneListed()).toBe("No projects yet");
  });

  it("opens Add project on its two choices after an emailed invite is taken from the Join step", async () => {
    const { invitations, loadInvitations } = await import("./guest");
    const invite = { project: "srv", name: "Garden", role: "viewer", host: "Hana" };
    app.call.mockImplementation(async (cmd: string) => cmd === "web_invites" ? { invites: [invite], failed: false } : cmd === "web_accept_invite" ? view({ room: "srv" }) : cmd === "auth_person" ? { user_id: "u", name: "Sam Rivera", email: "", org: null, org_name: null } : null);
    await (await import("./signin")).loadPerson();
    await loadInvitations();
    const start = vi.fn();
    [...welcome(start).querySelectorAll<HTMLButtonElement>(".web-choice")].find((b) => b.textContent!.includes("Join project"))!.click();
    expect(welcome(start).querySelector("textarea[name=link]")).not.toBeNull();
    const row = document.createElement("div");
    row.append(...[invitations(start)].flat().filter((x): x is HTMLElement => !!x));
    [...row.querySelectorAll("button")].find((b) => b.textContent === "Join")!.click();
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    expect([...welcome(start).querySelectorAll(".web-choice strong")].map((b) => b.textContent)).toEqual(["Create project", "Join project"]);
  });

  it("starts the window when the first project opens, and only then", async () => {
    const { openBrowserRoom, setBrowserStart, watchGuest } = await import("./guest");
    const start = vi.fn(() => watchGuest());
    setBrowserStart(start);
    app.call.mockImplementation(async (cmd: string) => cmd === "guest_open" ? view({ room: "srv" }) : null);
    await openBrowserRoom("srv");
    await openBrowserRoom("srv");
    expect(start).toHaveBeenCalledTimes(1);
  });
});

describe("the web app's start page", () => {
  const start = vi.fn();
  /** Presses the button that reads `label` on the page as it is drawn now. */
  const press = (label: string) => {
    const b = [...welcome(start).querySelectorAll("button")].find((x) => (x.querySelector("strong")?.textContent ?? x.textContent) === label);
    if (!b) throw new Error(`no ${label} button`);
    b.click();
  };
  const choices = () => [...welcome(start).querySelectorAll(".web-choice strong")].map((b) => b.textContent);
  const signIn = async (name: string | null) => {
    platform.browser = true;
    Object.assign(app.state, { role: "fresh" });
    app.call.mockImplementation(async (cmd: string) => cmd === "auth_person" ? (name && { user_id: "u", name, email: "", org: null, org_name: null }) : true);
    await (await import("./signin")).loadPerson();
  };
  beforeEach(() => { start.mockReset(); sessionStorage.clear(); });

  it("opens on Create project and Join project, with no invite box until Join", async () => {
    await signIn(null);
    expect(choices()).toEqual(["Create project", "Join project"]);
    expect(welcome(start).querySelector("textarea[name=link]")).toBeNull();
    press("Join project");
    const join = welcome(start);
    expect(join.querySelector("textarea[name=link]")).not.toBeNull();
    expect(join.querySelector(".web-invited")?.textContent).toContain("Sign up or log in with the address you were invited at to see the project.");
    expect([...join.querySelectorAll(".web-invited button")].map((b) => b.textContent)).toEqual(["Sign up or log in"]);
    press("Back");
    expect(choices()).toEqual(["Create project", "Join project"]);
  });

  const INVITE = "https://yoke.is/join/abc#k=key&i=secret";
  /** The page opened by an invite link. */
  const openInvite = async () => {
    const answers = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd: string, ...rest: unknown[]) => cmd === "take_join_link" ? INVITE : answers(cmd, ...rest));
    await (await import("./guest")).takeJoinLink();
    app.call.mockImplementation(answers);
  };
  const box = () => welcome(start).querySelector<HTMLTextAreaElement>("textarea[name=link]");

  it.each([null, "Sam Rivera"])("opens an invite link on Join with the link filled in (signed in as %s)", async (name) => {
    // An earlier sign-up to create a project, never finished, doesn't take the page from the invite.
    sessionStorage.setItem("yoke.web.createAfterSignIn", String(Date.now()));
    await signIn(name);
    await openInvite();
    expect(box()?.value).toBe(INVITE);
    if (!name) await signIn("Sam Rivera");
    expect(box()?.value).toBe(INVITE);
    expect(app.call.mock.calls.map((c) => c[0])).not.toContain("guest_join");
    // Only the room's first characters are logged.
    const logged = JSON.stringify(app.call.mock.calls.filter((c) => c[0] === "log_ui"));
    expect(logged).toContain("invite link for room");
    expect(logged).not.toMatch(/key|secret/);
    press("Back");
    expect(choices()).toEqual(["Create project", "Join project"]);
  });

  it("keeps the link in the box through either sign-in button, without joining", async () => {
    await signIn(null);
    await openInvite();
    for (const pick of [".web-invited button", ".web-welcome > button"]) {
      app.call.mockClear();
      const page = document.createElement("div");
      page.append(welcome(start));
      [...page.querySelectorAll<HTMLButtonElement>(pick)].find((b) => b.textContent === "Sign up or log in")!.click();
      expect(app.call.mock.calls[0]).toEqual(["web_prepare_invite", { link: INVITE, join: false }]);
      expect(app.call.mock.calls.map((c) => c[0])).not.toContain("guest_join");
    }
  });

  it("says why a link in the box can't be kept instead of signing in without it, and signs in once it is cleared", async () => {
    await signIn(null);
    press("Join project");
    box()!.value = "https://elsewhere.example/join/abc#k=key&i=secret";
    app.call.mockImplementation(async (cmd: string, args?: { link?: string }) => {
      if (cmd === "web_prepare_invite") throw new Error(args?.link ? "This invite names an untrusted relay. Ask the owner for a new link." : "That isn't a Yoke invite link.");
      return true;
    });
    press("Sign up or log in");
    await vi.waitFor(() => expect(welcome(start).querySelector(".error")?.textContent).toBe("This invite names an untrusted relay. Ask the owner for a new link. To sign in without it, clear the box."));
    expect(box()!.value).toContain("elsewhere");
    const { resetSignIn, signInOverlay } = await import("./signin");
    expect(signInOverlay()).toBeNull();
    // A good link pasted instead, and Join: the old reason goes, also when the sign-in is closed.
    const refuse = app.call.getMockImplementation()!;
    app.call.mockImplementation(async () => true);
    box()!.value = INVITE;
    welcome(start).querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(signInOverlay()).not.toBeNull());
    expect(welcome(start).querySelector(".error")).toBeNull();
    resetSignIn();
    await signIn(null);
    app.call.mockImplementation(refuse);
    box()!.value = " ";
    press("Sign up or log in");
    await vi.waitFor(() => expect(signInOverlay()).not.toBeNull());
    expect(welcome(start).querySelector(".error")).toBeNull();
    // On another step the box isn't on screen, so what is left in it doesn't stop a sign-in.
    resetSignIn();
    await signIn(null);
    box()!.value = "junk";
    press("Back");
    app.call.mockImplementation(async (cmd: string) => { if (cmd === "web_prepare_invite") throw new Error("no"); return true; });
    press("Sign up or log in");
    await vi.waitFor(() => expect(signInOverlay()).not.toBeNull());
  });

  it("goes back to the two choices, with an empty box, once the invite is used", async () => {
    await signIn("Sam Rivera");
    await openInvite();
    app.call.mockImplementation(async (cmd: string) => cmd === "guest_join" ? view({ room: "abc", admitted: true }) : true);
    welcome(start).querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(choices()).toEqual(["Create project", "Join project"]);
    press("Join project");
    expect(box()?.value).toBe("");
  });

  it("asks On my Mac or Hosted; On my Mac ends at the download", async () => {
    await signIn(null);
    press("Create project");
    expect(choices()).toEqual(["On my Mac", "Hosted"]);
    expect(welcome(start).textContent).toContain("Just you. You can move it to a server later to share it.");
    press("On my Mac");
    const mac = welcome(start).querySelector<HTMLAnchorElement>(".web-start-mac a")!;
    expect([mac.textContent, mac.href]).toEqual(["Download Yoke for Mac", "https://github.com/yoke-is/yoke/releases/latest/download/Yoke.dmg"]);
  });

  it("under Hosted asks On yoke.is or On my own Yoke server, which says where to make one", async () => {
    await signIn(null);
    press("Create project");
    press("Hosted");
    expect(choices()).toEqual(["On yoke.is", "On my own Yoke server"]);
    press("On my own Yoke server");
    const own = welcome(start).querySelector(".web-start-own")!;
    expect(own.textContent).toContain("This web app makes projects on yoke.is only. Make one on your own Yoke server from Yoke for Mac, connected to that server.");
    expect(own.querySelector("a")?.textContent).toBe("Download Yoke for Mac");
  });

  it("On yoke.is asks a signed-out person to sign up or log in, and brings them back to naming it", async () => {
    await signIn(null);
    press("Create project");
    press("Hosted");
    press("On yoke.is");
    expect(welcome(start).querySelector("input[name=project-name]")).toBeNull();
    press("Sign up or log in");
    // The sign-in step draws the page again before it leaves for the sign-in page.
    welcome(start);
    expect(Number(sessionStorage.getItem("yoke.web.createAfterSignIn"))).toBeGreaterThan(0);
    // Back from the sign-in page: a new page load, drawn once before it knows who is signed in.
    vi.resetModules();
    ({ welcome } = await import("./guest"));
    platform.browser = true;
    welcome(start);
    await signIn("Sam Rivera");
    expect(welcome(start).querySelector("input[name=project-name]")).not.toBeNull();
    expect(sessionStorage.getItem("yoke.web.createAfterSignIn")).toBeNull();
  });

  it("starts from the two choices after a sign-in long after leaving for it", async () => {
    sessionStorage.setItem("yoke.web.createAfterSignIn", String(Date.now() - 31 * 60_000));
    await signIn("Sam Rivera");
    expect(choices()).toEqual(["Create project", "Join project"]);
    expect(sessionStorage.getItem("yoke.web.createAfterSignIn")).toBeNull();
  });

  it("makes the named project on yoke.is and opens it, or says why not", async () => {
    await signIn("Sam Rivera");
    press("Create project");
    press("Hosted");
    press("On yoke.is");
    let answer: () => Promise<unknown> = async () => { throw { kind: "project", message: "Too many tries just now. Wait a minute and try again." }; };
    app.call.mockImplementation(async (cmd: string, args?: { name?: string }) => cmd === "web_create_project" ? (expect(args).toEqual({ name: "Garden" }), answer()) : cmd === "auth_person" ? { user_id: "u", name: "Sam Rivera", email: "", org: null, org_name: null } : true);
    const submit = () => {
      const form = welcome(start).querySelector<HTMLFormElement>("form.web-start-yoke")!;
      const name = form.querySelector<HTMLInputElement>("input[name=project-name]")!;
      name.value = "Garden";
      name.dispatchEvent(new Event("input"));
      form.dispatchEvent(new Event("submit", { cancelable: true }));
    };
    submit();
    await vi.waitFor(() => expect(welcome(start).querySelector(".web-start-yoke .error")?.textContent).toBe("Too many tries just now. Wait a minute and try again."));
    expect(start).not.toHaveBeenCalled();
    // The name typed stays for the next try.
    expect(welcome(start).querySelector<HTMLInputElement>("input[name=project-name]")!.value).toBe("Garden");
    answer = async () => view({ room: "g", name: "Sam Rivera", admitted: true, access: "owner" });
    submit();
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(app.state.selected).toBe("g");
  });
});

describe("the sidebar's Leave", () => {
  const rocket = { id: "r", name: "Rocket", folder: "", kitchen: { host: "the owner's Mac", name: "k" }, chief: "" };
  it("says that leaving stops the agents this person started for the project here", async () => {
    const { guestLeaveButton } = await import("./guest");
    for (const folder of [null, "/Users/me/Projects/Rocket"]) {
      // One they started agents for in another shared project says nothing of this one.
      app.state.joined = [view({ room: "other", admitted: true, folder: "/Users/me/Projects/Other" }), view({ admitted: true, host_online: true, folder })];
      const b = guestLeaveButton(rocket as never)!;
      document.body.replaceChildren(b);
      b.click();
      expect(document.querySelector("dialog")!.textContent!.includes("Any agents you started for it on this Mac stop; your folder stays.")).toBe(!!folder);
    }
  });

  it("names the owner after saying the agents stop", async () => {
    const { guestLeaveButton } = await import("./guest");
    app.state.role = "guest";
    app.state.joined = [view({ room: "r", admitted: true, host_online: true, host: { name: "Lena Ortiz" }, folder: "/Users/me/Projects/Rocket" })];
    const b = guestLeaveButton(rocket as never)!;
    document.body.replaceChildren(b);
    b.click();
    expect(document.querySelector("dialog")!.textContent).toContain("Any agents you started for it on this Mac stop; your folder stays. To come back, you'd need a secret link Lena Ortiz hasn't revoked, or a new invite.");
  });

  it("asks before a guest still in the project leaves", async () => {
    const { guestLeaveButton } = await import("./guest");
    app.state.joined = [view({ admitted: true, host_online: true })];
    const b = guestLeaveButton(rocket as never)!;
    document.body.append(b);
    expect(b.getAttribute("aria-label")).toBe("Leave Rocket");
    b.click();
    expect(document.querySelector("dialog")?.textContent).toContain("Leave Rocket?");
    // The relay lets someone who left back in through a secret link, so leaving isn't for good.
    expect(document.querySelector("dialog")?.textContent).toContain("To come back, you'd need a secret link the owner hasn't revoked, or a new invite.");
    expect(document.querySelector("dialog")?.textContent).not.toContain("You'd need a new invite to come back");
    expect(app.call).not.toHaveBeenCalledWith("guest_leave", expect.anything());
  });
  it("leaves at once when the host already removed the guest", async () => {
    const { guestLeaveButton } = await import("./guest");
    app.state.joined = [view({ removed: true })];
    app.state.selected = "r";
    app.call.mockResolvedValue(null);
    guestLeaveButton(rocket as never)!.click();
    expect(document.querySelector("dialog")).toBeNull();
    await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("guest_leave", { id: "r" }));
  });
  it("takes the project's unsent words with it once left, and not when leaving fails", async () => {
    const { guestLeaveButton } = await import("./guest");
    const { keepSettingsDraft, settingsDraft } = await import("./settingsDrafts");
    keepSettingsDraft("library-paste:r", "Notes");
    keepSettingsDraft("library-paste:other", "Theirs");
    app.state.joined = [view({ removed: true })];
    app.call.mockRejectedValue({ kind: "failed", message: "No answer." });
    guestLeaveButton(rocket as never)!.click();
    await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("guest_leave", { id: "r" }));
    await new Promise((r) => setTimeout(r, 0));
    expect(settingsDraft("library-paste:r")).toBe("Notes");
    app.call.mockResolvedValue(null);
    guestLeaveButton(rocket as never)!.click();
    await vi.waitFor(() => expect(settingsDraft("library-paste:r")).toBeUndefined());
    expect(settingsDraft("library-paste:other")).toBe("Theirs");
    keepSettingsDraft("library-paste:other", null);
  });
  it("isn't there for a project the guest didn't join", async () => {
    const { guestLeaveButton } = await import("./guest");
    app.state.joined = [view({ admitted: true })];
    expect(guestLeaveButton({ ...rocket, id: "other" } as never)).toBeNull();
  });
});

describe("a project waiting to let this person in", () => {
  const rocket = { id: "r", name: "Rocket" } as never;
  const said = async (over: object, where: "chat" | "board" | "library" = "chat") => {
    const { waitingRoom } = await import("./components/waitingRoom");
    app.state.joined = [view({ room: "r", host_online: true, access: "viewer", ...over })];
    return waitingRoom(rocket, where)?.textContent ?? null;
  };
  const words = "Waiting to be let inYou've joined Rocket. The person who shared it still has to let you in. Its chat and Board show here once they do. There's nothing more for you to do.";

  it("says so in the chat, Board and Library instead of looking empty, and once in the chat", async () => {
    for (const where of ["chat", "board", "library"] as const) expect([where, await said({}, where)]).toEqual([where, words]);
    expect(guestBanner(rocket)).toBeNull();
  });
  it("tells someone who may write that a message can wait, only where the message box is", async () => {
    expect(await said({ access: "collaborator" })).toBe("Waiting to be let inYou've joined Rocket. The person who shared it still has to let you in. Its chat and Board show here once they do. You can write a message now: it goes once they let you in.");
    expect(await said({ access: "collaborator" }, "board")).toBe(words);
    // The web app refuses to send until then, so it doesn't promise it.
    platform.browser = true;
    expect(await said({ access: "collaborator" })).toBe(words);
  });
  it("leaves what they already have, with the notice above it", async () => {
    const { chat } = await import("./chat");
    chat.threads.set("r", [{ type: "sent", id: "a", at: 1, text: "Hi", to: "r", label: "" }] as never);
    expect(await said({})).toBeNull();
    // A Viewer has no messages to wait.
    expect(guestBanner(rocket)?.querySelector("span")?.textContent).toBe("Waiting for the owner to let you in.");
    chat.threads.delete("r");
  });
  it("is about the project on screen alone, when this Mac is in another that let them in", async () => {
    const { waitingRoom } = await import("./components/waitingRoom");
    const inRoom = view({ room: "in", admitted: true, host_online: true });
    for (const both of [[inRoom, view({ room: "r", host_online: true })], [view({ room: "r", host_online: true }), inRoom]]) {
      app.state.joined = both;
      expect(waitingRoom(rocket, "board")?.textContent).toBe(words);
      expect(waitingRoom({ id: "in", name: "Apollo" } as never, "board")).toBeNull();
    }
  });
  it.each([{ connected: false }, { problem: "Expired" }, { removed: true }, { deleted: true }, { left_org: true }])("doesn't say the chat is loading for %o", async (over) => {
    expect(await said({ admitted: true, ...over })).toBeNull();
  });
  it("keeps a lost connection's own notice", async () => {
    expect(await said({ connected: false })).toBe(words);
    expect(guestBanner(rocket)?.querySelector("span")?.textContent).toBe("Can't reach the project right now. Messages you send wait here and go when it's back.");
  });
  it.each([{ admitted: true }, { removed: true }, { deleted: true }, { left_org: true }, { other_account: true }, { not_let_in: true }, { problem: "This invite has expired." }])("isn't shown for %o", async (over) => {
    expect(await said(over, "board")).toBeNull();
  });
  it("says the chat is loading once they are let in, until the project's first word", async () => {
    expect(await said({ admitted: true })).toBe("Loading the chat…");
    expect(await said({ admitted: true, host_online: false })).toBeNull();
    for (const word of [{ kitchen_id: "k", agents: [] }, { kind: "agents_closed", message: "This project's agents aren't running right now.", owner_agents: [] }]) {
      app.state.status.set("r", word as never);
      expect(await said({ admitted: true })).toBeNull();
    }
    app.state.status.set("r", { kind: "not_ready", message: "Not yet." } as never);
    expect(await said({ admitted: true })).toBe("Loading the chat…");
  });
});

describe("guest banner", () => {
  it("tells a guest whose host deleted the room that it is gone, not that they were removed", () => {
    const said = () => guestBanner(HERE)?.querySelector("span")?.textContent;
    app.state.joined = [view({ removed: true, deleted: true })];
    expect(said()).toBe("The owner stopped sharing this project. Leave it to take it off your projects.");
    app.state.joined = [view({ removed: true })];
    expect(said()).toBe("The owner removed you from this project. Leave it to take it off your projects.");
    app.state.joined = [view({ removed: true, left_org: true })];
    expect(said()).toBe("This project no longer lets your Yoke account in. Ask the owner for a new link, or leave it.");
  });
  it("offers Leave inside the notice once the guest is shut out, and only then", () => {
    const leave = () => [...(guestBanner(HERE)?.querySelectorAll("button") ?? [])].map((b) => b.textContent).filter((t) => t === "Leave project");
    for (const out of [{ removed: true }, { removed: true, deleted: true }, { removed: true, left_org: true }]) {
      app.state.joined = [view(out)];
      expect([out, leave()]).toEqual([out, ["Leave project"]]);
      expect([...guestBanner(HERE)!.querySelectorAll("button")].find((b) => b.textContent === "Leave project")!.classList.contains("danger")).toBe(true);
    }
    app.state.joined = [view({ admitted: true, host_online: false })];
    expect(leave()).toEqual([]);
  });
  it("can't be closed while it is the guest's way out", () => {
    app.state.joined = [view({ removed: true })];
    expect(guestBanner(HERE)!.querySelector('[aria-label="Close this notice"]')).toBeNull();
  });
  it("shows with its Leave even when an older build saved it closed", async () => {
    stored.set("yoke.dismissed-banners", JSON.stringify({ "guest:r": "The owner removed you from this project. Leave it to take it off your projects." }));
    vi.resetModules();
    ({ guestBanner } = await import("./guest"));
    app.state.joined = [view({ removed: true })];
    expect([...guestBanner(HERE)!.querySelectorAll("button")].map((b) => b.textContent)).toContain("Leave project");
    stored.delete("yoke.dismissed-banners");
  });
  it("tells a guest signed in as another account so, not that the host removed them or that the project is out of reach", () => {
    app.state.joined = [view({ other_account: true, connected: false })];
    expect(guestBanner(HERE)?.textContent).toBe("You joined this project as another Yoke account. Log in as that account, ask the owner for a new invite, or leave it.");
    // Removed, or the room gone, is what holds whatever else is set.
    // Shut out, the banner also offers Leave project: compare the message on its own.
    const message = () => guestBanner(HERE)?.querySelector("span")?.textContent;
    const leave = () => [...(guestBanner(HERE)?.querySelectorAll("button") ?? [])].some((b) => b.textContent === "Leave project");
    app.state.joined = [view({ other_account: true, removed: true })];
    expect(message()).toBe("The owner removed you from this project. Leave it to take it off your projects.");
    expect(leave()).toBe(true);
    app.state.joined = [view({ other_account: true, removed: true, deleted: true })];
    expect(message()).toBe("The owner stopped sharing this project. Leave it to take it off your projects.");
    expect(leave()).toBe(true);
  });
  it("tells a guest the project isn't letting in so, without saying the host removed them", () => {
    app.state.joined = [view({ not_let_in: true, connected: false })];
    expect(guestBanner(HERE)?.textContent).toBe("This project isn't letting your Yoke account in. Yoke keeps trying. Ask the owner for a new invite, or leave it.");
  });
  it("tells a guest waiting for Admit so, not that the host is offline", async () => {
    // Before Admit the relay forwards nothing from the host, presence included. An empty chat says so itself.
    const { chat } = await import("./chat");
    chat.threads.set("r", [{ type: "sent", id: "a", at: 1, text: "Hi", to: "r", label: "" }] as never);
    app.state.joined = [view({ admitted: false, host_online: false })];
    expect(guestBanner(HERE)?.textContent).toContain("Waiting for the owner to let you in");
    app.state.joined = [view({ admitted: true, host_online: false })];
    expect(guestBanner(HERE)?.textContent).toContain("Owner offline");
    app.state.joined = [view({ admitted: true, host_online: true })];
    expect(guestBanner(HERE)).toBeNull();
    chat.threads.delete("r");
  });
  it("says who is offline once it knows the owner's name", () => {
    app.state.joined = [view({ admitted: true, host_online: false, host: { name: "Lena Ortiz" } })];
    expect(guestBanner(HERE)?.textContent).toContain("Lena Ortiz is offline. Messages you send wait");
  });
  it("closes with its x until it says something else", () => {
    app.state.joined = [view({ admitted: true, host_online: false })];
    guestBanner(HERE)!.querySelector<HTMLButtonElement>('[aria-label="Close this notice"]')!.click();
    expect(guestBanner(HERE)).toBeNull();
    app.state.joined = [view({ admitted: true, host_online: false, connected: false })];
    expect(guestBanner(HERE)?.textContent).toContain("Can't reach the project");
    stored.delete("yoke.dismissed-banners");
  });

  it("shows a closed notice again when the host goes offline again after coming back", () => {
    // All clear first: what the test above closed in this window is forgotten.
    app.state.joined = [view({ admitted: true, host_online: true })];
    expect(guestBanner(HERE)).toBeNull();
    app.state.joined = [view({ admitted: true, host_online: false })];
    guestBanner(HERE)!.querySelector<HTMLButtonElement>('[aria-label="Close this notice"]')!.click();
    expect(guestBanner(HERE)).toBeNull();
    app.state.joined = [view({ admitted: true, host_online: true })];
    expect(guestBanner(HERE)).toBeNull();
    app.state.joined = [view({ admitted: true, host_online: false })];
    expect(guestBanner(HERE)?.textContent).toContain("Owner offline");
    app.state.joined = [view({ admitted: true, connected: false })];
    guestBanner(HERE)!.querySelector<HTMLButtonElement>('[aria-label="Close this notice"]')!.click();
    app.state.joined = [view({ admitted: true, host_online: true })];
    guestBanner(HERE);
    app.state.joined = [view({ admitted: true, connected: false })];
    expect(guestBanner(HERE)?.textContent).toContain("Can't reach the project");
    stored.delete("yoke.dismissed-banners");
  });
});

describe("invites to an address that can't use one", () => {
  it("says so above the window, with or without invites that work, until it is closed", async () => {
    const { invitations, loadInvitations } = await import("./guest");
    const garden = { project: "g", name: "Garden", role: "viewer", host: "Hana" };
    const words = "Invites sent to sam@acme.example can't be used with this sign-in. If someone invited you there, ask them for a secret link.";
    const listed = async (list: object) => {
      app.call.mockResolvedValue({ invites: [], failed: false, ...list });
      await loadInvitations();
      return invitations(() => {});
    };
    expect(await listed({})).toBeNull();
    app.render.mockClear();
    expect((await listed({ uncounted: ["sam@acme.example"] }))?.textContent).toBe(words);
    expect(app.render).toHaveBeenCalled();
    const both = (await listed({ invites: [garden], uncounted: ["sam@acme.example"] }))!;
    expect(both.textContent).toContain("Hana invited you to Garden as a Viewer.");
    both.querySelector<HTMLButtonElement>('[aria-label="Close the note about invites"]')!.click();
    expect(invitations(() => {})!.textContent).not.toContain("sam@acme.example");
    expect(await listed({ uncounted: ["sam@acme.example"] })).toBeNull();
    expect((await listed({ uncounted: ["sam@other.example"] }))?.textContent).toContain("sam@other.example");
  });
});

describe("the browser's Yoke for Mac banner", () => {
  it("is one element through redraws, so the window below it keeps its height", () => {
    const banner = browserMacBanner();
    expect(banner?.textContent).toContain("use Yoke for Mac");
    expect(browserMacBanner()).toBe(banner);
  });

  it("closes until its message changes, across a reload", () => {
    stored.clear(); resetClosedBanners();
    try {
      const banner = browserMacBanner()!;
      const text = banner.textContent!;
      banner.querySelector<HTMLButtonElement>('[aria-label="Close Yoke for Mac banner"]')!.click();
      expect(browserMacBanner()).toBeNull();
      // A reload forgets the window's memory; local storage still says it was closed.
      resetClosedBanners();
      expect(browserMacBanner(), "still closed after a reload").toBeNull();
      // Closed at an earlier wording, it shows again for the new one.
      stored.set("yoke.dismissed-banners", JSON.stringify({ "web-mac": "An older message." }));
      expect(browserMacBanner()?.textContent).toBe(text);
    } finally {
      stored.clear(); resetClosedBanners();
    }
  });
});

describe("welcome", () => {
  it("keeps what was typed across renders", () => {
    const first = welcome(() => {});
    first.querySelector<HTMLTextAreaElement>("textarea[name=link]")!.value = "https://yoke.is/join/r#k=x";
    const again = welcome(() => {});
    expect(again.querySelector<HTMLTextAreaElement>("textarea[name=link]")!.value).toBe("https://yoke.is/join/r#k=x");
  });
});

describe("joining with no name on the account", () => {
  const link = "https://yoke.is/join/studio/owner/0123456789abcdef0123456789abcdef#i=secret&w=token";
  const nameless = { user_id: "u1", name: "", email: "sam@example.com", org: null, org_name: null };
  const joins = () => app.call.mock.calls.filter(([cmd]) => cmd === "guest_join");
  async function submitJoin(person: object) {
    let account = person;
    app.call.mockImplementation(async (cmd: string, args: { name?: string }) => {
      if (cmd === "auth_person") return account;
      if (cmd === "auth_set_name") return (account = { ...account, name: args.name! });
      if (cmd === "guest_join") return view({ room: "0123456789abcdef0123456789abcdef" });
      return undefined;
    });
    const { loadPerson } = await import("./signin");
    await loadPerson();
    Object.assign(app.state, { role: "fresh" });
    const form = welcome(() => {}).querySelector<HTMLFormElement>("form")!;
    form.querySelector<HTMLTextAreaElement>("textarea[name=link]")!.value = link;
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await new Promise((r) => setTimeout(r));
  }

  it("sends the name as the account has it, not as it is spelled on screen", async () => {
    await submitJoin({ ...nameless, name: "drodio" });
    expect(joins()).toEqual([["guest_join", { link, name: "drodio" }]]);
  });

  it("asks for a name and keeps it on the account before the invite is used", async () => {
    await submitJoin(nameless);
    const dialog = document.querySelector<HTMLDialogElement>("dialog.join-name")!;
    expect(dialog.textContent).toContain("Add your name to join");
    // They pressed Join, so the keyboard is ready for the name.
    expect(document.activeElement).toBe(dialog.querySelector("input[name=name]"));
    expect(joins()).toEqual([]);
    const name = dialog.querySelector<HTMLInputElement>("input[name=name]")!;
    const form = dialog.querySelector("form")!;
    expect(dialog.querySelector("p")!.textContent).toBe(
      "Everyone in the project sees it, and so does everyone in the projects you are in, now or later. You can change it in Edit profile.");
    // An address is what the host would have seen as no name, so it isn't taken.
    name.value = "sam@example.com";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(dialog.querySelector("[role=alert]")!.textContent).toContain("not an email address");
    expect(app.call.mock.calls.some(([cmd]) => cmd === "auth_set_name")).toBe(false);
    name.value = "  Sam   Rivera ";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(joins()).toHaveLength(1));
    const order = app.call.mock.calls.map(([cmd]) => cmd).filter((cmd) => cmd === "auth_set_name" || cmd === "guest_join");
    expect(order).toEqual(["auth_set_name", "guest_join"]);
    expect(app.call.mock.calls.find(([cmd]) => cmd === "auth_set_name")![1]).toEqual({ expectedUser: "u1", name: "Sam Rivera" });
    expect(joins()[0][1]).toEqual({ link, name: "Sam Rivera" });
    expect(document.querySelector("dialog.join-name")).toBeNull();
  });

  it("joins nothing when the person closes it, and asks again on the next Join", async () => {
    await submitJoin(nameless);
    document.querySelector<HTMLButtonElement>("dialog.join-name .join-name-cancel")!.click();
    await new Promise((r) => setTimeout(r));
    expect(document.querySelector("dialog.join-name")).toBeNull();
    expect(joins()).toEqual([]);
    await submitJoin(nameless);
    expect(document.querySelector("dialog.join-name")).not.toBeNull();
  });

  it("leaves Join ready to press after the person closes it", async () => {
    await submitJoin(nameless);
    let drawn: HTMLButtonElement | undefined;
    app.render.mockImplementation(() => void (drawn = welcome(() => {}).querySelector<HTMLButtonElement>("form button[type=submit]")!));
    document.querySelector<HTMLButtonElement>("dialog.join-name .join-name-cancel")!.click();
    await new Promise((r) => setTimeout(r));
    expect([drawn!.textContent, drawn!.disabled]).toEqual(["Join", false]);
  });

  it("says why when the name can't be saved, and stays open to try again", async () => {
    await submitJoin(nameless);
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd === "auth_set_name") throw { kind: "account", message: "Your name couldn't be changed. Try another." };
      return undefined;
    });
    const dialog = document.querySelector<HTMLDialogElement>("dialog.join-name")!;
    dialog.querySelector<HTMLInputElement>("input[name=name]")!.value = "Sam";
    dialog.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(dialog.querySelector("[role=alert]")!.textContent).toBe("Your name couldn't be changed. Try another."));
    expect(dialog.isConnected).toBe(true);
    expect(joins()).toEqual([]);
  });

  it("joins at once with an account that has a name", async () => {
    await submitJoin({ ...nameless, name: "Sam Rivera" });
    await vi.waitFor(() => expect(joins()).toHaveLength(1));
    expect(document.querySelector("dialog.join-name")).toBeNull();
    expect(app.call.mock.calls.some(([cmd]) => cmd === "auth_set_name")).toBe(false);
  });
  /** Join with `link` as `person`, the relay answering each guest_join with the next of `answers`. */
  async function joinAnswered(person: object, answers: (() => unknown)[]) {
    let account = person;
    app.call.mockImplementation(async (cmd: string, args: { name?: string }) => {
      if (cmd === "auth_person") return account;
      if (cmd === "auth_set_name") return (account = { ...account, name: args.name! });
      if (cmd === "guest_join") return answers.shift()!();
      return undefined;
    });
    const { loadPerson } = await import("./signin");
    await loadPerson();
    Object.assign(app.state, { role: "fresh" });
    const form = welcome(() => {}).querySelector<HTMLFormElement>("form")!;
    form.querySelector<HTMLTextAreaElement>("textarea[name=link]")!.value = link;
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await new Promise((r) => setTimeout(r));
  }
  const refused = () => {
    throw { kind: "name_needed", message: "Add your name to your account before you join: people in the project see it." };
  };
  const joined = () => view({ room: "0123456789abcdef0123456789abcdef" });

  it("asks when the relay finds no name it can show, then uses the same link", async () => {
    // A name this Mac read earlier, gone from the account since.
    await joinAnswered({ ...nameless, name: "Sam" }, [refused, joined]);
    const dialog = await vi.waitFor(() => document.querySelector<HTMLDialogElement>("dialog.join-name")!);
    expect(joins()).toHaveLength(1);
    dialog.querySelector<HTMLInputElement>("input[name=name]")!.value = "Sam Rivera";
    dialog.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(joins()).toHaveLength(2));
    const order = app.call.mock.calls.map(([cmd]) => cmd).filter((cmd) => cmd === "auth_set_name" || cmd === "guest_join");
    expect(order).toEqual(["guest_join", "auth_set_name", "guest_join"]);
    expect(joins()[1][1]).toEqual({ link, name: "Sam Rivera" });
    await vi.waitFor(() => expect(document.querySelector("dialog.join-name")).toBeNull());
  });

  it("joins nothing more when the person closes it after the relay asked", async () => {
    await joinAnswered({ ...nameless, name: "Sam" }, [refused, joined]);
    const dialog = await vi.waitFor(() => document.querySelector<HTMLDialogElement>("dialog.join-name")!);
    dialog.querySelector<HTMLButtonElement>(".join-name-cancel")!.click();
    await new Promise((r) => setTimeout(r));
    expect(joins()).toHaveLength(1);
    expect(document.querySelector("dialog.join-name")).toBeNull();
  });

  it("asks for a name that is only invisible characters, as the relay counts it", async () => {
    await submitJoin({ ...nameless, name: "\u200b\u2800" });
    expect(document.querySelector("dialog.join-name")).not.toBeNull();
    expect(joins()).toEqual([]);
  });
});

describe("opening a shared project with no name on the account", () => {
  const nameless = { user_id: "u1", name: "", email: "sam@example.com", org: null, org_name: null };
  async function signIn(person: object) {
    app.call.mockImplementation(async (cmd: string, args: { name?: string }) => {
      if (cmd === "auth_person") return person;
      if (cmd === "auth_set_name") return { ...person, name: args.name! };
      return undefined;
    });
    const { loadPerson } = await import("./signin");
    await loadPerson();
    Object.assign(app.state, { role: "guest", joined: [view({ room: "r" })], selected: "r" });
    return (await import("./guest")).askNameOnOpen;
  }
  /** Another project, then "r" again, each drawn. */
  const openedAgain = (ask: () => Promise<void>) => {
    app.state.selected = "other";
    void ask();
    app.state.selected = "r";
    void ask();
  };

  it("asks each time, and Not now leaves them in the project", async () => {
    const askNameOnOpen = await signIn(nameless);
    app.render.mockClear();
    void askNameOnOpen();
    const dialog = document.querySelector<HTMLDialogElement>("dialog.join-name")!;
    expect(dialog.querySelector("h2")!.textContent).toBe("Add your name");
    expect(dialog.textContent).toContain("can't tell who you are");
    dialog.querySelector<HTMLButtonElement>(".join-name-cancel")!.click();
    expect(dialog.querySelector(".join-name-cancel")!.textContent).toBe("Not now");
    await new Promise((r) => setTimeout(r));
    expect(document.querySelector("dialog.join-name")).toBeNull();
    expect(app.call.mock.calls.some(([cmd]) => cmd === "guest_leave")).toBe(false);
    // What waited for the ask, such as What's new, shows at this draw.
    expect(app.render).toHaveBeenCalled();
    openedAgain(askNameOnOpen);
    await vi.waitFor(() => expect(document.querySelector("dialog.join-name")).not.toBeNull());
  });

  it("asks about the project open at launch once what it waits on arrives, and once only until it is opened again", async () => {
    const askNameOnOpen = await signIn(nameless);
    // Drawn before the joined project has been read, and again once it has.
    app.state.joined = [];
    void askNameOnOpen();
    expect(document.querySelector("dialog.join-name")).toBeNull();
    app.state.joined = [view({ room: "r" })];
    void askNameOnOpen();
    await vi.waitFor(() => expect(document.querySelector("dialog.join-name")).not.toBeNull());
    document.querySelector<HTMLButtonElement>("dialog.join-name .join-name-cancel")!.click();
    await new Promise((r) => setTimeout(r));
    void askNameOnOpen();
    await new Promise((r) => setTimeout(r));
    expect(document.querySelector("dialog.join-name")).toBeNull();
    openedAgain(askNameOnOpen);
    await vi.waitFor(() => expect(document.querySelector("dialog.join-name")).not.toBeNull());
  });

  it.each([["Create", { mode: { kind: "add" } }], ["the Inbox", { mode: { kind: "inbox" } }], ["Settings", { mode: { kind: "settings" } }], ["People", { mode: { kind: "people" } }], ["setup", { setup: true }], ["a Create they signed in for", {}]])("waits while %s is on screen, then asks once in the project", async (page, over) => {
    const askNameOnOpen = await signIn(nameless);
    if (page === "a Create they signed in for") sessionStorage.setItem("yoke.web.createAfterSignIn", String(Date.now()));
    Object.assign(app.state, over);
    openedAgain(askNameOnOpen);
    expect(document.querySelector("dialog.join-name")).toBeNull();
    sessionStorage.clear();
    // Its row can be open for a new name.
    for (const mode of [{ kind: "rename", id: "r" }, { kind: "view" }]) {
      Object.assign(app.state, { mode, setup: false });
      void askNameOnOpen();
      expect(!!document.querySelector("dialog.join-name"), mode.kind).toBe(mode.kind === "rename");
      document.querySelector<HTMLButtonElement>("dialog.join-name .join-name-cancel")?.click();
      await new Promise((r) => setTimeout(r));
    }
  });

  it("keeps the name they type on their account", async () => {
    const askNameOnOpen = await signIn(nameless);
    const saved = askNameOnOpen();
    const dialog = document.querySelector<HTMLDialogElement>("dialog.join-name")!;
    expect(dialog.querySelector(".join-name-save")!.textContent).toBe("Save");
    dialog.querySelector<HTMLInputElement>("input[name=name]")!.value = "Sam Rivera";
    dialog.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await saved;
    expect(app.call.mock.calls.find(([cmd]) => cmd === "auth_set_name")![1]).toEqual({ expectedUser: "u1", name: "Sam Rivera" });
    expect(document.querySelector("dialog.join-name")).toBeNull();
  });

  it("asks nobody with a name, and nothing about a project shared with no one", async () => {
    let askNameOnOpen = await signIn({ ...nameless, name: "Sam" });
    void askNameOnOpen();
    expect(document.querySelector("dialog.join-name")).toBeNull();
    askNameOnOpen = await signIn(nameless);
    Object.assign(app.state, { role: "host", joined: [] });
    app.state.selected = "mine";
    void askNameOnOpen();
    expect(document.querySelector("dialog.join-name")).toBeNull();
  });

  it("asks on the server only when someone else is there, and never someone shut out", async () => {
    const askNameOnOpen = await signIn(nameless);
    const person = (id: string) => ({ id, name: "", photo: null, role: "owner", admitted: true, online: true });
    app.state.joined = [view({ room: "r", server: { requests: {}, mine: true, people: [person("u1")] } })];
    void askNameOnOpen();
    expect(document.querySelector("dialog.join-name")).toBeNull();
    app.state.joined = [view({ room: "r", removed: true })];
    void askNameOnOpen();
    expect(document.querySelector("dialog.join-name")).toBeNull();
    app.state.joined = [view({ room: "r", server: { requests: {}, mine: true, people: [person("u1"), person("u2")] } })];
    void askNameOnOpen();
    expect(document.querySelector("dialog.join-name")).not.toBeNull();
  });

  it("asks in each of several projects they joined, by that project's own people", async () => {
    const askNameOnOpen = await signIn(nameless);
    const me = { id: "u1", name: "", photo: null, role: "owner", admitted: true, online: true };
    app.state.joined = [view({ room: "alone", server: { requests: {}, mine: true, people: [me] } }), view({ room: "out", removed: true }), view({ room: "r" }), view({ room: "r2" })];
    for (const [room, asks] of [["alone", false], ["r", true], ["out", false], ["r2", true]] as const) {
      app.state.selected = room;
      void askNameOnOpen();
      expect(!!document.querySelector("dialog.join-name"), room).toBe(asks);
      document.querySelector<HTMLButtonElement>("dialog.join-name .join-name-cancel")?.click();
      await new Promise((r) => setTimeout(r));
    }
  });

  it("doesn't ask again when the host moves the open project to a new room", async () => {
    const askNameOnOpen = await signIn(nameless);
    void askNameOnOpen();
    document.querySelector<HTMLButtonElement>("dialog.join-name .join-name-cancel")!.click();
    await new Promise((r) => setTimeout(r));
    app.call.mockImplementation(async (cmd: string) => cmd === "app_mode" ? { rooms: [view({ room: "moved" })] } : null);
    (await import("./guest")).watchGuest();
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(app.state.selected).toBe("moved"));
    void askNameOnOpen();
    expect(document.querySelector("dialog.join-name")).toBeNull();
    // Opened again there, it asks as any project does.
    app.state.selected = "other";
    void askNameOnOpen();
    app.state.selected = "moved";
    void askNameOnOpen();
    expect(document.querySelector("dialog.join-name")).not.toBeNull();
  });

  it("waits for another dialog to close, though nothing is drawn then", async () => {
    const askNameOnOpen = await signIn(nameless);
    const other = document.body.appendChild(document.createElement("dialog"));
    other.showModal();
    void askNameOnOpen();
    expect(document.querySelectorAll("dialog").length).toBe(1);
    other.remove();
    await vi.waitFor(() => expect(document.querySelector("dialog.join-name")).not.toBeNull());
  });

  it("waits while someone is typing, and still comes when they leave a draft in the box", async () => {
    const askNameOnOpen = await signIn(nameless);
    vi.useFakeTimers();
    const box = document.body.appendChild(document.createElement("textarea"));
    const asked = () => document.querySelector("dialog.join-name") !== null;
    const key = () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "h", bubbles: true }));
    box.focus();
    // The first key, before its letter is in the box.
    key();
    void askNameOnOpen();
    expect(asked()).toBe(false);
    box.value = "hold on";
    // Each key starts the wait again.
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(4_000);
      expect(asked()).toBe(false);
      key();
    }
    vi.advanceTimersByTime(5_500);
    expect(asked()).toBe(true);
    expect(box.value).toBe("hold on");
  });

  it("doesn't wait for a box that only has the focus, empty or with an old draft", async () => {
    const askNameOnOpen = await signIn(nameless);
    const box = document.body.appendChild(document.createElement("textarea"));
    for (const draft of ["", "from yesterday"]) {
      box.value = draft;
      box.focus();
      openedAgain(askNameOnOpen);
      expect(document.querySelector("dialog.join-name")).not.toBeNull();
      document.querySelector<HTMLButtonElement>("dialog.join-name .join-name-cancel")!.click();
      await new Promise((r) => setTimeout(r));
    }
  });

  it("leaves the keyboard out of the name field, so a letter typed as it opens is no name", async () => {
    const askNameOnOpen = await signIn(nameless);
    document.body.appendChild(document.createElement("textarea")).focus();
    void askNameOnOpen();
    const dialog = document.querySelector<HTMLDialogElement>("dialog.join-name")!;
    expect(document.activeElement).toBe(dialog);
  });

  it("asks over a dialog that leaves the window usable, such as a live page", async () => {
    const askNameOnOpen = await signIn(nameless);
    const page = document.body.appendChild(document.createElement("dialog"));
    page.setAttribute("aria-modal", "false");
    page.show();
    void askNameOnOpen();
    expect(document.querySelector("dialog.join-name")).not.toBeNull();
  });
});

describe("welcome without the relay", () => {
  it("offers only hosting on this Mac while the relay doesn't answer, and Join once it does", () => {
    app.state.relayUp = false;
    const down = welcome(() => {});
    expect(down.textContent).not.toMatch(/Join|invite|room/i);
    expect(down.querySelector("form")).toBeNull();
    expect([...down.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Start a project"]);
    app.state.relayUp = true;
    const up = welcome(() => {});
    expect(up.querySelector("label")!.textContent).toBe("Have an invite link?");
    expect(up.querySelector(".first-run-say")!.textContent).toBe("Make a project and invite people to it, or join one you were invited to. You don't need agents to make one.");
  });

  it("joins on Return in the one-line link field", async () => {
    Object.assign(app.state, { role: "fresh", relayUp: true });
    const page = welcome(() => {});
    document.body.append(page);
    const sent = vi.fn((ev: Event) => (ev.preventDefault(), ev.stopPropagation()));
    page.addEventListener("submit", sent, { capture: true });
    const field = page.querySelector<HTMLTextAreaElement>("textarea[name=link]")!;
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    field.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true); // no line break in the link
    expect(sent).toHaveBeenCalledTimes(1);
    page.remove();
  });

  it("links to the handbook and the docs, and says where a link goes when it can't open", async () => {
    app.call.mockReset();
    app.call.mockRejectedValue(new Error("no browser"));
    const links = [...welcome(() => {}).querySelectorAll<HTMLAnchorElement>(".first-run-reading a")];
    expect(links.map((a) => a.href)).toEqual(["https://yoke.is/handbook/", "https://yoke.is/docs"]);
    links[1].click();
    expect(app.call).toHaveBeenCalledWith("open_url", { url: "https://yoke.is/docs" });
    await vi.waitFor(() => expect(links[1].textContent).toContain("Couldn't open it: yoke.is/docs"));
  });
});

describe("keepingFocus", () => {
  it("gives focus and caret back to a field moved by a render", async () => {
    const { keepingFocus } = await import("./dom");
    const input = document.createElement("input");
    input.value = "Sam Smith";
    const a = document.createElement("div");
    const b = document.createElement("div");
    document.body.append(a, b);
    a.append(input);
    input.focus();
    input.setSelectionRange(3, 3);
    keepingFocus(() => b.replaceChildren(input));
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([3, 3]);
  });

  it("gives focus back to any moved element, a caretless field too, but not over focus taken on purpose", async () => {
    const { keepingFocus } = await import("./dom");
    const a = document.createElement("div");
    const b = document.createElement("div");
    document.body.replaceChildren(a, b);
    try {
      const send = document.createElement("button");
      a.append(send);
      send.focus();
      keepingFocus(() => b.replaceChildren(send));
      expect(document.activeElement).toBe(send);

      const box = document.createElement("input");
      box.type = "checkbox";
      a.append(box);
      box.focus();
      keepingFocus(() => b.replaceChildren(box));
      expect(document.activeElement).toBe(box);

      const other = document.createElement("textarea");
      a.replaceChildren(other);
      keepingFocus(() => {
        b.replaceChildren(box);
        other.focus();
      });
      expect(document.activeElement).toBe(other);
    } finally {
      document.body.replaceChildren();
    }
  });
});

describe("choosing to host", () => {
  it("handles local setup failures and keeps the joined room when an Owner starts hosting", async () => {
    const start = vi.fn();
    const room = view({ access: "owner", admitted: true });
    const { viewerIn } = await import("./role");
    const { chat } = await import("./chat");
    const { becomeGuest } = await import("./guest");
    app.state.role = "fresh";
    becomeGuest(room);
    const addForms = (f: () => void) => h("div", {}, ...guestAddProject(f));
    const hostButton = () => addForms(start).querySelector<HTMLButtonElement>("button.btn")!;
    app.call.mockRejectedValueOnce({ kind: "failed", message: "disk full" });
    hostButton().click();
    await vi.waitFor(() => expect(addForms(start).textContent).toContain("disk full"));
    expect(stored.has("yoke.setupPending")).toBe(false);
    expect(hostButton().disabled).toBe(false);

    let done!: () => void;
    app.call.mockReturnValueOnce(new Promise<void>((r) => (done = r)));
    hostButton().click();
    // Quitting now still resumes setup at the next launch.
    expect(stored.get("yoke.setupPending")).toBe("1");
    expect(addForms(start).textContent).not.toContain("disk full");
    expect(hostButton().textContent).toBe("Starting…");
    expect(hostButton().disabled).toBe(true);
    done();
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    expect(setup.roleAtSetup).toBe("host"); // its first render is the checklist, not the welcome screen
    expect(app.state.joined).toEqual([room]);
    expect(viewerIn(room.room)).toMatchObject({ role: "guest", id: room.member });
    expect(chat.viewer.role).toBe("host");
    expect(app.call.mock.calls.some(([command]) => command === "add_project")).toBe(false);
  });
});

describe("an invite link Yoke was opened with", () => {
  it("fills the Join form on a first launch and joins only on the person's click", async () => {
    const { takeJoinLink } = await import("./guest");
    app.state.role = "fresh";
    app.call.mockReset();
    app.call.mockResolvedValue(undefined);
    app.call.mockResolvedValueOnce("yoke://join/abc#k=key&i=secret");
    await takeJoinLink();
    expect(app.call.mock.calls.map((c) => c[0])).toEqual(["take_join_link", "log_ui"]);
    const form = welcome(() => {});
    expect(form.querySelector<HTMLTextAreaElement>("textarea[name=link]")!.value).toBe("yoke://join/abc#k=key&i=secret");
  });

  it("shows the Join form before the relay answers, says so, and drops the note once it does", async () => {
    const { takeJoinLink } = await import("./guest");
    Object.assign(app.state, { role: "fresh", relayUp: false });
    app.call.mockReset();
    app.call.mockResolvedValue(undefined);
    app.call.mockResolvedValueOnce("yoke://join/abc#k=key&i=secret");
    await takeJoinLink();
    const waiting = welcome(() => {});
    expect(waiting.querySelector<HTMLTextAreaElement>("textarea[name=link]")!.value).toBe("yoke://join/abc#k=key&i=secret");
    expect(waiting.querySelector("[role=status]")!.textContent).toContain("hasn't reached its server yet");
    // The check's next try can be far off, so Join is open meanwhile: joining asks the relay itself.
    expect(waiting.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(false);
    // Clearing the field to paste another link doesn't take the form away.
    waiting.querySelector<HTMLTextAreaElement>("textarea[name=link]")!.value = "";
    expect(welcome(() => {}).querySelector("form")).not.toBeNull();
    app.state.relayUp = true;
    const up = welcome(() => {});
    expect(up.querySelector("form")).not.toBeNull();
    expect(up.querySelector("[role=status]")).toBeNull();
  });

  it("fills the Join form on a hosting Mac's Add project screen, above its own form, and joins only on the person's click", async () => {
    const { takeJoinLink } = await import("./guest");
    Object.assign(app.state, { role: "host", joined: [] });
    app.call.mockReset();
    app.call.mockResolvedValue(undefined);
    app.call.mockResolvedValueOnce("yoke://join/abc#k=key&i=secret");
    await takeJoinLink();
    expect(app.setMode).toHaveBeenLastCalledWith({ kind: "add" });
    expect(app.call.mock.calls.map((c) => c[0])).toEqual(["take_join_link", "log_ui"]);
    const own = document.createElement("form");
    const screen = addOrJoin(own);
    expect(screen[0].querySelector<HTMLTextAreaElement>("textarea[name=link]")!.value).toBe("yoke://join/abc#k=key&i=secret");
    expect(screen.at(-1)).toBe(own);
  });

  it("puts an invite to another project in the Join form while this Yoke is in one, on either kind of Mac", async () => {
    const { takeJoinLink, guestAddProject, addOrJoin } = await import("./guest");
    const link = `yoke://join/harbor-two/owner/${"b".repeat(32)}#k=key&i=secret`;
    for (const role of ["guest", "host"]) {
      Object.assign(app.state, { role, joined: [view({})], projects: [{ id: "r", name: "Rocket" }] });
      app.setMode.mockClear();
      document.querySelector(".toast")?.remove();
      app.call.mockReset();
      app.call.mockResolvedValue(undefined);
      app.call.mockResolvedValueOnce(link);
      await takeJoinLink();
      expect(app.setMode.mock.calls).toEqual([[{ kind: "add" }]]);
      expect(document.querySelector(".toast")).toBeNull();
      const [form] = role === "guest" ? guestAddProject(() => {}) : addOrJoin(document.createElement("form"));
      expect(form.querySelector<HTMLTextAreaElement>("textarea[name=link]")!.value).toBe(link);
      expect(form.textContent).not.toContain("Leave");
      // Joining is still the person's click, and nothing they are in is left for it.
      expect(app.call.mock.calls.map((c) => c[0])).toEqual(["take_join_link", "log_ui"]);
      expect(app.state.joined).toEqual([view({})]);
    }
  });

  it("logs the room and what it did with the link, never the key, secret or token", async () => {
    const { takeJoinLink } = await import("./guest");
    const room = "0123456789abcdef0123456789abcdef";
    const logged = [];
    for (const [role, joined] of [["fresh", null], ["host", null], ["host", "another"], ["guest", "another"], ["guest", room]]) {
      app.state.role = role!;
      app.state.joined = joined ? [view({ room: joined })] : [];
      app.call.mockReset();
      app.call.mockResolvedValue(undefined);
      app.call.mockResolvedValueOnce(`yoke://join/${room}#i=secret&w=token&k=key`);
      await takeJoinLink();
      logged.push(...app.call.mock.calls.filter((c) => c[0] === "log_ui").map((c) => c[1].line));
    }
    expect(logged).toEqual([
      "invite link for room 01234567: put in the Join form",
      "invite link for room 01234567: put in the Join form",
      "invite link for room 01234567: put in the Join form",
      "invite link for room 01234567: put in the Join form",
      "invite link for room 01234567: already joined, so opened the project",
    ]);
    expect(app.select).toHaveBeenCalledWith(room);
  });

  it("opens the joined project from a readable deep link and logs its room prefix", async () => {
    const { takeJoinLink } = await import("./guest");
    const room = "0123456789abcdef0123456789abcdef";
    Object.assign(app.state, { role: "guest", joined: [view({ room })], projects: [{ id: room, name: "Studio" }] });
    document.querySelector(".toast")?.remove();
    app.select.mockClear();
    app.call.mockReset();
    app.call.mockResolvedValue(undefined);
    app.call.mockResolvedValueOnce(`yoke://join/deadbeef-studio/viewer/${room.toUpperCase()}///#i=secret&w=token`);
    await takeJoinLink();
    expect(app.select).toHaveBeenCalledWith(room);
    // The person expected a new project: say this link is for one already here.
    expect(document.querySelector(".toast")?.textContent).toContain("You're already in Studio. Yoke opened it.");
    expect(app.call.mock.calls).toEqual([
      ["take_join_link"],
      ["log_ui", { line: "invite link for room 01234567: already joined, so opened the project" }],
    ]);
  });

  it("offers to rejoin the joined project the link opens when it no longer lets this guest in", async () => {
    const { takeJoinLink } = await import("./guest");
    const room = "0123456789abcdef0123456789abcdef";
    const link = `yoke://join/studio/owner/${room}#i=secret&w=token`;
    const open = async (over: object) => {
      Object.assign(app.state, { role: "host", joined: [view({ room, ...over })], projects: [{ id: room, name: "Studio" }] });
      document.querySelector(".toast")?.remove();
      document.querySelector("dialog")?.remove();
      app.select.mockClear();
      app.call.mockReset();
      app.call.mockImplementation(async (cmd: string) => (cmd === "take_join_link" ? link : cmd === "guest_join" ? view({ room }) : undefined));
      await takeJoinLink();
      expect(app.select).toHaveBeenCalledWith(room);
      return document.querySelector("dialog");
    };
    const joins = () => app.call.mock.calls.filter(([cmd]) => cmd === "guest_join");
    for (const over of [{ removed: true, revoked: true }, { removed: true, left_org: true }, { not_let_in: true }, { other_account: true }]) {
      const ask = (await open(over))!;
      expect(ask.textContent).toContain("Rejoin Studio?");
      expect(joins()).toEqual([]);
      [...ask.querySelectorAll("button")].find((b) => b.textContent === "Rejoin")!.click();
      await vi.waitFor(() => expect(app.state.joined).toEqual([view({ room })]));
      expect(joins()).toEqual([["guest_join", expect.objectContaining({ link })]]);
      await new Promise((r) => setTimeout(r));
    }
    // An invite that no longer works says why, and the project stays as it was.
    const ask = (await open({ not_let_in: true }))!;
    app.call.mockImplementation(async () => Promise.reject({ message: "This invite was already used." }));
    [...ask.querySelectorAll("button")].find((b) => b.textContent === "Rejoin")!.click();
    await vi.waitFor(() => expect(document.querySelector(".toast")?.textContent).toBe("This invite was already used."));
    expect(app.state.joined).toMatchObject([{ not_let_in: true }]);
    // A room that is gone takes no invite.
    expect(await open({ removed: true, deleted: true })).toBeNull();
    expect(document.querySelector(".toast")?.textContent).toContain("Studio no longer lets you in. Leave it from the top of its chat, then ask the owner for a new invite.");
  });

  it("in the browser, says how to get back in to a project that no longer lets this guest in", async () => {
    platform.browser = true;
    try {
      const { takeJoinLink } = await import("./guest");
      const room = "0123456789abcdef0123456789abcdef";
      for (const [fragment, said] of [["k=key&i=secret", "To come back, leave it from the top of its chat, then open this link again."], ["i=secret&w=token", "Studio no longer lets you in."]]) {
        Object.assign(app.state, { role: "host", joined: [view({ room, removed: true })], projects: [{ id: room, name: "Studio" }] });
        app.call.mockReset();
        app.call.mockResolvedValue(undefined);
        app.call.mockResolvedValueOnce(`yoke://join/studio/owner/${room}#${fragment}`);
        await takeJoinLink();
        expect([...document.querySelectorAll(".toast")].at(-1)?.textContent).toContain(said);
        expect(document.querySelector("dialog")).toBeNull();
      }
    } finally {
      platform.browser = false;
    }
  });

  it("does nothing when Yoke wasn't opened with one", async () => {
    const { takeJoinLink } = await import("./guest");
    app.state.role = "fresh";
    app.render.mockReset();
    app.call.mockReset();
    app.call.mockResolvedValueOnce(null);
    await takeJoinLink();
    expect(app.render).not.toHaveBeenCalled();
  });
});

describe("watching for invite links", () => {
  it("takes the link Yoke was opened with only once it is listening for the next", async () => {
    const { listen } = await import("@tauri-apps/api/event");
    const { watchJoinLinks } = await import("./guest");
    let listening!: () => void;
    let onLink!: (e: never) => void;
    vi.mocked(listen).mockImplementationOnce((_, handler) => {
      onLink = handler;
      return new Promise((ok) => {
        listening = () => ok(() => {});
      });
    });
    app.call.mockReset();
    app.call.mockResolvedValue(null);
    const watched = watchJoinLinks();
    await Promise.resolve();
    expect(app.call).not.toHaveBeenCalled();
    listening();
    await watched;
    expect(app.call.mock.calls.map((c) => c[0])).toEqual(["take_join_link"]);
    onLink({ payload: "" } as never);
    await vi.waitFor(() => expect(app.call.mock.calls.map((c) => c[0])).toEqual(["take_join_link", "take_join_link"]));
  });
});

describe("the web app, with a project still on a Mac picked while another opens", () => {
  const garden = { project: "g".repeat(32), name: "Garden", role: "viewer", host: "Hana", admitted: true };
  const shed = { ...garden, project: "s".repeat(32), name: "Shed" };
  const shop = { ...garden, project: "f".repeat(32), name: "Flower shop", host: "Dana", onServer: false };

  /** The window on the real bridge, with a stand-in server that holds back Shed's answer. */
  async function picked(openFirst: boolean, outAtOnce = false) {
    const { IDBFactory } = await import("fake-indexeddb");
    const { BrowserStore } = await import("./web/store");
    const { createGuestBridge } = await import("./web/tauri");
    const { listen } = await import("@tauri-apps/api/event");
    const guest = await import("./guest");
    const store = await BrowserStore.open(new IDBFactory());
    await store.signIn({ sub: "A", name: "Alice", signedIn: true });
    const sockets = new Map<string, WebSocket>();
    let projects: object[] = [garden, shed, shop];
    let answer: (() => void) | undefined;
    const bridge = createGuestBridge(store, {
      token: async () => "A", persist: async () => {}, changed: () => {}, stale: () => {}, now: () => Date.now(),
      socket: (url: string) => {
        const ws = { send() {}, close() {} } as unknown as WebSocket;
        sockets.set(url.includes(shed.project) ? "Shed" : "Garden", ws);
        if (outAtOnce && url.includes(shed.project)) queueMicrotask(() => ws.onclose!({ code: 4003 } as CloseEvent));
        return ws;
      },
      fetch: (async (url: string) => {
        if (url.endsWith("/api/projects")) return Response.json({ projects, invites: [] });
        if (url.includes(shed.project) && !answer) await new Promise<void>((r) => (answer = r));
        return Response.json({ seq: 1, host: "hana", channels: [], tasks: [], requests: [], leases: [], members: [], messages: [] });
      }) as typeof fetch,
    }, () => "A", "https://yoke.is", ["https://yoke.is"]);
    platform.browser = true;
    app.call.mockImplementation((cmd: string, args?: Record<string, unknown>) => bridge.invoke(cmd, args));
    vi.mocked(listen).mockImplementation((event, handler) => bridge.listen(event, handler as never) as never);
    app.select.mockImplementation((id: string) => void (app.state.selected = id));
    Object.assign(app.state, { role: "fresh", projects: await bridge.invoke("list_projects") });
    guest.setBrowserStart(() => guest.watchGuest());
    if (openFirst) await guest.openBrowserRoom(garden.project);
    const opening = guest.openBrowserRoom(shed.project);
    await vi.waitFor(() => expect(answer).toBeDefined());
    guest.showLater(shop.project);
    return {
      /** Shed has opened, and the window has read all it asked for. */
      opened: async () => { answer!(); await opening; await Promise.all(app.call.mock.results.map((r) => r.value)); },
      takeOut: (name: string) => {
        projects = projects.filter((p) => (p as typeof shed).name !== name);
        sockets.get(name)!.onclose!({ code: 4003 } as CloseEvent);
      },
      end: () => { bridge.dispose(); store.db.close(); sessionStorage.clear(); },
    };
  }
  const listed = () => (app.state.projects as { name: string }[]).map((p) => p.name);
  const toasts = () => [...document.querySelectorAll(".toast")].map((t) => t.textContent);

  it.each([
    { first: "with another open before it", openFirst: true },
    { first: "as the first one opened", openFirst: false },
  ])("says when they are taken out of the one that opened behind it, $first", async ({ openFirst }) => {
    const f = await picked(openFirst);
    try {
      await f.opened();
      expect(app.state).toMatchObject({ selected: shop.project, joined: [{ room: shed.project }] });
      expect(toasts()).toEqual([]);
      f.takeOut("Shed");
      await vi.waitFor(() => expect(toasts()).toEqual(["You're no longer in Shed."]));
      expect(listed()).toEqual(["Garden", "Flower shop"]);
      expect(app.state).toMatchObject({ selected: shop.project, joined: [] });
    } finally { f.end(); }
  });

  it("says so too when they were taken out just as it opened", async () => {
    const f = await picked(true, true);
    try {
      await f.opened();
      await vi.waitFor(() => expect(toasts()).toEqual(["You're no longer in Shed."]));
      expect(app.state).toMatchObject({ selected: shop.project, joined: [] });
    } finally { f.end(); }
  });
});

describe("a room forgotten in another browser tab", () => {
  it.each([
    { active: false, selected: "next", roleAfter: "guest", selectionAfter: "next" },
    { active: true, selected: "r", roleAfter: "fresh", selectionAfter: null },
  ])("clears only the forgotten room when it is active: $active", async ({ selected, roleAfter, selectionAfter }) => {
    const { listen } = await import("@tauri-apps/api/event");
    const { watchJoinLinks } = await import("./guest");
    const { chat } = await import("./chat");
    const { keepList, lastList } = await import("./beadLists");
    let forgotten!: (e: { payload: { room: string } }) => void;
    vi.mocked(listen).mockImplementation(async (event, handler) => {
      if (event === "guest-forgotten") forgotten = handler as typeof forgotten;
      return () => {};
    });
    platform.browser = true;
    const previous = { ...app.state };
    try {
      const oldProject = { id: "r", folder: "" };
      const keptProject = { id: "next", folder: "" };
      const joined = view({ room: selected });
      Object.assign(app.state, { role: "guest", selected, joined: [joined], projects: [oldProject, keptProject], status: new Map([["r", "loading"], ["next", "loading"]]), beads: new Map([["r", true], ["next", true]]) });
      app.call.mockReset();
      app.call.mockResolvedValue(null);
      chat.threads.set("r", []);
      chat.threads.set("next", []);
      keepList(oldProject, []);
      keepList(keptProject, []);

      await watchJoinLinks();
      expect(forgotten).toBeDefined();
      const { keepSettingsDraft, settingsDraft } = await import("./settingsDrafts");
      keepSettingsDraft("library-paste:r", "Notes");
      keepSettingsDraft("library-paste:next", "Theirs");
      forgotten({ payload: { room: "r" } });
      expect([settingsDraft("library-paste:r"), settingsDraft("library-paste:next")]).toEqual([undefined, "Theirs"]);
      keepSettingsDraft("library-paste:next", null);

      expect(app.state.projects).toEqual([keptProject]);
      expect(app.state.role).toBe(roleAfter);
      expect(app.state.selected).toBe(selectionAfter);
      expect(app.state.joined).toEqual(selectionAfter ? [joined] : []);
      expect([...app.state.status.keys()]).toEqual(["next"]);
      expect([...app.state.beads.keys()]).toEqual(["next"]);
      expect(chat.threads.has("r")).toBe(false);
      expect(chat.threads.has("next")).toBe(true);
      expect(lastList(oldProject)).toBeUndefined();
      expect(lastList(keptProject)).toEqual([]);
      expect(app.call.mock.calls.map(([command]) => command)).toEqual(["take_join_link"]);
    } finally {
      platform.browser = false;
      Object.assign(app.state, previous);
      chat.threads.delete("r");
      chat.threads.delete("next");
    }
  });

  it("takes the unsent words on that room's cards, and leaves another room's", async () => {
    const { listen } = await import("@tauri-apps/api/event");
    const { watchJoinLinks } = await import("./guest");
    const { cardDraft, keepCardDraft } = await import("./cardDrafts");
    let forgotten!: (e: { payload: { room: string } }) => void;
    vi.mocked(listen).mockImplementation(async (event, handler) => {
      if (event === "guest-forgotten") forgotten = handler as typeof forgotten;
      return () => {};
    });
    platform.browser = true;
    Object.assign(app.state, { selected: "next", joined: [view({ room: "r" }), view({ room: "next" })], projects: [{ id: "r", folder: "" }, { id: "next", folder: "" }] });
    app.call.mockResolvedValue(null);
    keepCardDraft("r", "yoke-1", "Ship it on Friday");
    keepCardDraft("next", "yoke-1", "Wait for the tests");

    await watchJoinLinks();
    forgotten({ payload: { room: "r" } });

    expect(cardDraft("r", "yoke-1")).toBe("");
    expect(cardDraft("next", "yoke-1")).toBe("Wait for the tests");
  });

  it.each([
    { how: "was left", why: undefined, after: "settings" },
    { how: "refused the join it was finishing", why: "This invite has expired.", after: "view" },
  ])("shows $after over an open Settings when the room behind another project $how", async ({ why, after }) => {
    const { listen } = await import("@tauri-apps/api/event");
    const { watchJoinLinks } = await import("./guest");
    let forgotten!: (e: { payload: { room: string; why?: string } }) => void;
    vi.mocked(listen).mockImplementation(async (event, handler) => {
      if (event === "guest-forgotten") forgotten = handler as typeof forgotten;
      return () => {};
    });
    platform.browser = true;
    Object.assign(app.state, { role: "guest", selected: "next", joined: [view({ room: "r" })], projects: [{ id: "r", folder: "" }, { id: "next", folder: "" }], mode: { kind: "settings" } });
    app.call.mockResolvedValue(null);

    await watchJoinLinks();
    forgotten({ payload: { room: "r", why } });

    // The reason shows in the Join form, which Settings would hide.
    expect(app.state).toMatchObject({ joined: [], selected: "next", mode: { kind: after } });
  });
});

describe("tasks that concern the guest", () => {
  let frame!: () => void;
  const asked = () => app.call.mock.calls.filter(([cmd]) => cmd === "room_task_changes");
  /** `n` frames, one a second. */
  const frames = async (n: number) => {
    for (let i = 0; i < n; i++) {
      frame();
      await vi.advanceTimersByTimeAsync(1_000);
    }
  };
  beforeEach(async () => {
    const { listen } = await import("@tauri-apps/api/event");
    const { watchGuest } = await import("./guest");
    vi.mocked(listen).mockImplementation(async (event, handler) => {
      if (event === "guest-changed") frame = handler as never;
      return () => {};
    });
    watchGuest();
    vi.useFakeTimers();
    stored.clear();
    Object.assign(app.state, { projects: [], mode: { kind: "view" }, joined: [view({ admitted: true })] });
    app.call.mockReset();
    app.call.mockImplementation(async (cmd: string) => (cmd === "guest_view" ? view({ admitted: true }) : []));
  });
  afterEach(() => void vi.useRealTimers());

  it("are told once all that was missed while away is in, not frame by frame", async () => {
    await frames(5);
    expect(asked()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asked()).toEqual([["room_task_changes", { id: "r", first: true }]]);
  });

  it("are told within 10 s in a room that is never quiet", async () => {
    await frames(9);
    expect(asked()).toEqual([]);
    await frames(1);
    expect(asked()).toHaveLength(1);
  });

  it("aren't told of a message to their own agent that was answered while the chat was read", async () => {
    const heard = vi.fn();
    vi.doMock("./attention", async (real) => ({ ...(await real<object>()), tellAboutRequest: heard }));
    vi.resetModules();
    const { watchGuest } = await import("./guest");
    watchGuest();
    const ask = (id: string, waiting: boolean) => ({ id, member: "m-kim", name: "Kim", agent: "finch", text: "Look", at: Date.now() + 60_000, waiting });
    let reads = 0;
    app.call.mockImplementation(async (cmd: string) => (cmd === "guest_view" ? view({ admitted: true, agent_asks: [ask("a1", reads++ === 0), ask("a2", true)] }) : []));
    try {
      await frames(1);
      expect(reads).toBeGreaterThan(1);
      expect(heard).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock("./attention");
    }
  });

  it("aren't told to someone who turns out to be removed", async () => {
    await frames(1);
    app.call.mockImplementation(async (cmd: string) => (cmd === "guest_view" ? view({ admitted: true, removed: true }) : []));
    await frames(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(asked()).toEqual([]);
  });

  it("are looked for again when the guest is back at the window", async () => {
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(asked()).toHaveLength(1);
  });

  it("files a message that comes while the thread is read, by channels read after it", async () => {
    const { chat } = await import("./chat");
    const said = { type: "sent", id: "secret", at: 1, to: "r", label: "AD", text: "Let us settle the icon." };
    const channels = { channels: [{ id: "general", name: "General" }, { id: "c-plans", name: "plans" }], placed: { secret: "c-plans" }, names: {} };
    // The host's hand-out, which opens the message, lands between the two reads.
    let landed = false;
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd === "guest_view") return view({ admitted: true, ...(landed ? { channels } : {}) });
      if (cmd === "chat_history") { landed = true; return [said]; }
      return [];
    });
    const drawn: unknown[] = [];
    app.render.mockImplementation(() => void drawn.push([chat.threads.get("r")?.length, (app.state.joined as { channels?: unknown }[])[0].channels]));
    frame();
    await vi.advanceTimersByTimeAsync(0);
    expect(drawn).toEqual([[1, channels]]);
  });

  it("ignores a guest view that resolves after another project was joined", async () => {
    let finish!: (result: ReturnType<typeof view>) => void;
    app.call.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    frame();
    const next = view({ room: "next", admitted: true });
    app.state.joined = [next];
    finish(view({ admitted: true }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(app.state.joined).toEqual([next]);
    expect(asked()).toEqual([]);
  });
});

describe("pending turns", () => {
  // Drawing a message reads who its @-mentions can name.
  beforeEach(() => { app.call.mockResolvedValue(null); });

  // A guest's reply waits in the room outbox until the host acknowledges it; while it waits it
  // still shows the message it quotes, not an empty selection line.
  it("shows a queued reply's quote", () => {
    app.state.role = "guest";
    const context = encodeReply({ id: "msg-1", source: "e1", from: "AD", text: "Can we ship Friday?" });
    app.state.joined = [view({ room: "p", admitted: true, host_online: false, outbox: [{ id: "o1", at: 1, text: "Yes, Friday works", context }] })];
    const project = { id: "p", name: "Yoke", folder: "/", kitchen: { host: "local", name: "p" } };
    const el = pendingTurns(project as never)[0];
    expect(el.textContent).toContain("Can we ship Friday?");
    expect(el.textContent).not.toContain("Selected:");
  });

  it.each([null, "waiting", "held", "refused"])("draws a message's picture and words as the thread will while it is %s, never as picture data", (status) => {
    app.state.role = "guest";
    const picture = "data:image/png;base64,iVBORw0KGgo=";
    const project = { id: "p", name: "Yoke", folder: "/", kitchen: { host: "local", name: "p" } };
    const drawn = (text: string) => {
      app.state.joined = [view({ room: "p", admitted: true, host_online: true, outbox: [{ id: "o1", at: 1, text, ack: status && { status } }] })];
      return pendingTurns(project as never)[0].querySelector(".bubble")!;
    };
    const said = drawn(`Look at **this**\n\n![shot.png](${picture})`);
    expect(said.querySelector("strong")?.textContent).toBe("this");
    expect([...said.querySelectorAll("img")].map((i) => i.getAttribute("src"))).toEqual([picture]);
    expect(said.textContent).toBe("Look at thisshot.png");
    // With no words typed, the picture is the whole message.
    const alone = drawn(`![shot.png](${picture})`);
    expect(alone.querySelectorAll("img")).toHaveLength(1);
    expect(alone.textContent).toBe("shot.png");
    // A file it names shows by name, with no link to this Mac's Finder.
    const filed = drawn(`Look\n\nAttached:\n- /tmp/yoke/shot.png\n\n![shot.png](${picture})`);
    expect(filed.querySelector(".attach-strip.sent img")?.getAttribute("src")).toBe(picture);
    expect(filed.textContent).toBe("Lookshot.png");
    expect(filed.querySelector("button.attach-caption")).toBeNull();
  });

  it("draws a queued message's heading and bold, as it will show once sent", () => {
    app.state.role = "guest";
    app.state.joined = [view({ room: "p", admitted: true, host_online: false, outbox: [{ id: "o1", at: 1, text: "## Testing\n**now**" }] })];
    const project = { id: "p", name: "Yoke", folder: "/", kitchen: { host: "local", name: "p" } };
    const bubble = pendingTurns(project as never)[0].querySelector(".bubble")!;
    expect([bubble.querySelector("h4")?.textContent, bubble.querySelector("strong")?.textContent, bubble.textContent]).toEqual(["Testing", "now", "Testingnow"]);
  });

  it("opens your side panel from your picture or name on a message that waits", async () => {
    const { personPanelOpen } = await import("./components/personPanel");
    app.state.role = "guest";
    app.state.joined = [view({ room: "p", admitted: true, host_online: false, outbox: [{ id: "o1", at: 1, text: "Yes, Friday works" }] })];
    const project = { id: "p", name: "Yoke", folder: "/", kitchen: { host: "local", name: "p" } };
    const you = { id: (app.state.joined[0] as { member: string }).member, name: "", role: "guest" } as const;
    for (const open of [".person-face", ".person-pill"]) {
      expect(personPanelOpen("p", you)).toBe(false);
      for (const now of [true, false]) {
        pendingTurns(project as never)[0].querySelector<HTMLElement>(`.who > ${open}`)!.click();
        expect(personPanelOpen("p", you)).toBe(now);
      }
    }
  });

  it("names the channel a message was written for once that channel is gone", () => {
    app.state.role = "guest";
    const channels = (list: object[]) => ({ channels: [{ id: "general", name: "General", at: 0 }, ...list], placed: {}, names: {} });
    const outbox = [{ id: "o1", at: 1, text: "Our secret", channel: "c1", ack: { status: "refused", error: "That channel is gone. Choose another one." } }];
    const project = { id: "gone", name: "Yoke", folder: "/", kitchen: { host: "local", name: "p" } };
    app.state.joined = [view({ room: "gone", admitted: true, outbox, channels: channels([{ id: "c1", name: "secret", at: 1 }]) })];
    // In its own channel, so not in General, where the chat is.
    expect(pendingTurns(project as never)).toEqual([]);
    app.state.joined = [view({ room: "gone", admitted: true, outbox, channels: channels([]) })];
    const said = pendingTurns(project as never)[0].textContent;
    expect(said).toContain("Our secret");
    expect(said).toContain("Written for secret, not for this channel. Not sent: That channel is gone.");
  });

  const here = { id: "r", name: "Yoke", folder: "/", kitchen: { host: "local", name: "p" } } as never;
  const drawn = () => pendingTurns(here).map((el) => [el.querySelector(".working")!.textContent, el.classList.contains("saved")]);
  const AWAY = (what: string) => `Saved. It goes to the owner when they're back. You can keep sending, or close ${what}. If they're away more than a day, open Yoke again so it still goes.`;
  const CUT = (where: string) => `Saved ${where}. It goes once Yoke is open and can reach the project. You can keep sending.`;

  it.each([
    ["Yoke for Mac", false, "Yoke", "on this Mac"],
    ["the web app", true, "this tab", "in this browser"],
  ])("says in %s that a message waiting for the host or the project is saved, in full under the newest only", (_, browser, what, where) => {
    platform.browser = browser;
    app.state.role = "guest";
    const outbox = [{ id: "o1", at: 1, text: "First" }, { id: "o2", at: 2, text: "Second", ack: null }];
    app.state.joined = [view({ admitted: true, host_online: false, outbox })];
    expect(drawn()).toEqual([["Saved", true], [AWAY(what), true]]);
    app.state.joined = [view({ admitted: true, host_online: true, connected: false, outbox })];
    expect(drawn()).toEqual([["Saved", true], [CUT(where), true]]);
    // One the host refused stays marked as not sent, and the newest that waits still says it all.
    app.state.joined = [view({ admitted: true, host_online: false, outbox: [...outbox, { id: "o3", at: 3, text: "Third", ack: { status: "refused", error: "no" } }] })];
    expect(drawn()).toEqual([["Saved", true], [AWAY(what), true], ["Not sent: no · Dismiss", false]]);
    platform.browser = false;
  });

  it("names the owner in what it says of a message that waits, once their name is known", () => {
    app.state.role = "guest";
    const outbox = [{ id: "o1", at: 1, text: "First" }];
    const named = { admitted: true, host: { name: "Ada" }, outbox };
    app.state.joined = [view({ ...named, host_online: false })];
    expect(drawn()).toEqual([["Saved. It goes to Ada when they're back. You can keep sending, or close Yoke. If they're away more than a day, open Yoke again so it still goes.", true]]);
    app.state.joined = [view({ ...named, removed: true })];
    expect(drawn()).toEqual([["Ada may not have got this", false]]);
    app.state.joined = [view({ ...named, admitted: false })];
    expect(drawn()).toEqual([["Waiting for Ada to let you in", false]]);
  });

  it("doesn't call a message saved while it is being sent, waits for Admit, or on Yoke's server, which keeps none", () => {
    app.state.role = "guest";
    const outbox = [{ id: "o1", at: 1, text: "First" }];
    app.state.joined = [view({ admitted: true, host_online: true, outbox })];
    expect(drawn()).toEqual([["Sending…", false]]);
    app.state.joined = [view({ admitted: false, host_online: false, outbox })];
    expect(drawn()).toEqual([["Waiting for the owner to let you in", false]]);
    app.state.joined = [view({ admitted: true, connected: false, host_online: false, server: { requests: [], mine: false, people: [], at: null }, outbox })];
    expect(drawn()).toEqual([["Not sent yet: it goes when the project is reachable", false]]);
  });

  it.each([{ removed: true }, { removed: true, deleted: true }, { removed: true, left_org: true }])("promises nothing to someone shut out: %o", (out) => {
    app.state.role = "guest";
    app.state.joined = [view({ admitted: true, connected: false, ...out, outbox: [{ id: "o1", at: 1, text: "First" }] })];
    expect(drawn()).toEqual([["The owner may not have got this", false]]);
  });

  it.each([{ other_account: true }, { not_let_in: true }])("doesn't say to keep sending while the project isn't letting this account in: %o", (out) => {
    app.state.role = "guest";
    app.state.joined = [view({ admitted: true, connected: false, ...out, outbox: [{ id: "o1", at: 1, text: "First" }] })];
    expect(drawn()).toEqual([["Not sent yet: it goes when the project is reachable", false]]);
  });

  it("says a saved message goes after Resume while everything is stopped, when nothing more can be sent", async () => {
    // The copy of the module this test's guest.ts reads.
    const { observeStop } = await import("./stopSignal");
    app.state.role = "guest";
    app.state.joined = [view({ admitted: true, connected: false, outbox: [{ id: "o1", at: 1, text: "First" }] })];
    observeStop(true);
    expect(drawn()).toEqual([["Saved on this Mac. It goes after you press Resume.", true]]);
    observeStop(false);
    expect(drawn()).toEqual([[CUT("on this Mac"), true]]);
  });

  it("says the owner declined a message, whichever words the answer came in", () => {
    app.state.role = "guest";
    const project = { id: "p", name: "Yoke", folder: "/", kitchen: { host: "local", name: "p" } };
    for (const error of ["the host declined it", "the owner declined it"]) {
      app.state.joined = [view({ room: "p", admitted: true, outbox: [{ id: "o1", at: 1, text: "Ship it", ack: { status: "refused", error } }] })];
      expect(pendingTurns(project as never)[0].textContent).toContain("Not sent: the owner declined it");
    }
  });

  it("puts a message to an Owner's own agent that is refused later back in the box once that is empty", async () => {
    const project = { id: "r", name: "Yoke", folder: "/", kitchen: { host: "local", name: "p" } };
    const { composer } = await import("./components/composer");
    const m = { id: "o1", at: 1, text: "@finch check the page", agent: { member: "m-dana", name: "finch" } };
    const row = () => pendingTurns(project as never)[0];
    const press = (name: string) => [...row().querySelectorAll("button")].find((b) => b.textContent === name);
    Object.assign(app.state, { projects: [project], selected: "r", joined: [view({ admitted: true, access: "collaborator", host_online: true, outbox: [{ ...m, ack: null }] })] });
    app.call.mockResolvedValue(null);
    document.body.replaceChildren(composer(project as never));
    const box = () => document.querySelector<HTMLTextAreaElement>(".vc-text")!;
    expect(press("Edit")).toBeUndefined();
    const refused = { ...m, ack: { status: "refused", error: "finch isn't in this project any more." } };
    app.state.joined = [view({ admitted: true, access: "collaborator", host_online: true, outbox: [refused] })];
    box().value = "Something new";
    box().dispatchEvent(new Event("input", { bubbles: true }));
    // After other words it would no longer start with its agent's name, and go to the Concierge.
    press("Edit")!.click();
    expect(box().value).toBe("Something new");
    expect(document.body.textContent).toContain("Send or clear what's in the channel's message box first, then press Edit.");
    expect(app.call).not.toHaveBeenCalledWith("guest_dismiss", expect.anything());
    box().value = "";
    box().dispatchEvent(new Event("input", { bubbles: true }));
    press("Edit")!.click();
    expect(box().value).toBe("@finch check the page");
    // Only once the box has the words does the row that kept them go.
    expect(app.call).toHaveBeenCalledWith("guest_dismiss", { id: "r", msg: "o1" });
    // Someone with no box to put them in gets none, and the project's own agents' messages stay as they were.
    for (const shut of [{ access: "viewer" }, { access: "collaborator", removed: true }]) {
      app.state.joined = [view({ admitted: true, outbox: [refused], ...shut })];
      expect(press("Edit")).toBeUndefined();
      expect(press("Dismiss")).toBeDefined();
    }
    app.state.joined = [view({ admitted: true, access: "collaborator", outbox: [{ ...refused, agent: undefined }] })];
    expect(press("Edit")).toBeUndefined();
  });

  // Held for the host's approval, a message waits on the host, not on whoever wrote last.
  it("says a message held for approval waits on the host, without blaming another person's message", async () => {
    app.state.role = "guest";
    const { chat } = await import("./chat");
    chat.viewer = { id: "m1", name: "Sam", role: "guest" };
    const now = Date.now();
    chat.threads.set("p", [{ type: "sent", id: "d1", at: now - 60_000, text: "Ship it", to: "p", label: "Concierge", author: { id: "", name: "DROdio", role: "host" } }]);
    app.state.joined = [view({ room: "p", admitted: true, host_online: true, outbox: [{ id: "o1", at: now, text: "Can I help?", ack: { status: "held" } }] })];
    const project = { id: "p", name: "Yoke", folder: "/", kitchen: { host: "local", name: "p" } };
    const line = pendingTurns(project as never)[0].querySelector(".working")!.textContent;
    expect(line).toBe("Waiting for the owner's approval");
  });

  it("says why a held message waits when its agent took its day's requests from other people", async () => {
    app.state.role = "guest";
    const now = Date.now();
    const error = "app has taken 50 requests from other people today on Dan's own subscription. It takes more tomorrow, or when Dan raises or turns off the limit in Settings, under Autonomy.";
    app.state.joined = [view({ room: "p", admitted: true, host_online: true, outbox: [{ id: "o1", at: now, text: "Can I help?", ack: { status: "held", error } }] })];
    const project = { id: "p", name: "Yoke", folder: "/", kitchen: { host: "local", name: "p" } };
    const line = pendingTurns(project as never)[0].querySelector(".working")!.textContent;
    expect(line).toBe("Waiting: app has taken 50 requests from other people today on Dan's own subscription. It takes more tomorrow, or when Dan raises or turns off the limit in Settings, under Autonomy.");
  });

  it.each([
    ["held", "collaborator", true],
    ["held", "owner", true],
    ["held", "viewer", false],
    // Not let in yet, the host takes no ask from them.
    ["waiting", "collaborator", false],
  ])("a %s message from a %s can be cancelled: %s", async (status, access, offered) => {
    const outbox = [{ id: "o1", at: 1, text: "Can I help?", ack: { status } }];
    Object.assign(app.state, { mode: { kind: "view" } });
    app.state.joined = [view({ room: "p", access, admitted: status === "held", host_online: true, outbox })];
    const project = { id: "p", name: "Yoke", folder: "/", kitchen: { host: "local", name: "p" } };
    const cancel = () => [...pendingTurns(project as never)[0].querySelectorAll("button")].find((b) => b.textContent === "Cancel this message");
    expect(!!cancel()).toBe(offered);
    if (!offered) return;
    let answer!: (thread: unknown[]) => void;
    app.call.mockImplementation((cmd: string) => cmd === "chat_cancel" ? new Promise((r) => (answer = r)) : Promise.resolve(cmd === "guest_view" ? view({ room: "p", access, admitted: true }) : []));
    cancel()!.click();
    expect(app.call).toHaveBeenCalledWith("chat_cancel", { id: "p", message: "o1" });
    expect(cancel()!.disabled).toBe(true);
    answer([]);
    await vi.waitFor(() => expect(pendingTurns(project as never)).toEqual([]));
  });
});

describe("an invited person's facts", () => {
  it("name them by their role, never as a guest", async () => {
    const { guestFacts } = await import("./guest");
    app.state.joined = [view({ access: "collaborator", admitted: true })];
    expect(guestFacts(HERE).querySelector("dd")!.textContent).toBe("Sam · Collaborator");
    app.state.joined = [view({ access: "lead", admitted: true })];
    expect(guestFacts(HERE).querySelector("dd")!.textContent).toBe("Sam · Team lead");
    app.state.joined = [view({ access: "auditor" as never, admitted: true })];
    expect(guestFacts(HERE).querySelector("dd")!.textContent).toBe("Sam · Auditor");
    app.state.joined = [view({})];
    expect(guestFacts(HERE).querySelector("dd")!.textContent).toBe("Sam, invited to this project");
  });
});

describe("overlapping refreshes of a joined project", () => {
  type Read = { resolve: (value: unknown) => void; reject: (error: unknown) => void };
  let changed!: () => void;
  let chat: typeof import("./chat")["chat"];
  /** The reads still waiting for an answer, oldest first. */
  let views: Read[], threads: Read[], statuses: Read[];
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const line = (id: string) => ({ type: "user", id, ts: 1, text: id });
  const shown = () => (chat.threads.get("r") ?? []).map((e) => (e as { id: string }).id);

  beforeEach(async () => {
    const { listen } = await import("@tauri-apps/api/event");
    vi.mocked(listen).mockImplementation(async (event, handler) => {
      if (event === "guest-changed") changed = handler as never;
      return () => {};
    });
    ({ chat } = await import("./chat"));
    const { watchGuest } = await import("./guest");
    [views, threads, statuses] = [[], [], []];
    const joined = view({ admitted: true, host_online: true });
    Object.assign(app.state, { role: "host", selected: "r", joined: [joined], projects: [HERE] });
    app.call.mockImplementation((cmd: string) => {
      const waiting = { chat_history: threads, kitchen_status: statuses }[cmd];
      if (waiting) return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
      return Promise.resolve(cmd === "guest_view" ? joined : null);
    });
    // Each refresh leaves a timer to tell of tasks 2 s later, which must not outlive its test.
    vi.useFakeTimers();
    watchGuest();
  });
  afterEach(() => void vi.useRealTimers());

  it("keeps the newer chat and status when the older reads are answered last", async () => {
    changed();
    await settle();
    changed();
    await settle();
    expect([threads.length, statuses.length]).toEqual([2, 2]);
    threads[1].resolve([line("first"), line("second")]);
    statuses[1].resolve({ is: "newer" });
    await settle();
    expect(shown()).toEqual(["first", "second"]);
    threads[0].resolve([line("first")]);
    statuses[0].resolve({ is: "older" });
    await settle();
    expect(shown()).toEqual(["first", "second"]);
    expect(app.state.status.get("r")).toEqual({ is: "newer" });
  });

  it("shows an older answer while the newer one is still out, or once the newer one failed", async () => {
    changed();
    await settle();
    changed();
    await settle();
    changed();
    await settle();
    threads[0].resolve([line("first")]);
    statuses[0].resolve({ is: "first" });
    await settle();
    expect(shown()).toEqual(["first"]);
    expect(app.state.status.get("r")).toEqual({ is: "first" });
    threads[2].reject(new Error("no answer"));
    statuses[2].reject(new Error("no answer"));
    await settle();
    threads[1].resolve([line("first"), line("second")]);
    statuses[1].resolve({ is: "second" });
    await settle();
    expect(shown()).toEqual(["first", "second"]);
    expect(app.state.status.get("r")).toEqual({ is: "second" });
  });

  it("goes by when the chat was read, not by which refresh began first", async () => {
    const answer = app.call.getMockImplementation()!;
    let held = true;
    app.call.mockImplementation((cmd: string) => {
      if (cmd !== "guest_view" || !held) return answer(cmd);
      held = false;
      return new Promise((resolve, reject) => views.push({ resolve, reject }));
    });
    changed();
    await settle();
    changed();
    await settle();
    // The first refresh is still at the project's view, so its chat read comes second.
    expect([views.length, threads.length]).toEqual([1, 1]);
    views[0].resolve(await answer("guest_view"));
    await settle();
    expect(threads.length).toBe(2);
    threads[0].resolve([line("first")]);
    statuses[0].resolve({ is: "older" });
    await settle();
    threads[1].resolve([line("first"), line("second")]);
    statuses[1].resolve({ is: "newer" });
    await settle();
    expect(shown()).toEqual(["first", "second"]);
    expect(app.state.status.get("r")).toEqual({ is: "newer" });
  });
});

describe("a guest the host shut out leaves on their own", () => {
  type GuestMod = typeof import("./guest");
  let watchGuest: GuestMod["watchGuest"], tellShutOut: GuestMod["tellShutOut"];
  const hooli = { id: "r", name: "Hooli", path: "", remote: null };
  const toasts = () => [...document.querySelectorAll(".toast")].map((t) => t.textContent);
  const reload = vi.fn();
  /** The toast has had its time on screen, so its notes are no longer kept. */
  const toastOver = () => vi.advanceTimersByTimeAsync(4000);

  let changed!: () => void;
  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { listen } = await import("@tauri-apps/api/event");
    vi.mocked(listen).mockImplementation(async (event, handler) => {
      if (event === "guest-changed") changed = handler as never;
      return () => {};
    });
    reload.mockReset();
    vi.stubGlobal("location", { ...window.location, reload });
    ({ watchGuest, tellShutOut } = await import("./guest"));
    app.state.projects = [hooli, { id: "own", name: "Mine" }];
    app.state.selected = "r";
    app.call.mockImplementation(async (cmd: string) => (cmd === "guest_leave" ? null : null));
  });
  // The file's localStorage stand-in stays.
  const { location: realLocation, sessionStorage: realSession } = window;
  afterEach(() => void vi.stubGlobal("location", realLocation).stubGlobal("sessionStorage", realSession));
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("says that the agents they started for it here were stopped", async () => {
    const { shutOutNote } = await import("./guest");
    const gone = { removed: true, revoked: true, host: { name: "DROdio" } };
    expect(shutOutNote(view(gone) as never, "Hooli")).toBe("DROdio removed you from Hooli.");
    expect(shutOutNote(view({ ...gone, folder: "/Users/me/Projects/Hooli" }) as never, "Hooli")).toBe("DROdio removed you from Hooli. Any agents you started for it on this Mac have stopped.");
  });

  it("leaves a project the host removed them from, and says who removed them from what", async () => {
    // A Mac that also hosts stays open, so the project leaves its sidebar in place.
    app.state.role = "host";
    app.state.joined = [view({ removed: true, revoked: true, host: { name: "DROdio" } })];
    watchGuest();
    await vi.waitFor(() => expect(toasts()).toHaveLength(1));
    expect(app.call).toHaveBeenCalledWith("guest_leave", { id: "r" });
    expect(app.state.joined).toEqual([]);
    expect((app.state.projects as { id: string }[]).map((p) => p.id)).toEqual(["own"]);
    expect(app.state.selected).toBe("own");
    expect(toasts()).toEqual(["DROdio removed you from Hooli."]);
    // Told once: the note isn't kept for the next start.
    await toastOver();
    tellShutOut();
    expect(toasts()).toEqual([]);
    expect(stored.get("yoke.guest.shutOutNote")).toBeUndefined();
  });

  it("leaves when the host stops sharing or deletes the project, and says so", async () => {
    app.state.role = "host";
    app.state.joined = [view({ removed: true, deleted: true, host: { name: "DROdio" } })];
    watchGuest();
    await vi.waitFor(() => expect(toasts()).toHaveLength(1));
    expect(app.call).toHaveBeenCalledWith("guest_leave", { id: "r" });
    expect(toasts()).toEqual(["DROdio stopped sharing Hooli."]);
  });

  describe("in the web app, with another project picked since", () => {
    const flowers = { id: "mac", name: "Flower shop", on_mac: true, kitchen: { host: "Dana's Mac" } };
    const out = { removed: true, revoked: true, server: { mine: false, people: [] } };
    // A browser tab keeps its notes in its own storage.
    afterEach(() => sessionStorage.clear());
    let now: ReturnType<typeof view>;
    /** Hooli, on Yoke's server, is open; then a project still on a Mac is picked. */
    const openThenPick = async () => {
      const { showLater } = await import("./guest");
      platform.browser = true;
      now = view({ admitted: true, host_online: true, server: { mine: false, people: [] } });
      Object.assign(app.state, { role: "guest", joined: [now], projects: [hooli, flowers], selected: "r" });
      app.call.mockImplementation(async (cmd: string) => (cmd === "guest_view" ? now : cmd === "chat_history" ? [] : null));
      watchGuest();
      showLater("mac");
    };

    it("drops the project they were taken out of, says why, and stays on the one they picked", async () => {
      await openThenPick();
      now = view(out);
      changed();
      await vi.waitFor(() => expect(toasts()).toEqual(["You're no longer in Hooli."]));
      expect(app.call).toHaveBeenCalledWith("guest_leave", { id: "r" });
      expect(app.state.projects).toEqual([flowers]);
      expect(app.state).toMatchObject({ joined: [], selected: "mac", role: "fresh" });
      expect(reload).not.toHaveBeenCalled();
    });

    it("names the project though the list no longer has it", async () => {
      await openThenPick();
      app.state.projects = [flowers];
      now = view({ ...out, server: { ...out.server, project: "Hooli" } });
      changed();
      await vi.waitFor(() => expect(toasts()).toEqual(["You're no longer in Hooli."]));
      expect(app.state).toMatchObject({ projects: [flowers], joined: [], selected: "mac" });
    });

    it("starts over when reading the list, not the person, moved them to a project that isn't open", async () => {
      await openThenPick();
      const orchard = { ...hooli, id: "o", name: "Orchard" };
      // Hooli was on screen, and the list dropped it before its own connection said why.
      Object.assign(app.state, { projects: [orchard, flowers], selected: "r" });
      app.loadProjects.mockImplementationOnce(async () => void (app.state.selected = "o"));
      now = view({ ...out, server: { ...out.server, project: "Hooli" } });
      changed();
      await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
      expect(app.state.selected, "moved by the list").toBe("o");
      expect(sessionStorage.getItem("yoke.guest.shutOutNote")).toContain("You're no longer in Hooli.");
    });

    it.each(["settings", "add"])("leaves the %s screen they opened since as it is", async (kind) => {
      await openThenPick();
      app.state.mode = { kind };
      now = view(out);
      changed();
      await vi.waitFor(() => expect(toasts()).toEqual(["You're no longer in Hooli."]));
      expect(app.state).toMatchObject({ joined: [], selected: "mac", mode: { kind } });
    });

    it("still reads nothing of the open project while they are in it", async () => {
      await openThenPick();
      changed();
      await flush();
      expect(app.call.mock.calls.map(([cmd]) => cmd)).toEqual(["guest_view"]);
      expect(app.state).toMatchObject({ joined: [now], selected: "mac", projects: [hooli, flowers] });
    });

    it("starts over when the project they were taken out of is the one on screen", async () => {
      await openThenPick();
      app.state.selected = "r";
      now = view(out);
      changed();
      await vi.waitFor(() => expect(reload).toHaveBeenCalled());
      expect(toasts()).toEqual([]);
      expect(sessionStorage.getItem("yoke.guest.shutOutNote")).toContain("You're no longer in Hooli.");
    });
  });

  it("leaves when the removal arrives while Yoke is open", async () => {
    app.state.role = "host";
    app.state.joined = [view({ admitted: true, host_online: true })];
    app.call.mockImplementation(async (cmd: string) => (cmd === "guest_view" ? view({ removed: true, revoked: true }) : null));
    watchGuest();
    await flush();
    expect(app.call).not.toHaveBeenCalledWith("guest_leave", { id: "r" });
    changed();
    await vi.waitFor(() => expect(toasts()).toHaveLength(1));
    expect(app.call).toHaveBeenCalledWith("guest_leave", { id: "r" });
    expect(toasts()).toEqual(["The owner removed you from Hooli."]);
  });

  it("in a guest's own window, leaves, starts over, and then tells them once", async () => {
    // Removed while Yoke was closed: the saved room still says so when it opens again.
    app.state.joined = [view({ removed: true, revoked: true, host: { name: "DROdio" } })];
    watchGuest();
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    expect(app.call).toHaveBeenCalledWith("guest_leave", { id: "r" });
    expect(toasts(), "nothing shown in the window that reloads").toEqual([]);
    // The window that comes back is in no project, and says why the one it was in is gone, once.
    app.state.joined = [];
    tellShutOut();
    expect(toasts()).toEqual(["DROdio removed you from Hooli."]);
    await toastOver();
    tellShutOut();
    expect(toasts()).toEqual([]);
  });

  it("in the web app, tells them once in each tab that was in the project, however late, and in no other", async () => {
    platform.browser = true;
    const tabs = [new Map<string, string>(), new Map<string, string>()];
    let tab = tabs[0], type = "reload";
    vi.stubGlobal("sessionStorage", { getItem: (k: string) => tab.get(k) ?? null, setItem: (k: string, v: string) => void tab.set(k, v), removeItem: (k: string) => void tab.delete(k) });
    const entries = vi.spyOn(performance, "getEntriesByType").mockImplementation(() => [{ type }] as never);
    const opened = () => (vi.resetModules(), import("./guest"));
    for (tab of tabs) {
      app.state.joined = [view({ removed: true, revoked: true, host: { name: "DROdio" } })];
      reload.mockReset();
      (await opened()).watchGuest();
      await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    }
    app.state.joined = [];
    const told = async (which: Map<string, string>, how = "reload") => {
      [tab, type] = [which, how];
      (await opened()).tellShutOut();
      const said = toasts();
      await toastOver();
      return said;
    };
    const NOTE = ["DROdio removed you from Hooli."];
    expect(await told(new Map(tabs[0]), "navigate"), "a copied or restored tab").toEqual([]);
    expect(await told(new Map()), "a tab opened later").toEqual([]);
    expect([await told(tabs[0]), await told(tabs[1])]).toEqual([NOTE, NOTE]);
    expect([await told(tabs[0]), await told(tabs[1])]).toEqual([[], []]);
    entries.mockRestore();
  });

  const arcanist = { id: "s", name: "Arcanist", path: "", remote: null };
  const outOfTwo = () => [
    view({ removed: true, revoked: true, host: { name: "DROdio" } }),
    view({ room: "s", removed: true, deleted: true, host: { name: "Ada" } }),
  ];
  const BOTH = ["DROdio removed you from Hooli.\nAda stopped sharing Arcanist."];

  it("out of two projects at start, a guest's own window tells of both once it has started over", async () => {
    app.state.projects = [hooli, arcanist];
    app.state.joined = outOfTwo();
    watchGuest();
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    await flush();
    expect(toasts(), "nothing shown in the window that reloads").toEqual([]);
    app.state.joined = [];
    tellShutOut();
    expect(toasts()).toEqual(BOTH);
    await toastOver();
    tellShutOut();
    expect(toasts()).toEqual([]);
  });

  it("out of two projects at start, a Mac that also hosts tells of both together", async () => {
    app.state.role = "host";
    app.state.projects = [hooli, arcanist, { id: "own", name: "Mine" }];
    app.state.joined = outOfTwo();
    watchGuest();
    await vi.waitFor(() => expect(app.state.joined).toEqual([]));
    await vi.waitFor(() => expect(toasts()).toEqual(BOTH));
    await toastOver();
    expect(stored.get("yoke.guest.shutOutNote")).toBeUndefined();
  });

  it("tells of the project it left, and why the other one's leave failed, together", async () => {
    app.state.role = "host";
    app.state.projects = [hooli, arcanist, { id: "own", name: "Mine" }];
    app.state.joined = outOfTwo();
    app.call.mockImplementation(async (cmd: string, a?: { id: string }) => {
      if (cmd === "guest_leave" && a?.id === "s") throw { kind: "failed", message: "You joined this project again, so Yoke didn't leave it." };
      return null;
    });
    watchGuest();
    await vi.waitFor(() => expect(toasts()).toEqual(["DROdio removed you from Hooli.\nArcanist: You joined this project again, so Yoke didn't leave it."]));
    await toastOver();
    expect(stored.get("yoke.guest.shutOutNote")).toBeUndefined();
  });

  it("names each project when both leaves fail", async () => {
    app.state.role = "host";
    app.state.projects = [hooli, arcanist, { id: "own", name: "Mine" }];
    app.state.joined = outOfTwo();
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd === "guest_leave") throw { kind: "stopped", message: "Everything is stopped. Resume to leave the project." };
      return null;
    });
    watchGuest();
    const why = "Everything is stopped. Resume to leave the project.";
    await vi.waitFor(() => expect(toasts()).toEqual([`Hooli: ${why}\nArcanist: ${why}`]));
    expect(stored.get("yoke.guest.shutOutNote")).toBeUndefined();
  });

  it("tells of both when the second removal arrives, and reloads the window, while the first note is up", async () => {
    app.state.projects = [hooli, arcanist];
    const [first, second] = outOfTwo();
    app.state.joined = [first, view({ room: "s", admitted: true })];
    app.call.mockImplementation(async (cmd: string) => (cmd === "guest_view" ? second : null));
    watchGuest();
    await vi.waitFor(() => expect(toasts()).toEqual(["DROdio removed you from Hooli."]));
    changed();
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    document.querySelector(".toast")!.remove();
    app.state.joined = [];
    tellShutOut();
    expect(toasts()).toEqual(BOTH);
    await toastOver();
    expect(stored.get("yoke.guest.shutOutNote")).toBeUndefined();
  });

  it("keeps both notes for as long as they show when the second removal arrives partway through the first", async () => {
    app.state.role = "host";
    app.state.projects = [hooli, arcanist, { id: "own", name: "Mine" }];
    const [first, second] = outOfTwo();
    app.state.joined = [first, view({ room: "s", admitted: true })];
    app.call.mockImplementation(async (cmd: string) => (cmd === "guest_view" ? second : null));
    watchGuest();
    await vi.waitFor(() => expect(toasts()).toEqual(["DROdio removed you from Hooli."]));
    await vi.advanceTimersByTimeAsync(2200);
    changed();
    await vi.waitFor(() => expect(toasts()).toEqual(BOTH));
    // The first note's own 4 s end here; the two together have about 2 s left.
    await vi.advanceTimersByTimeAsync(2000);
    expect(toasts()).toEqual(BOTH);
    document.querySelector(".toast")!.remove();
    tellShutOut();
    expect(toasts(), "after a reload").toEqual(BOTH);
    await toastOver();
    expect(stored.get("yoke.guest.shutOutNote")).toBeUndefined();
  });

  it("holds a kept note while another project is still to be left, since that may reload the window", async () => {
    stored.set("yoke.guest.shutOutNote", JSON.stringify([{ room: "r", note: "DROdio removed you from Hooli." }]));
    app.state.projects = [arcanist];
    app.state.joined = outOfTwo().slice(1);
    tellShutOut();
    expect(toasts()).toEqual([]);
    watchGuest();
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    app.state.joined = [];
    tellShutOut();
    expect(toasts()).toEqual(BOTH);
  });

  it("stays when the project no longer lets their account in: signing in to the right one fixes that", async () => {
    app.state.role = "host";
    app.state.joined = [view({ removed: true, left_org: true })];
    watchGuest();
    await flush();
    expect(app.call).not.toHaveBeenCalledWith("guest_leave", { id: "r" });
    expect(app.state.joined).toHaveLength(1);
  });

  it("leaving one of two projects drops its unsent card words and no other's, once it has left; leaving the last does before the reload", async () => {
    const { cardDraft, keepCardDraft } = await import("./cardDrafts");
    for (const id of ["r", "r2"]) keepCardDraft(id, "demo-1", `Half a thought in ${id}`);
    const saved = () => ["r", "r2"].map((id) => [cardDraft(id, "demo-1"), stored.has(`yoke.card-drafts.${id}`)]);
    const both = [["Half a thought in r", true], ["Half a thought in r2", true]];
    app.state.joined = [view({ removed: true, revoked: true }), view({ room: "r2", admitted: true })];
    let stopped = true, lastRemoved = false;
    app.call.mockImplementation(async (cmd: string, args?: { id: string }) => {
      if (cmd === "guest_leave" && stopped) throw { kind: "stopped", message: "Everything is stopped. Resume to leave the project." };
      if (cmd !== "guest_view") return cmd === "chat_history" ? [] : null;
      return args?.id === "r2" ? view({ room: "r2", admitted: !lastRemoved, removed: lastRemoved, revoked: lastRemoved }) : view({ removed: true, revoked: true });
    });
    watchGuest();
    await vi.waitFor(() => expect(toasts()).toHaveLength(1));
    expect(saved()).toEqual(both);
    stopped = false;
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect((app.state.joined as { room: string }[]).map((v) => v.room)).toEqual(["r2"]));
    expect(saved()).toEqual([["", false], both[1]]);
    expect(reload).not.toHaveBeenCalled();
    lastRemoved = true;
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    expect(saved()).toEqual([["", false], ["", false]]);
  });

  it("a leave that fails says why, keeps no note, and is tried again at the next refresh", async () => {
    app.state.role = "host";
    app.state.joined = [view({ removed: true, revoked: true })];
    let stopped = true;
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd === "guest_leave" && stopped) throw { kind: "stopped", message: "Everything is stopped. Resume to leave the project." };
      return cmd === "guest_view" ? view({ removed: true, revoked: true }) : null;
    });
    watchGuest();
    await vi.waitFor(() => expect(toasts()).toHaveLength(1));
    expect(toasts()).toEqual(["Everything is stopped. Resume to leave the project."]);
    expect(stored.get("yoke.guest.shutOutNote")).toBeUndefined();
    // Resumed: the window back in front looks again, and this time it leaves.
    stopped = false;
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(toasts()).toEqual(["The owner removed you from Hooli."]));
    expect(app.state.joined).toEqual([]);
  });

  it("keeps a project joined again while its leave waited, and doesn't say the host removed them", async () => {
    app.state.role = "host";
    app.state.joined = [view({ removed: true, revoked: true })];
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd === "guest_leave") throw { kind: "failed", message: "You joined this project again, so Yoke didn't leave it." };
      return cmd === "guest_view" ? view({ admitted: true }) : null;
    });
    watchGuest();
    await vi.waitFor(() => expect(toasts()).toEqual(["You joined this project again, so Yoke didn't leave it."]));
    expect(app.state.joined).toMatchObject([{ room: "r" }]);
    expect(app.state.projects).toContainEqual(expect.objectContaining({ id: "r" }));
    expect(stored.get("yoke.guest.shutOutNote")).toBeUndefined();
  });

  it("leaves again when a room it rejoined removes it again", async () => {
    app.state.role = "host";
    app.state.joined = [view({ removed: true, revoked: true })];
    watchGuest();
    await vi.waitFor(() => expect(app.state.joined).toEqual([]));
    // Invited back to the same room, then removed again.
    app.state.projects = [hooli, { id: "own", name: "Mine" }];
    app.state.joined = [view({ removed: true, revoked: true })];
    app.call.mockImplementation(async (cmd: string) => (cmd === "guest_view" ? view({ removed: true, revoked: true }) : null));
    changed();
    await vi.waitFor(() => expect(app.state.joined).toEqual([]));
    expect(app.call.mock.calls.filter(([cmd]) => cmd === "guest_leave")).toHaveLength(2);
  });

  it("lets a project left some other way while its name loads go, with no second leave", async () => {
    app.state.role = "host";
    app.state.projects = [{ id: "own", name: "Mine" }];
    let loaded!: () => void;
    app.loadProjects.mockImplementationOnce(() => new Promise<void>((r) => (loaded = r)));
    app.state.joined = [view({ removed: true, revoked: true })];
    watchGuest();
    await vi.waitFor(() => expect(loaded).toBeDefined());
    // Left meanwhile (the person's own Leave, which this window saw through).
    app.state.joined = [];
    loaded();
    await flush();
    expect(app.call).not.toHaveBeenCalledWith("guest_leave", { id: "r" });
    expect(toasts()).toEqual([]);
    expect(stored.get("yoke.guest.shutOutNote")).toBeUndefined();
  });

  it("stays when the relay only stopped letting this account in (which a sign-in to another account also gets)", async () => {
    app.state.role = "host";
    app.state.joined = [view({ removed: true })];
    watchGuest();
    changed();
    await flush();
    expect(app.call).not.toHaveBeenCalledWith("guest_leave", { id: "r" });
    expect(app.state.joined).toHaveLength(1);
    expect(toasts()).toEqual([]);
  });

  it("at the next start, doesn't tell of a leave that never went through", () => {
    stored.set("yoke.guest.shutOutNote", JSON.stringify([{ room: "r", note: "DROdio removed you from Hooli." }]));
    app.state.joined = [view({ removed: true, revoked: true })];
    tellShutOut();
    expect(toasts()).toEqual([]);
    expect(stored.get("yoke.guest.shutOutNote")).toBeUndefined();
  });

});
