// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GuestView } from "../app";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, subtitle: "the app" };
let bots: Record<string, string> = {};
let chatList: unknown = { state: "ready", chats: [] };
let hired: unknown = { state: "hired" };
let nodeStopped = "cancelled";
let started: unknown = null;
let aliasFails = "";
/** What `setup_install` fails with, if anything. */
let setupFails = "";
/** Holds `setup_install` until it settles, for a step still running. */
let setupGate: Promise<void> | null = null;
let accounts: unknown = null;
let codexAccounts: unknown = null;
/** What `agent_models` offers; null as a core without it answers. */
let modelOffer: unknown = null;
/** What `account_signin_poll` answers next; `account_signin_start` answers "starting". */
let signinNext: unknown = { state: "idle" };
const call = vi.fn(async (cmd: string, a?: Record<string, string>) => {
  // The host approves invited people's requests first, so a guest's new agent waits.
  if (cmd === "guest_hire") return { state: "waiting", name: a!.name };
  if (cmd === "get_settings") return { bots: { aliases: { ...bots }, plow_home: "/Users/me/.plow" } };
  if (cmd === "set_bot_alias") {
    if (aliasFails) throw { kind: "failed", message: aliasFails };
    return void (bots[a!.alias] = a!.chat);
  }
  if (cmd === "rename_bot_alias") {
    if (a!.to in bots) throw { kind: "invalid", message: `@${a!.to} is already taken` };
    return void ((bots[a!.to] = bots[a!.from]), delete bots[a!.from]);
  }
  if (cmd === "list_plow_chats") {
    if (chatList instanceof Error) throw { kind: "failed", message: chatList.message };
    return chatList;
  }
  if (cmd === "start_plow_chat") {
    if (started instanceof Error) throw { kind: "invalid", message: started.message };
    // Like plow, list the new chat from now on.
    const list = chatList as { state: string; chats?: unknown[] };
    if (list.state === "ready") chatList = { ...list, chats: [...list.chats!, (started as { chat: unknown }).chat] };
    return started;
  }
  if (cmd === "room_view") return null;
  if (cmd === "accounts_list" && accounts instanceof Error) throw { kind: "failed", message: accounts.message };
  if (cmd === "accounts_list") return accounts;
  if (cmd === "codex_accounts") return codexAccounts;
  if (cmd === "account_signin_start") return { state: "starting", provider: a!.provider };
  if (cmd === "account_signin_poll") {
    if (signinNext instanceof Error) throw { kind: "failed", message: signinNext.message };
    return signinNext;
  }
  if (cmd === "account_signin_code" || cmd === "account_signin_cancel") return null;
  if (cmd === "setup_install") {
    await setupGate;
    if (setupFails) throw { kind: "failed", message: setupFails };
    return null;
  }
  if (cmd === "agent_models") return modelOffer;
  if (cmd === "node_agent_start") return "a-1";
  if (cmd === "guest_own_agent_start") return { agent: "a-2", folder: a!.folder || "/Users/me/Projects/Launch" };
  if (cmd === "own_agents_here") return [["builder-mary", "claude"], ["acme-merger", "claude"]];
  if (cmd === "guest_offer_agent") return [{ name: a!.name, runtime: "claude", state: "asking" }];
  if (cmd === "node_agent_stop") return nodeStopped;
  if (cmd === "agent_hire") {
    if (hired instanceof Error) throw { kind: "failed", message: hired.message };
    return hired;
  }
  return null;
});
const app = {
  call,
  render: vi.fn(),
  setMode: vi.fn(),
  setView: vi.fn(),
  lastBuildView: vi.fn(() => "chat"),
  select: vi.fn(),
  loadProjects: vi.fn(),
  renameProject: vi.fn(),
  removeProject: vi.fn(),
  refreshProject: vi.fn(async () => {}),
  selectedProject: () => p,
  state: { role: "host", relayUp: true, joined: [] as GuestView[], projects: [p], selected: "p", view: "chat", mode: { kind: "view" } as { kind: string; id?: string }, status: new Map(), loadError: null, beads: new Map() },
};
vi.mock("../app", () => app);
const platform = vi.hoisted(() => ({ browserGuest: false }));
vi.mock("../platform", () => ({ get browserGuest() { return platform.browserGuest; } }));
vi.mock("../chat", async (real) => ({ ...(await real<typeof import("../chat")>()), loadBots: vi.fn(async () => {}) }));
vi.mock("../statusLights", () => ({ ensureLights: () => {}, lightOf: () => ({ color: "green", why: "All going" }), lightBesidesInbox: () => null }));
vi.mock("./versionLabel", () => ({ updateMenuItems: () => [], updateReady: () => false }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => "/Users/me/picked") }));

const drawn = async (el: Element | null | undefined, name: string) => {
  const lucide = await import("lucide");
  const node = (lucide as unknown as Record<string, import("lucide").IconNode>)[name];
  return !!el?.querySelector("svg") && el.querySelector("svg")!.innerHTML === lucide.createElement(node).innerHTML;
};
const flush = () => new Promise((r) => setTimeout(r, 0));
const esc = (t: EventTarget = document.body) => t.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
const byLabel = (el: ParentNode, label: string) => el.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
const withText = (el: ParentNode, text: string) => [...el.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent === text);
/** The control a screen reader calls `name`: its aria-label, or its text without one. To check that one is absent, look here
 *  and not by text, which an icon-only control doesn't have. */
const named = (el: ParentNode, name: string) =>
  [...el.querySelectorAll<HTMLElement>("button, a, [role=button]")].find((b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").trim() === name);
/** The sidebar with its project dropdown open. */
const openSidebar = async () => {
  const m = await import("./sidebar");
  m.setProjectMenu(true);
  return m.sidebar();
};

beforeEach(() => {
  accounts = null;
  modelOffer = null;
  vi.resetModules();
  vi.clearAllMocks();
  Object.assign(app.state, { role: "host", relayUp: true, joined: [], view: "chat", mode: { kind: "view" } });
  app.render.mockImplementation(() => {});
  bots = {};
  aliasFails = "";
  setupFails = "";
  setupGate = null;
  chatList = { state: "ready", chats: [] };
  hired = { state: "hired" };
  nodeStopped = "cancelled";
  app.state.status = new Map();
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v), removeItem: (k: string) => saved.delete(k) });
  document.body.replaceChildren();
});

describe("resizable panes", () => {
  it("keeps widths within bounds", async () => {
    const { clampWidth } = await import("./panes");
    expect([clampWidth("side", 50), clampWidth("side", 300.4), clampWidth("panel", 9999)]).toEqual([180, 300, 520]);
  });

  it("drags the sidebar's edge right and the panel's edge left, and saves the widths for this window", async () => {
    const { loadPanes, paneHandle } = await import("./panes");
    loadPanes();
    const root = document.documentElement.style;
    expect([root.getPropertyValue("--side-w"), root.getPropertyValue("--panel-w")]).toEqual(["232px", "264px"]);
    const drag = (h: HTMLElement, from: number, to: number) => {
      h.dispatchEvent(new PointerEvent("pointerdown", { clientX: from, cancelable: true }));
      window.dispatchEvent(new PointerEvent("pointermove", { clientX: to }));
      window.dispatchEvent(new PointerEvent("pointerup", { clientX: to }));
    };
    drag(paneHandle("side"), 232, 300);
    drag(paneHandle("panel"), 1000, 940);
    expect([root.getPropertyValue("--side-w"), root.getPropertyValue("--panel-w")]).toEqual(["300px", "324px"]);
    expect(JSON.parse(localStorage.getItem("yoke.panes.main")!)).toEqual({ side: 300, panel: 324 });
    paneHandle("side").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft" }));
    expect(root.getPropertyValue("--side-w")).toBe("284px");
    root.removeProperty("--side-w");
    vi.resetModules();
    (await import("./panes")).loadPanes();
    expect(root.getPropertyValue("--side-w")).toBe("284px");
  });

  it("narrows the panes in a small window so the chat keeps room to read, without changing the saved widths", async () => {
    const { loadPanes, paneHandle, showPanel } = await import("./panes");
    const resize = (w: number) => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: w });
      window.dispatchEvent(new Event("resize"));
    };
    const root = document.documentElement.style;
    const widths = () => [root.getPropertyValue("--side-w"), root.getPropertyValue("--panel-w")];
    try {
      // 760 is the app's minimum width: the sidebar gives way first, the chat keeps 360.
      resize(760);
      loadPanes();
      expect(widths()).toEqual(["160px", "240px"]);
      resize(720);
      expect(widths()).toEqual(["160px", "200px"]);
      resize(1400);
      expect(widths()).toEqual(["232px", "264px"]);
      expect(localStorage.getItem("yoke.panes.main")).toBeNull();
      // Without the agents panel the sidebar keeps its width.
      resize(760);
      showPanel(false);
      expect(root.getPropertyValue("--side-w")).toBe("232px");
      showPanel(true);
      expect(widths()).toEqual(["160px", "240px"]);
      // Widening the sidebar in a small window shows on screen, takes from the panel, and saves what is shown.
      paneHandle("side").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
      expect(widths()).toEqual(["176px", "224px"]);
      expect(JSON.parse(localStorage.getItem("yoke.panes.main")!)).toEqual({ side: 176, panel: 264 });
      // Narrowing a pane shown below its usual minimum never widens it.
      loadPanes();
      expect(widths()).toEqual(["160px", "240px"]);
      paneHandle("side").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft" }));
      expect(root.getPropertyValue("--side-w")).toBe("160px");
      expect(JSON.parse(localStorage.getItem("yoke.panes.main")!).side).toBe(176);
      // A width chosen below the usual minimum comes back the same after a reload.
      paneHandle("side").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
      paneHandle("side").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft" }));
      expect(JSON.parse(localStorage.getItem("yoke.panes.main")!).side).toBe(160);
      resize(1400);
      loadPanes();
      expect(root.getPropertyValue("--side-w")).toBe("160px");
      resize(760);
      // Dragging past what fits saves the width on screen, not the overshoot.
      const panel = paneHandle("panel");
      panel.dispatchEvent(new PointerEvent("pointerdown", { clientX: 500, cancelable: true }));
      window.dispatchEvent(new PointerEvent("pointermove", { clientX: 400 }));
      window.dispatchEvent(new PointerEvent("pointerup", { clientX: 400 }));
      expect(widths()).toEqual(["160px", "240px"]);
      expect(JSON.parse(localStorage.getItem("yoke.panes.main")!).panel).toBe(240);
    } finally {
      showPanel(true);
      resize(1024);
    }
  });

  it("ends a drag on pointercancel or when the window loses focus, and ignores other buttons", async () => {
    const { loadPanes, paneHandle } = await import("./panes");
    loadPanes();
    const root = document.documentElement.style;
    const side = () => root.getPropertyValue("--side-w");
    const start = side();
    const handle = paneHandle("side");
    handle.dispatchEvent(new PointerEvent("pointerdown", { button: 2, clientX: 200, cancelable: true }));
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: 260 }));
    expect([side(), document.body.classList.contains("resizing")]).toEqual([start, false]);
    for (const end of [new PointerEvent("pointercancel"), new FocusEvent("blur")]) {
      handle.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 200, cancelable: true }));
      window.dispatchEvent(end);
      expect(document.body.classList.contains("resizing")).toBe(false);
      window.dispatchEvent(new PointerEvent("pointermove", { clientX: 260 }));
      expect(side()).toBe(start);
    }
  });
});

describe("resizing and drag-to-chat", () => {
  it("dragging a pane's edge doesn't start a drag-to-chat selection", async () => {
    (await import("../drag/gesture")).installDragToChat();
    const { paneHandle } = await import("./panes");
    const handle = paneHandle("side");
    document.body.append(handle);
    handle.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 230, clientY: 300, bubbles: true, cancelable: true }));
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: 330, clientY: 420, bubbles: true }));
    expect(document.querySelector(".yk-box")).toBeNull();
    window.dispatchEvent(new PointerEvent("pointerup", { clientX: 330, clientY: 420, bubbles: true }));
  });
});

describe("sidebar", () => {
  beforeEach(async () => (await import("./sidebar")).setProjectMenu(false));

  it("keeps People open on the project picked, as Library and Memory stay open", async () => {
    app.state.mode = { kind: "people" };
    (await openSidebar()).querySelector<HTMLButtonElement>("button.proj")!.click();
    expect(app.select).toHaveBeenCalledWith("p");
    expect(app.setMode).toHaveBeenLastCalledWith({ kind: "people" });
    app.state.mode = { kind: "view" };
    vi.mocked(app.setMode).mockClear();
    (await openSidebar()).querySelector<HTMLButtonElement>("button.proj")!.click();
    expect(app.setMode).not.toHaveBeenCalled();
  });

  it("lists the projects in a dropdown headed by Add project, and Lucide icons", async () => {
    const { sidebar } = await import("./sidebar");
    expect([sidebar().querySelector(".projects"), named(sidebar(), "Add project")]).toEqual([null, undefined]);
    const el = await openSidebar();
    const make = el.querySelector<HTMLElement>(".project-menu > .menu-head:first-child > .menu-label + button.add-proj")!;
    expect([make.getAttribute("aria-label"), await drawn(make, "Plus")]).toEqual(["Add project", true]);
    make.click();
    expect(app.setMode).toHaveBeenCalledWith({ kind: "add" });
    // Settings, Swarms and the version moved into the account menu: the account row ends the sidebar.
    expect([named(el, "Settings"), named(el, "Swarms"), el.lastElementChild?.className]).toEqual([undefined, undefined, "account"]);
    expect(await drawn(el.querySelector(".trash"), "Trash2")).toBe(true);
    // A guest's sets up this Mac to host its own projects.
    app.state.role = "guest";
    expect((await openSidebar()).querySelector(".add-proj")).not.toBeNull();
  });

  it("offers Rename in words in the menu, for a project of this Mac's own", async () => {
    const offer = async () => (await openSidebar()).querySelector<HTMLButtonElement>(".project-menu .rename-proj");
    const rename = (await offer())!;
    expect(rename.textContent).toBe("Rename Yoke…");
    rename.click();
    expect(app.setMode).toHaveBeenCalledWith({ kind: "rename", id: "p" });
    // Its form has taken the row's place already.
    app.state.mode = { kind: "rename", id: "p" };
    expect(await offer()).toBeNull();
    app.state.mode = { kind: "view" };
    // A joined project's name is its host's.
    app.state.joined = [{ room: "p", name: "Sam" }] as never;
    try {
      expect(await offer()).toBeNull();
    } finally {
      app.state.joined = [];
    }
  });

  it("renames in place like the row: name and subtitle, focused; clicking away saves, Escape cancels", async () => {
    app.state.mode = { kind: "rename", id: "p" };
    const { sidebar } = await import("./sidebar");
    let form = sidebar().querySelector<HTMLFormElement>("form.proj.rename")!;
    document.body.append(form);
    await flush();
    const [name, sub] = form.querySelectorAll("input");
    expect([form.querySelector(".mono")!.textContent, document.activeElement === name, sub.placeholder]).toEqual(["Y", true, "yoke on this Mac"]);
    name.value = "Yoke app";
    sub.focus();
    await flush();
    expect(app.renameProject).not.toHaveBeenCalled();
    sub.blur();
    await flush();
    expect(app.renameProject).toHaveBeenCalledWith("p", "Yoke app", "the app");
    vi.resetModules();
    form = (await import("./sidebar")).sidebar().querySelector<HTMLFormElement>("form.rename")!;
    document.body.replaceChildren(form);
    esc(form.querySelector("input")!);
    expect(app.setMode).toHaveBeenCalledWith({ kind: "view" });
  });

  it("puts Chat, Catch up, People, Library and Memory indented under the current project's name, following it", async () => {
    const { sidebar } = await import("./sidebar");
    const other = { ...p, id: "q", name: "Site" };
    const saved = app.selectedProject;
    try {
      const el = sidebar();
      const group = el.querySelector<HTMLElement>(".project-sections")!;
      // Right under the project's name, before anything else in the sidebar.
      expect(group.previousElementSibling?.className).toBe("project-switcher");
      expect([...group.querySelectorAll("button.add")].map((b) => b.textContent)).toEqual(["Chat", "Catch up", "People", "Library", "Memory"]);
      // Invite people is the add-person icon beside People.
      expect(group.querySelector(".people-row > button.people-invite")?.getAttribute("aria-label")).toBe("Invite people");
      expect(group.getAttribute("aria-label")).toBe("Yoke: Chat, Catch up, People, Library, Memory");
      // Another project picked: the same pages, now named for it.
      app.state.projects = [p, other];
      app.state.selected = "q";
      app.selectedProject = () => other;
      expect(sidebar().querySelector(".project-sections")!.getAttribute("aria-label")).toBe("Site: Chat, Catch up, People, Library, Memory");
      // Folded to icons, there is no name to sit under: they stay at the foot of the rail.
      const { setSideCollapsed } = await import("./panes");
      setSideCollapsed(true);
      const rail = sidebar();
      expect([rail.querySelector(".project-sections"), withText(rail, "Memory")?.parentElement?.tagName]).toEqual([null, "NAV"]);
      expect(named(rail, "Invite people")).toBeUndefined();
    } finally {
      (await import("./panes")).setSideCollapsed(false);
      app.state.projects = [p];
      app.state.selected = "p";
      app.selectedProject = saved;
    }
  });

  it("opens the project's chat from the Yoke logo and from Chat, wherever you are, and marks Chat only when it shows", async () => {
    const { sidebar } = await import("./sidebar");
    const places: [string, string, boolean][] = [
      ["view", "chat", true], ["view", "board", false], ["view", "deploy", false], ["view", "shipped", false], ["view", "library", false], ["view", "memory", false], ["view", "catchup", false],
      ["inbox", "chat", false], ["settings", "chat", false], ["people", "chat", false], ["add", "chat", false],
    ];
    try {
      for (const [kind, view, here] of places) {
        for (const way of ["logo", "row"]) {
          app.state.mode = { kind };
          app.state.view = view;
          app.setView.mockClear();
          const el = sidebar();
          const chatRow = withText(el, "Chat")!;
          expect([kind, view, chatRow.getAttribute("aria-current")]).toEqual([kind, view, here ? "page" : null]);
          const home = el.querySelector<HTMLButtonElement>(".side-top button.side-home")!;
          expect(home.getAttribute("aria-label")).toBe("Yoke: Open Yoke's chat");
          (way === "logo" ? home : chatRow).click();
          expect([way, kind, view, app.state.mode, app.setView.mock.calls]).toEqual([way, kind, view, { kind: "view" }, [["chat"]]]);
        }
      }
    } finally {
      app.state.mode = { kind: "view" };
      app.state.view = "chat";
    }
  });

  it("promises no chat from the logo for a project the web app can only name", async () => {
    const { sidebar } = await import("./sidebar");
    const saved = app.selectedProject;
    try {
      app.selectedProject = () => ({ ...p, on_mac: true }) as never;
      const home = sidebar().querySelector<HTMLButtonElement>("button.side-home")!;
      expect([home.getAttribute("aria-label"), home.title]).toEqual(["Yoke: Show Yoke", "Show Yoke"]);
    } finally {
      app.selectedProject = saved;
    }
  });

  it("goes to the first page from the logo, and has no Chat row, with no project", async () => {
    const { sidebar } = await import("./sidebar");
    const saved = app.selectedProject;
    try {
      app.selectedProject = () => undefined as never;
      app.state.mode = { kind: "settings" };
      const el = sidebar();
      expect(withText(el, "Chat")).toBeUndefined();
      const home = el.querySelector<HTMLButtonElement>("button.side-home")!;
      expect(home.getAttribute("aria-label")).toBe("Yoke: Go to the start page");
      app.setMode.mockClear();
      home.click();
      expect(app.setMode.mock.calls).toEqual([[{ kind: "view" }]]);
    } finally {
      app.selectedProject = saved;
      app.state.mode = { kind: "view" };
    }
  });

  it("opens Memory from its row, the last of the project's pages, and leaves it out for a guest", async () => {
    const { sidebar } = await import("./sidebar");
    try {
      app.state.mode = { kind: "settings" };
      const memory = withText(sidebar(), "Memory")!;
      expect([memory.nextElementSibling, memory.parentElement?.className, memory.getAttribute("aria-current")]).toEqual([null, "project-sections", null]);
      expect(memory.querySelector("svg path")?.getAttribute("d")).toContain("M19.5 4.7832V7.6709");
      memory.click();
      expect([app.state.mode, app.setView.mock.lastCall?.[0]]).toEqual([{ kind: "view" }, "memory"]);
      app.state.view = "memory";
      expect(withText(sidebar(), "Memory")!.getAttribute("aria-current")).toBe("page");
      app.state.role = "guest";
      expect(named(sidebar(), "Memory")).toBeUndefined();
    } finally { app.state.view = "chat"; }
  });
});

describe("toolbar", () => {
  it("uses a Settings breadcrumb whose Yoke button returns to the previous view", async () => {
    app.state.mode = { kind: "settings" };
    app.state.view = "board";
    try {
      const el = (await import("./toolbar")).toolbar();
      const crumb = el.querySelector('nav[aria-label="Breadcrumb"]')!;
      expect(crumb).not.toBeNull();
      expect(crumb.textContent).toBe("Yoke › Settings");
      expect(crumb.querySelector('[aria-current="page"]')?.textContent).toBe("Settings");
      expect(crumb.querySelector('[role="heading"][aria-level="1"]')?.textContent).toBe("Settings");
      expect(crumb.querySelector('[role="heading"] [aria-current="page"]')?.tagName).toBe("BUTTON");
      expect(el.querySelector("h1")).toBeNull();
      crumb.querySelector<HTMLButtonElement>("button")!.click();
      expect(app.setMode).toHaveBeenCalledWith({ kind: "view" });
      expect(app.state.view).toBe("board");
    } finally { app.state.view = "chat"; }
  });

  it.each([
    ["settings", "board", "Settings", ""],
    ["people", "chat", "People", "Yoke › "],
    ["add", "chat", "Add project", ""],
    ["view", "library", "Library", "Yoke › "],
    ["view", "catchup", "Catch up", "Yoke › "],
    ["view", "memory", "Memory", "Yoke › "],
  ])("puts a Project › Page (or Yoke › Page) breadcrumb with Here/Away and no Stop on every top-level page (%s %s)", async (mode, view, name, project) => {
    const { stop } = await import("../stop");
    stop.state = { stopped: false, running: [], saved: true, global_key: true };
    app.state.mode = { kind: mode };
    app.state.view = view;
    try {
      const bar = (await import("./toolbar")).toolbar();
      const crumb = bar.querySelector('nav[aria-label="Breadcrumb"]')!;
      // The project is named Yoke here: its pages read "Yoke › Page" once, never "Yoke › Yoke › Page".
      expect(crumb.textContent).toBe(project ? `${p.name} › ${name}` : `Yoke › ${name}`);
      expect(crumb.querySelector('[role="heading"][aria-level="1"] [aria-current="page"]')?.textContent).toBe(name);
      expect(bar.querySelector("h1")).toBeNull();
      expect(bar.querySelector(".view-toggle")).toBeNull();
      expect(bar.querySelector('[aria-label="Here or Away"], .availability')).not.toBeNull();
      expect(named(bar, "Stop")).toBeUndefined();
      crumb.querySelector<HTMLButtonElement>("button")!.click();
      if (mode === "view") {
        expect(app.setView).toHaveBeenCalledWith("chat");
        expect(app.setMode).not.toHaveBeenCalled();
      } else expect(app.setMode).toHaveBeenCalledWith({ kind: "view" });
      if (mode === "people") expect(app.setView).toHaveBeenCalledWith("chat");
    } finally { stop.state = null; app.state.view = "chat"; }
  });

  it("names the person's own Inbox, not Yoke, and pressing it shows the whole Inbox again", async () => {
    const { rereadPerson, resetSignIn } = await import("../signin");
    const { searchInbox } = await import("./inboxView");
    const nav = async () => (await import("./toolbar")).toolbar().querySelector('nav[aria-label="Breadcrumb"]')!;
    app.state.mode = { kind: "inbox" };
    try {
      resetSignIn();
      expect((await nav()).textContent).toBe("Your Inbox");
      app.call.mockResolvedValueOnce({ user_id: "u1", name: "DROdio", email: "d@example.com", org: null, org_name: null } as never);
      await rereadPerson();
      const crumb = await nav();
      expect(crumb.textContent).toBe("DROdio's Inbox");
      const buttons = [...crumb.querySelectorAll("button")];
      expect(buttons.map((b) => [b.textContent, b.getAttribute("aria-current")])).toEqual([["DROdio's Inbox", "page"]]);
      expect(crumb.querySelector('[role="heading"][aria-level="1"]')?.textContent).toBe("DROdio's Inbox");
      app.call.mockResolvedValueOnce({ user_id: "u1", name: "drodio", email: "d@example.com", org: null, org_name: null } as never);
      await rereadPerson();
      expect((await nav()).textContent).toBe("DROdio's Inbox");
      searchInbox("signing");
      const { inboxView } = await import("./inboxView");
      expect(inboxView().querySelector<HTMLInputElement>(".inbox-search")!.value).toBe("signing");
      app.setMode.mockClear();
      buttons[0].click();
      expect(app.setMode.mock.calls).toEqual([[{ kind: "inbox" }]]);
      expect(inboxView().querySelector<HTMLInputElement>(".inbox-search")!.value).toBe("");
    } finally { resetSignIn(); app.state.mode = { kind: "view" }; }
  });

  it("names the person on their page after People, which goes back to everyone", async () => {
    app.state.mode = { kind: "people", person: "you" } as never;
    try {
      const { currentDirectory } = await import("./directoryView");
      const me = currentDirectory()[0].name;
      const crumb = (await import("./toolbar")).toolbar().querySelector('nav[aria-label="Breadcrumb"]')!;
      expect(crumb.textContent).toBe(`Yoke › People › ${me}`);
      expect(crumb.querySelector('[role="heading"][aria-level="1"] [aria-current="page"]')?.textContent).toBe(me);
      const people = [...crumb.querySelectorAll("button")].find((b) => b.textContent === "People")!;
      people.click();
      expect(app.setMode).toHaveBeenLastCalledWith({ kind: "people" });
      // A key no one has: the page says so, and the bar names People only.
      app.state.mode = { kind: "people", person: "id:nobody" } as never;
      expect((await import("./toolbar")).toolbar().querySelector('nav[aria-label="Breadcrumb"]')!.textContent).toBe("Yoke › People");
    } finally { app.state.mode = { kind: "view" }; }
  });

  it.each([
    ["People", { kind: "people" }, "chat", ["DROdio", "People"]],
    ["a person", { kind: "people", person: "you" }, "chat", ["DROdio", "People", "@me"]],
    ["Library", { kind: "view" }, "library", ["DROdio", "Library"]],
    ["Memory", { kind: "view" }, "memory", ["DROdio", "Memory"]],
    ["Ship", { kind: "view" }, "deploy", ["DROdio", "Ship"]],
    ["Use", { kind: "view" }, "shipped", ["DROdio", "Use"]],
  ])("on %s, the bar reads Project › Section and every crumb is a button that goes there", async (_, mode, view, words) => {
    const name = p.name;
    p.name = "DROdio";
    app.state.mode = mode as never;
    app.state.view = view;
    try {
      const { currentDirectory } = await import("./directoryView");
      const me = currentDirectory()[0].name;
      const shown = words.map((w) => (w === "@me" ? me : w));
      const bar = (await import("./toolbar")).toolbar();
      const crumb = bar.querySelector('nav[aria-label="Breadcrumb"]')!;
      expect(crumb.textContent).toBe(shown.join(" › "));
      const buttons = [...crumb.querySelectorAll("button")];
      expect(buttons.map((b) => b.textContent)).toEqual(shown);
      expect(buttons.at(-1)!.getAttribute("aria-current")).toBe("page");
      // Where each crumb goes, in order: the project's chat or board, then the section, then the person.
      const went: unknown[][] = [];
      for (const b of buttons) {
        app.setMode.mockClear();
        app.setView.mockClear();
        b.click();
        went.push([...app.setMode.mock.calls.map((c) => ["mode", c[0]]), ...app.setView.mock.calls.map((c) => ["view", c[0]])]);
      }
      const section = view === "chat"
        ? [["mode", { kind: "people" }]]
        : [["view", view]];
      expect(went[0]).toEqual(mode.kind === "view" ? [["view", "chat"]] : [["mode", { kind: "view" }], ["view", "chat"]]);
      expect(went[1]).toEqual(section);
      if (words.length === 3) expect(went[2]).toEqual([["mode", mode]]);
      // Ship and Use keep the project's tabs beside it.
      expect(!!bar.querySelector(".view-toggle")).toBe(view === "deploy" || view === "shipped");
      expect(bar.querySelector("h1")).toBeNull();
    } finally { p.name = name; app.state.mode = { kind: "view" }; app.state.view = "chat"; }
  });

  it("names the project without a breadcrumb on Discuss, and a guest's leftover Ship shows Discuss's name", async () => {
    const { toolbar } = await import("./toolbar");
    expect(toolbar().querySelector("h1")?.textContent).toBe(p.name);
    app.state.role = "guest";
    app.state.view = "deploy";
    try {
      const bar = toolbar();
      expect(bar.querySelector('nav[aria-label="Breadcrumb"]')).toBeNull();
      expect(bar.querySelector("h1")?.textContent).toBe(p.name);
    } finally { app.state.role = "host"; app.state.view = "chat"; }
  });

  it("keeps the project's bar on Chat, so its tabs stay", async () => {
    const bar = (await import("./toolbar")).toolbar();
    expect(bar.querySelector('nav[aria-label="Breadcrumb"]')).toBeNull();
    expect(bar.querySelector(".view-toggle")).not.toBeNull();
  });

  it("has no Stop in the project's bar: the host's actions end it", async () => {
    const { stop } = await import("../stop");
    stop.state = { stopped: false, running: [], saved: true, global_key: true };
    const bar = (await import("./toolbar")).toolbar();
    expect(named(bar, "Stop")).toBeUndefined();
    expect(bar.lastElementChild?.className).toBe("bar-side bar-end");
    stop.state = null;
  });

  it("leaves adding agents to the Agents heading, not the bar", async () => {
    const bar = (await import("./toolbar")).toolbar();
    expect([named(bar, "Add agents"), named(bar, "Add agents to Yoke")]).toEqual([undefined, undefined]);
    const add = (await addAgentsButton())!;
    expect([add.getAttribute("aria-label"), await drawn(add, "BotPlus"), add.getAttribute("aria-keyshortcuts")]).toEqual(["Add agents to Yoke", true, "Meta+Shift+A"]);
  });

  it("puts Discuss, Build, Ship and Use in one row between the bar's two sides, and Chat | Sketch in Discuss's own bar", async () => {
    const { buildBar, toolbar } = await import("./toolbar");
    const bar = toolbar();
    // Equal sides around the tabs keep them in the bar's middle.
    expect([...bar.children].map((c) => c.className)).toEqual(["bar-side", "modes view-toggle", "bar-side bar-end"]);
    const toggle = bar.querySelector(".view-toggle")!;
    const tabs = [...toggle.querySelectorAll("button")];
    expect(tabs.map((b) => [b.textContent, b.getAttribute("aria-pressed")])).toEqual([["Discuss", "true"], ["Build", "false"], ["Ship", "false"], ["Use", "false"]]);
    expect([...toggle.children].every((c) => c.tagName === "BUTTON")).toBe(true);
    const [discuss, build, ship, use] = tabs;
    // The light bulb's own path starts with its base.
    expect(discuss.querySelector("svg path")!.getAttribute("d")).toMatch(/^M9\.663 17h4\.673/);
    expect([await drawn(build, "Hammer"), await drawn(ship, "Rocket"), await drawn(use, "PackageCheck")]).toEqual([true, true, true]);
    app.setView.mockClear();
    for (const b of tabs) b.click();
    expect(app.setView.mock.calls).toEqual([["chat"], ["board"], ["deploy"], ["shipped"]]);
    const sub = buildBar(p);
    expect(sub.className).toBe("sub-bar build-bar");
    const seg = sub.querySelector(".sub-seg")!;
    expect(seg.getAttribute("aria-label")).toBe("Discuss views");
    const [chat, sketch] = seg.querySelectorAll("button");
    expect([chat, sketch].map((b) => [b.textContent, b.getAttribute("aria-pressed")])).toEqual([["Chat", "true"], ["Sketch", "false"]]);
    expect([chat, sketch].map((b) => b.querySelector("svg path")!.getAttribute("d")!.slice(0, 13))).toEqual(["M2.25 12.76c0", "M4 15c2 -4.97"]);
    // C or ⌘⇧C, and B or ⌘⇧B, are marked on the tabs that carry them.
    expect([chat.getAttribute("aria-keyshortcuts"), build.getAttribute("aria-keyshortcuts")]).toEqual(["C Meta+Shift+C", "B Meta+Shift+B"]);
    app.state.view = "board";
    try {
      expect([...toolbar().querySelectorAll(".view-toggle button")].map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "true", "false", "false"]);
      expect(buildBar(p).querySelector(".sub-seg")).toBeNull();
    } finally { app.state.view = "chat"; }
  });

  it.each(["host", "viewer"])("opens a focused chat search from Discuss's bar for a %s, but not Build's", async (who) => {
    const { withBuildBar } = await import("./toolbar");
    const { closeCommandPalette, withChatSearch } = await import("../commandPalette");
    if (who === "viewer") {
      app.state.role = "guest";
      app.state.joined = [{ room: p.id, member: "m", name: "Mary", access: "viewer", admitted: true } as GuestView];
    }
    const main = document.createElement("main"); main.className = "chat";
    withChatSearch(withBuildBar(main, p));
    const bar = main.querySelector<HTMLElement>(".build-bar")!;
    document.body.append(main);
    try {
      const launch = named(bar, "Search chats");
      expect(launch).toBeDefined();
      withChatSearch(main);
      expect(bar.querySelectorAll(".chat-search")).toHaveLength(1);
      expect(named(bar, "Search chats")).toBe(launch);
      expect(launch!.previousElementSibling).toBe(bar.querySelector(".discuss-views"));
      expect(launch!.nextElementSibling).toBe(named(bar, "New chat") ?? null);
      launch!.click();
      const field = document.querySelector<HTMLInputElement>('[role="combobox"]');
      expect(field?.getAttribute("aria-label")).toBe("Search chats");
      expect(document.activeElement).toBe(field);
      app.state.view = "board";
      const board = document.createElement("main"); board.className = "board";
      expect(named(withChatSearch(withBuildBar(board, p)), "Search chats")).toBeUndefined();
    } finally {
      closeCommandPalette(false);
      main.remove();
      app.state.view = "chat";
    }
  });

  it("offers a Viewer Chat alone on Discuss, since they can't attach a sketch", async () => {
    app.state.role = "guest";
    app.state.joined = [{ room: p.id, member: "m", name: "Mary", access: "viewer", admitted: true, removed: false, connected: true, host_online: true, problem: null, omitted_beads: 0, outbox: [] }];
    const { buildBar } = await import("./toolbar");
    expect([...buildBar(p).querySelectorAll(".sub-seg button")].map((b) => b.textContent)).toEqual(["Chat"]);
    // Nor someone taken out of the project, who has no message box.
    app.state.joined = [{ ...app.state.joined[0], access: "collaborator" }];
    expect([...buildBar(p).querySelectorAll(".sub-seg button")].map((b) => b.textContent)).toEqual(["Chat", "Sketch"]);
    app.state.joined = [{ ...app.state.joined[0], removed: true }];
    expect([...buildBar(p).querySelectorAll(".sub-seg button")].map((b) => b.textContent)).toEqual(["Chat"]);
  });

  it("offers Chat alone on Discuss in the web app, whatever the role and while waiting to be let in", async () => {
    const { buildBar, withBuildBar } = await import("./toolbar");
    const { withChatSearch } = await import("../commandPalette");
    app.state.role = "guest";
    platform.browserGuest = true;
    try {
      for (const access of ["owner", "collaborator", "viewer"]) for (const admitted of [true, false]) {
        app.state.joined = [{ room: p.id, member: "m", name: "Mary", access: access as "owner" | "collaborator" | "viewer", admitted, removed: false, connected: true, host_online: true, problem: null, omitted_beads: 0, outbox: [] }];
        expect([...buildBar(p).querySelectorAll(".sub-seg button")].map((b) => b.textContent), `${access}, admitted ${admitted}`).toEqual(["Chat"]);
        const main = document.createElement("main"); main.className = "chat";
        expect(named(withChatSearch(withBuildBar(main, p)), "Search chats")).toBeUndefined();
      }
    } finally { platform.browserGuest = false; }
  });

  it("opens the sketch from Sketch, and Chat closes it with its drawing kept", async () => {
    const { buildBar } = await import("./toolbar");
    const inline = await import("./inlineSketch");
    const box = document.createElement("div");
    box.className = "composer-wrap";
    document.body.append(box);
    const pressed = () => [...buildBar(p).querySelectorAll(".sub-seg button")].map((b) => b.getAttribute("aria-pressed"));
    const press = (word: string) => withText(buildBar(p), word)!.click();
    try {
      app.state.view = "deploy";
      press("Sketch");
      expect(app.setView).toHaveBeenLastCalledWith("chat");
      app.state.view = "chat";
      await vi.waitFor(() => expect(pressed()).toEqual(["false", "true"]));
      const sketch = inline.inlineSketch(p.id)!;
      press("Chat");
      expect([pressed(), inline.inlineSketch(p.id)]).toEqual([["true", "false"], null]);
      press("Sketch");
      expect(inline.inlineSketch(p.id), "the same sketch, not a new one").toBe(sketch);
      // Taken out of the project with it open: the chat, which says so, is what shows.
      app.state.role = "guest";
      app.state.joined = [{ room: p.id, member: "m", name: "Mary", access: "collaborator", admitted: true, removed: true, connected: true, host_online: true, problem: null, omitted_beads: 0, outbox: [] }];
      expect(pressed()).toEqual(["true"]);
    } finally {
      inline.discardSketch(p.id);
      box.remove();
      app.state.view = "chat";
    }
  });

  it("puts the shown board's filters in Build's bar, and none in Discuss's", async () => {
    const { buildBar } = await import("./toolbar");
    const board = await import("../board");
    board.boardView(p, (async () => []) as never);
    app.state.view = "board";
    try {
      const sub = buildBar(p);
      expect([...sub.children].map((c) => c.className)).toEqual(["board-filters"]);
      expect([...sub.querySelectorAll(".board-filters button.filter-btn")].map((b) => b.textContent)).toEqual(["Show", "Size", "Priority", "Risk", "Not updated in"]);
      expect(sub.querySelector(".board-filter-menu"), "no menu open until a button is pressed").toBeNull();
    } finally {
      app.state.view = "chat";
      board.stopBoard();
    }
    expect(buildBar(p).querySelector(".board-filters")).toBeNull();
  });

  it("names the project on Discuss only for screen readers, and puts the members' circles right of the tabs", async () => {
    vi.doMock("../room", async (real) => ({ ...(await real<typeof import("../room")>()), memberAvatars: () => Object.assign(document.createElement("span"), { className: "member-avatars" }) }));
    try {
      const bar = (await import("./toolbar")).toolbar();
      const heading = bar.querySelector("h1")!;
      // The sidebar already shows the project's name; a visible copy beside the tabs repeated it.
      expect([heading.textContent, heading.className]).toEqual([p.name, "visually-hidden"]);
      expect(bar.querySelector(".view-toggle + .bar-end > .member-avatars")).not.toBeNull();
    } finally { vi.doUnmock("../room"); }
  });

  it("puts that bar at the top of Chat and Board only, and only in a project's view", async () => {
    const { withBuildBar } = await import("./toolbar");
    const main = (cls: string) => { const m = document.createElement("main"); m.className = cls; m.append(document.createElement("div")); return m; };
    const first = (m: HTMLElement) => m.firstElementChild?.className ?? "";
    expect([first(withBuildBar(main("chat"), p)), first(withBuildBar(main("board"), p))]).toEqual(["sub-bar build-bar", "sub-bar build-bar"]);
    expect(["memory", "deploy", "shipped", "library", "empty"].map((c) => first(withBuildBar(main(c), p)))).toEqual(["", "", "", "", ""]);
    expect(first(withBuildBar(main("chat"), undefined))).toBe("");
    app.state.mode = { kind: "settings" };
    try { expect(first(withBuildBar(main("chat"), p))).toBe(""); } finally { app.state.mode = { kind: "view" }; }
  });

  it("gives a guest Discuss and Build: Ship and Use are the host's", async () => {
    app.state.role = "guest";
    const { buildBar, toolbar } = await import("./toolbar");
    expect([...toolbar().querySelectorAll(".view-toggle button")].map((b) => b.textContent)).toEqual(["Discuss", "Build"]);
    // A view of the host's saved from before shows a guest Chat, and the bars say so.
    app.state.view = "deploy";
    const tabs = [...toolbar().querySelectorAll(".view-toggle button"), ...buildBar(p).querySelectorAll(".sub-seg button")];
    expect(tabs.map((b) => [b.textContent, b.getAttribute("aria-pressed")])).toEqual([["Discuss", "true"], ["Build", "false"], ["Chat", "true"], ["Sketch", "false"]]);
  });

  it.each(["collaborator", "viewer"] as const)("gives a %s who is let in Ship, for the merge queue, and none of an Owner's controls", async (access) => {
    app.state.role = "guest";
    const room = (id: string, admitted: boolean) => ({ room: id, member: "m", name: "Mary", access, admitted, removed: false, connected: true, host_online: true, problem: null, omitted_beads: 0, outbox: [] });
    // In several projects, each one's own room decides.
    app.state.joined = [room("other", false), room(p.id, true)];
    try {
      const { toolbar } = await import("./toolbar");
      const { sidebar } = await import("./sidebar");
      expect(["Ship", "Use", "Add agents", "Here", "Away"].filter((label) => byLabel(toolbar(), label))).toEqual(["Ship"]);
      const { projectView } = await import("./projectView");
      app.state.view = "deploy";
      expect(projectView()).toBeNull();
      expect(toolbar().querySelector('nav[aria-label="Breadcrumb"]')?.textContent).toBe("Yoke › Ship");
      app.state.view = "catchup";
      expect(projectView()).toBeNull();
      app.state.view = "chat";
      expect([withText(sidebar(), "People"), sidebar().querySelector(".people-invite")].map(Boolean)).toEqual([false, false]);
      // Not once they are shut out: the project's Mac sends them nothing.
      app.state.joined = [room("other", true), { ...room(p.id, true), removed: true }];
      expect(byLabel(toolbar(), "Ship")).toBeFalsy();
      // Nor before they are let in to this one.
      app.state.joined = [room("other", true), room(p.id, false)];
      expect(byLabel(toolbar(), "Ship")).toBeFalsy();
    } finally { app.state.role = "host"; app.state.joined = []; }
  });

  it("gives a guest's Library page the breadcrumb, with no tab to look pressed", async () => {
    app.state.role = "guest";
    app.state.view = "library";
    try {
      const bar = (await import("./toolbar")).toolbar();
      expect(bar.querySelector('nav[aria-label="Breadcrumb"]')?.textContent).toBe("Yoke › Library");
      expect(bar.querySelectorAll(".view-toggle button")).toHaveLength(0);
    } finally { app.state.view = "chat"; }
  });

  it("shows neither Discuss nor Build pressed on Ship, and Discuss goes to the chat even when the board was last", async () => {
    const { toolbar } = await import("./toolbar");
    try {
      app.state.view = "deploy";
      app.lastBuildView.mockReturnValue("board");
      const tabs = [...toolbar().querySelectorAll<HTMLElement>(".view-toggle button")];
      expect(tabs.map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "false", "true", "false"]);
      tabs[0].click();
      expect(app.setView).toHaveBeenLastCalledWith("chat");
    } finally { app.lastBuildView.mockReturnValue("chat"); app.state.view = "chat"; }
  });

  it("keeps the blocked count on Build, whichever view is open", async () => {
    const { noteBeads } = await import("../chat");
    const task = (id: string) => ({ id, title: id, description: "", status: "blocked", issue_type: "task", priority: 2, assignee: null, labels: [] as string[], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null });
    const { toolbar } = await import("./toolbar");
    noteBeads("p", [task("a"), task("b")]);
    try {
      for (const view of ["chat", "board", "deploy", "shipped"]) {
        app.state.view = view;
        expect([...toolbar().querySelectorAll(".view-toggle button")].map((b) => b.getAttribute("aria-label")), view).toEqual(["Discuss", "Build, 2 blocked", "Ship", "Use"]);
      }
    } finally { app.state.view = "chat"; noteBeads("p", []); }
  });

  it("puts a badge with the Blocked column's count on Build's tab, and none at zero", async () => {
    const { chat, noteBeads } = await import("../chat");
    // A project's first list is news even when empty: the first load draws.
    expect(noteBeads("first", [])).toBe(true);
    const blocked = (id: string, over = {}) => ({ id, title: id, description: "", status: "blocked", issue_type: "task", priority: 2, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null, ...over });
    // Two blocked tasks; an epic and a closed task don't count, as on the board.
    noteBeads("p", [blocked("a"), blocked("b"), blocked("e", { issue_type: "epic" }), blocked("c", { status: "closed" }), blocked("d", { status: "open" })]);
    const board = (await import("./toolbar")).toolbar().querySelector(".view-toggle button[aria-label^=Build]")!;
    expect(board.querySelector(".badge")?.textContent).toBe("2");
    expect(board.getAttribute("aria-label")).toBe("Build, 2 blocked");
    // The count follows the tab's name, hidden from screen readers, which hear it in the label.
    expect([board.getAttribute("title"), board.textContent, board.lastElementChild?.className, board.querySelector(".badge")?.getAttribute("aria-hidden")]).toEqual(["Build, 2 blocked", "Build2", "badge waiting", "true"]);
    // The same list again changes nothing shown, so the chat poll draws nothing.
    expect(noteBeads("p", [blocked("a"), blocked("b"), blocked("e", { issue_type: "epic" }), blocked("c", { status: "closed" }), blocked("d", { status: "open" })])).toBe(false);
    expect(noteBeads("p", Array.from({ length: 120 }, (_, i) => blocked(`x${i}`)))).toBe(true);
    expect((await import("./toolbar")).toolbar().querySelector(".view-toggle .badge")?.textContent).toBe("99+");
    expect(noteBeads("p", [blocked("d", { status: "open" })])).toBe(true);
    expect(chat.blocked.get("p")).toBe(0);
    const none = (await import("./toolbar")).toolbar().querySelector(".view-toggle button[aria-label^=Build]")!;
    expect([none.querySelector(".badge"), none.getAttribute("aria-label")]).toEqual([null, "Build"]);
  });

  it("shows Build's badge amber for tasks waiting on work, and no count for tasks that need you, which the Inbox lists", async () => {
    const { noteBeads } = await import("../chat");
    const task = (id: string, over = {}) => ({ id, title: id, description: "", status: "blocked", issue_type: "task", priority: 2, assignee: null, labels: [] as string[], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null, ...over });
    noteBeads("p", [task("a"), task("b"), task("e", { issue_type: "epic", status: "open", labels: ["needs-you"] })]);
    let board = (await import("./toolbar")).toolbar().querySelector(".view-toggle button[aria-label^=Build]")!;
    expect([board.querySelector(".badge")?.className, board.querySelector(".badge")?.textContent, board.getAttribute("aria-label")]).toEqual(["badge waiting", "2", "Build, 2 blocked"]);
    noteBeads("p", [task("a"), task("b"), task("c", { status: "open", labels: ["needs-you"] })]);
    const bar = (await import("./toolbar")).toolbar();
    board = bar.querySelector(".view-toggle button[aria-label^=Build]")!;
    // No count on Build: the tab's label still says it for screen readers.
    expect([bar.querySelectorAll(".badge").length, board.getAttribute("aria-label")]).toEqual([0, "Build, 1 task needs you, 3 blocked"]);
    expect(bar.querySelectorAll(".needs-you-review, .review-needs-you")).toHaveLength(0);
  });

  it("leaves an amber count to the tab: clicking it opens the board and no task", async () => {
    const { noteBeads } = await import("../chat");
    const blocked = { id: "a", title: "a", description: "", status: "blocked", issue_type: "task", priority: 2, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null };
    noteBeads("p", [blocked]);
    const { toolbar } = await import("./toolbar");
    const opened = vi.spyOn(await import("../board"), "openBead");
    toolbar().querySelector<HTMLElement>(".view-toggle .badge.waiting")!.click();
    expect([app.setView.mock.lastCall?.[0], opened.mock.calls.length]).toEqual(["board", 0]);
  });

  it("opens the room from Invite people, and the project details no longer have a Room row", async () => {
    const invite = (await import("./sidebar")).sidebar().querySelector<HTMLElement>("button.people-invite")!;
    expect(await drawn(invite, "UserPlus")).toBe(true);
    invite.click();
    const { dialogOverlay } = await import("./dialogs");
    const d = dialogOverlay()!;
    expect(d.querySelector("[role=dialog]")!.getAttribute("aria-label")).toBe("Share the Yoke project");
    expect(d.textContent).not.toContain("single-use link");
    // An X in the corner closes it; there is no Done footer.
    expect(named(d, "Done")).toBeUndefined();
    expect(d.querySelector("[role=dialog] > .dialog-x")!.getAttribute("aria-label")).toBe("Close");
    await flush();
    expect(call).toHaveBeenCalledWith("room_view", { id: "p" });
    const { chatView } = await import("./chatView");
    expect([...chatView(p as never).querySelectorAll(".facts dt")].map((x) => x.textContent)).not.toContain("Room");
    d.querySelector<HTMLElement>(".dialog-x")!.click();
    expect(dialogOverlay()).toBeNull();
  });

  it("draws the whole Share dialog first when the sidebar already read that the project isn't shared", async () => {
    const { waitingToJoin } = await import("../room");
    const { dialogOverlay, openDialog } = await import("./dialogs");
    waitingToJoin(p as never);
    await flush();
    const drawn: (string | null)[][] = [];
    app.render.mockImplementation(() => {
      const d = dialogOverlay();
      if (d) drawn.push([...d.querySelectorAll("h3, button.link")].map((x) => x.textContent));
    });
    openDialog("invite", "p");
    expect(drawn[0]).toEqual(["Invite people"]);
  });

  /** Add agents, on the Agents panel's heading. */
  const addAgentsButton = async () => named((await import("./agentsPanel")).agentsPanel(p as never), "Add agents to Yoke") as HTMLButtonElement | undefined;
  /** Add agents, with the Plow chat picker open unless `chats` is false. */
  const openAddAgent = async (chats = true) => {
    const add = (await addAgentsButton())!;
    add.click();
    const { dialogOverlay } = await import("./dialogs");
    const d = dialogOverlay()!;
    d.querySelector<HTMLElement>(".where-here")!.click();
    if (chats) d.querySelector<HTMLElement>(".type-tile.type-plow")!.click();
    await flush();
    return { add, d, dialogOverlay };
  };

  it("opens on where agents run: this Mac's list, or a worker Mac's setup in Settings", async () => {
    const add = (await addAgentsButton())!;
    add.click();
    const { dialogOverlay } = await import("./dialogs");
    const d = dialogOverlay()!;
    const where = d.querySelector<HTMLElement>('[role="group"][aria-label="Where agents run"]')!;
    const boxes = [...where.querySelectorAll<HTMLButtonElement>("button")];
    expect(boxes.map((b) => [b.className.includes("where-worker"), b.querySelector(".label")!.textContent])).toEqual([[false, "On this Mac"], [true, "+ Add another Mac"]]);
    const list = d.querySelector<HTMLElement>(".add-agent")!;
    expect([where.hidden, list.hidden]).toEqual([false, true]);
    boxes[0].click();
    expect([where.hidden, list.hidden]).toEqual([true, false]);
    d.querySelector<HTMLElement>(".dialog-x")!.click();

    add.click();
    vi.mocked(app.setMode).mockClear();
    dialogOverlay()!.querySelector<HTMLElement>(".where-worker")!.click();
    expect(dialogOverlay()).toBeNull();
    expect(app.setMode).toHaveBeenLastCalledWith({ kind: "settings" });
    const { macsSection } = await import("./macsSection");
    const macs = macsSection((async () => []) as never);
    expect(macs.element.querySelector<HTMLElement>("#mac-setup")!.hidden).toBe(false);
    macs.stop();
    // Settings opens at the part that holds the setup, not at the top of its section.
    const { settingsView, closeSettings } = await import("../settings");
    const settings = settingsView((async (cmd: string) => cmd === "get_settings" ? { bots: { aliases: {} }, tools: {}, guidelines: "", instructions: "" }
      : cmd === "machine_state" ? { available: false, machines: [] }
      : ["accounts_list", "kitchens_overview", "node_macs"].includes(cmd) ? [] : null) as never);
    document.body.append(settings);
    await vi.waitFor(() => expect(document.activeElement?.closest(".settings-macs > section")?.className).toBe("macs-section"));
    closeSettings();
    settings.remove();
  });

  it("opens on two parts: AI providers' tiles, then existing agents with the chat picker", async () => {
    const { d } = await openAddAgent(false);
    expect(d.querySelector(".dialog h2")!.textContent).toBe("Add agents to Yoke");
    const parts = [...d.querySelectorAll<HTMLElement>(".add-agent > section")];
    expect(parts.map((s) => s.querySelector("h3")!.textContent)).toEqual(["Connect AI providers", "Connect existing agents"]);
    const labels = (s: HTMLElement) => [...s.querySelectorAll<HTMLButtonElement>(".agent-types .type-tile")].map((t) => [t.querySelector(".label")!.textContent, t.disabled]);
    expect(labels(parts[0])).toEqual([["Claude", false], ["Codex", false], ["Plow agent", false], ["Grok", false], ["Muse", true], ["Claude account", false]]);
    expect(labels(parts[1])).toEqual([["Session", false]]);
    const tiles = [...d.querySelectorAll<HTMLButtonElement>(".agent-types .type-tile")];
    expect(tiles[4].textContent).toContain("Planned");
    expect(d.textContent).not.toContain("About");
    expect(d.textContent).not.toContain("Advanced");
    expect(d.textContent).not.toContain(`For ${app.state.projects[0].name}.`);
    expect(tiles[0].getAttribute("aria-description")).toBe("Works in this project");
    expect(tiles.every((t) => t.querySelector(".product-icon svg"))).toBe(true);
    expect(d.querySelector(".glyph")).toBeNull();
    expect(tiles[5].querySelector(".account-icon .icon")).not.toBeNull();
    const advanced = parts[1].querySelector<HTMLDetailsElement>("details.plow-chats")!;
    expect(advanced.open).toBe(false);
    expect(advanced.querySelector("summary")!.textContent).toBe("Plow chats");
    expect(advanced.querySelector(".bots")).toBeNull();
    expect(call).not.toHaveBeenCalledWith("list_plow_chats");
    // Opened by hand: the summary's toggle builds the picker, once.
    advanced.open = true;
    advanced.dispatchEvent(new Event("toggle"));
    expect(advanced.querySelector(".bots")).not.toBeNull();
    tiles[2].click();
    advanced.dispatchEvent(new Event("toggle"));
    expect(advanced.open).toBe(true);
    expect(advanced.querySelectorAll(".bots").length).toBe(1);
    expect(call.mock.calls.filter(([c]) => c === "list_plow_chats").length).toBe(1);
    expect(d.querySelector("form.hire")).toBeNull();
  });

  it("connects a session you run yourself from its own tile", async () => {
    const { d } = await openAddAgent(false);
    const tile = d.querySelector<HTMLButtonElement>(".type-session")!;
    const form = () => d.querySelector("form.hire")!.getAttribute("aria-label");
    tile.click();
    expect([tile.getAttribute("aria-pressed"), form()]).toEqual(["true", "Connect a session"]);
    // Its form opens in its own part, under Connect existing agents.
    expect(d.querySelector(".add-existing form.hire")).not.toBeNull();
    d.querySelector<HTMLButtonElement>(".type-hire")!.click();
    expect([tile.getAttribute("aria-pressed"), form()]).toEqual(["false", "New Claude agent"]);
  });

  it("opens the Grok and Codex desktop apps from their tiles", async () => {
    const { d } = await openAddAgent(false);
    document.body.append(d);
    try {
      withText(d, "GrokOwn app")!.click();
      expect(d.querySelector(".hire-box")!.textContent).toContain("Grok can't join this chat yet.");
      withText(d, "Open Grok Bot")!.click();
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith("open_in_app", { app: "grok" }));
      withText(d, "Codex")!.click();
      withText(d, "Open the Codex app")!.click();
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith("open_in_app", { app: "codex" }));
      withText(d, "Claude")!.click();
      expect(named(d, "Open the Codex app")).toBeUndefined();
    } finally {
      d.remove();
    }
  });

  it("offers a saved Codex account once the project's swarm can run agents on it", async () => {
    const before = accounts;
    const option = (d: HTMLElement) => [...(byLabel(d, "Account") as HTMLSelectElement).options].find((o) => o.value === "01cx");
    accounts = [{ id: "01cx", provider: "codex", label: "Second", dir: "/c", email: null, logged_in: true, meter: null }];
    try {
      for (const [ready, disabled] of [[null, true], [{ supported: true, sign_in_again: [] }, false]] as const) {
        codexAccounts = ready;
        const { d } = await openAddAgent(false);
        document.body.append(d);
        withText(d, "Codex")!.click();
        await vi.waitFor(() => expect(option(d)?.disabled).toBe(disabled));
        expect(call).toHaveBeenCalledWith("codex_accounts", { id: "p" });
        d.remove();
      }
    } finally {
      accounts = before;
      codexAccounts = null;
    }
  });

  it("adds a Codex agent: a free default name, the project folder, then kitchen hire", async () => {
    app.state.status = new Map([["p", { kitchen_id: "k", agents: [{ name: "codex-1", role: "eng", state: "idle", active: null }] }]]);
    const { d } = await openAddAgent(false);
    document.body.append(d);
    withText(d, "Codex")!.click();
    (byLabel(d, "Working folder") as HTMLInputElement).value = "/typed";
    withText(d, "Codex")!.click();
    expect((byLabel(d, "Working folder") as HTMLInputElement).value).toBe("/typed");
    withText(d, "Claude")!.click();
    withText(d, "Codex")!.click();
    const name = byLabel(d, "Name") as HTMLInputElement;
    const folder = byLabel(d, "Working folder") as HTMLInputElement;
    expect([name.value, folder.value]).toEqual(["Atlas", "/y"]);
    withText(d, "Choose…")!.click();
    await vi.waitFor(() => expect(folder.value).toBe("/Users/me/picked"));
    const add = withText(d, "Add")!;
    expect(add.className).toBe("btn primary");
    add.click();
    await vi.waitFor(() => expect(d.querySelector(".hire-status")!.textContent).toBe("Added Atlas on This Mac's Codex login. It's starting up and shows under Agents when it's ready."));
    expect(call).toHaveBeenCalledWith("agent_hire", { id: "p", name: "Atlas", folder: "/Users/me/picked", backend: "codex", account: "codex-default" });
    expect(app.refreshProject).toHaveBeenCalledWith("p");
    expect(JSON.parse(localStorage.getItem("yoke.kept") ?? "[]")).toContain("p:Atlas");
    expect(name.value).toBe("Cedar");
  });

  it("shares pending name reservations when switching runtimes before status refresh", async () => {
    const { d } = await openAddAgent(false);
    document.body.append(d);
    withText(d, "Claude")!.click();
    const add = withText(d, "Add") as HTMLButtonElement;
    await vi.waitFor(() => expect(add.disabled).toBe(false));
    expect((byLabel(d, "Name") as HTMLInputElement).value).toBe("Atlas");
    add.click();
    withText(d, "Codex")!.click();
    expect((byLabel(d, "Name") as HTMLInputElement).value).toBe("Cedar");
  });

  it("releases a pending name when the agent can't be added", async () => {
    const { d } = await openAddAgent();
    document.body.append(d);
    withText(d, "Codex")!.click();
    hired = { state: "problem", message: "Yoke can't find Codex on box.", commands: [], setup: null };
    withText(d, "Add")!.click();
    await vi.waitFor(() => expect(d.querySelector(".hire-status .notice")).not.toBeNull());
    withText(d, "Claude")!.click();
    expect((byLabel(d, "Name") as HTMLInputElement).value).toBe("Atlas");
    hired = new Error("no running swarm");
    withText(d, "Add")!.click();
    await vi.waitFor(() => expect(d.querySelector(".hire-status")!.textContent).toBe("no running swarm"));
    withText(d, "Codex")!.click();
    expect((byLabel(d, "Name") as HTMLInputElement).value).toBe("Atlas");
  });

  it("skips roster names, saved labels and project handles across both runtime choices", async () => {
    const { agents } = await import("../agents");
    agents.aliases = { p: { ATLAS: "Cedar" } };
    app.state.status = new Map([["p", { kitchen_id: "k", agents: [{ name: "ATLAS", role: "eng", state: "idle", active: null }] }]]);
    const oldProjects = app.state.projects;
    app.state.projects = [{ ...p, name: "Finch" }];
    try {
      const { d } = await openAddAgent(false);
      document.body.append(d);
      withText(d, "Codex")!.click();
      expect((byLabel(d, "Name") as HTMLInputElement).value).toBe("Moss");
      withText(d, "Claude")!.click();
      expect((byLabel(d, "Name") as HTMLInputElement).value).toBe("Moss");
    } finally { app.state.projects = oldProjects; }
  });

  it("says what to fix, each command to run in its own block with a copy button, when the agent can't be added", async () => {
    hired = { state: "problem", message: "Yoke can't find Codex on box. If it isn't installed, run these in Terminal on box, one at a time, to install it and sign in. Then click Add again.", commands: ["npm install -g @openai/codex", "codex login"], setup: null };
    const { d } = await openAddAgent();
    document.body.append(d);
    withText(d, "Codex")!.click();
    withText(d, "Add")!.click();
    await vi.waitFor(() => expect(d.querySelectorAll(".hire-status .code-block").length).toBe(2));
    const blocks = [...d.querySelectorAll(".hire-status .code-block")];
    expect(blocks.map((b) => b.querySelector("code")!.textContent)).toEqual(["npm install -g @openai/codex", "codex login"]);
    expect(blocks.every((b) => b.querySelector("button.code-copy"))).toBe(true);
    expect(d.querySelector(".hire-status .notice")!.textContent).toContain("run these in Terminal on box");
    expect(d.querySelector(".hire-status .notice code")).toBeNull();
    hired = new Error("kitchen hire on local: no running kitchen");
    withText(d, "Add")!.click();
    await vi.waitFor(() => expect(d.querySelector(".hire-status")!.textContent).toBe("kitchen hire on local: no running kitchen"));
    (byLabel(d, "Name") as HTMLInputElement).value = "two words";
    const calls = call.mock.calls.filter(([c]) => c === "agent_hire").length;
    withText(d, "Add")!.click();
    await flush();
    expect(d.querySelector(".hire-status")!.textContent).toBe("A name is letters, digits, - or _, with no spaces.");
    expect(call.mock.calls.filter(([c]) => c === "agent_hire").length).toBe(calls);
  });

  it("offers Host setup's own step as a button, with no command, where Yoke can do it", async () => {
    hired = { state: "problem", message: "Claude Code isn't signed in on this Mac. Sign in, then click Add again.", commands: [], setup: "sign_in" };
    const { d } = await openAddAgent();
    document.body.append(d);
    withText(d, "Claude")!.click();
    withText(d, "Add")!.click();
    await vi.waitFor(() => expect(withText(d, "Sign in to Claude…")).toBeTruthy());
    expect(d.querySelector(".hire-status code")).toBeNull();
    withText(d, "Sign in to Claude…")!.click();
    await vi.waitFor(() => expect(d.querySelector(".hire-status")!.textContent).toBe("Sign in in the Terminal window that opened, then click Add again."));
    expect(call).toHaveBeenCalledWith("setup_install", { step: "sign_in" });
  });

  it("keeps the install button to try again when Host setup's step fails", async () => {
    hired = { state: "problem", message: "Yoke can't find Claude Code on this Mac. Install it, sign in, then click Add again.", commands: [], setup: "claude" };
    setupFails = "Claude Code's installer failed: offline";
    const { d } = await openAddAgent();
    document.body.append(d);
    withText(d, "Claude")!.click();
    withText(d, "Add")!.click();
    await vi.waitFor(() => expect(withText(d, "Install Claude Code")).toBeTruthy());
    withText(d, "Install Claude Code")!.click();
    await vi.waitFor(() => expect(d.querySelector(".hire-status")!.textContent).toContain("Install Claude Code didn't work: Claude Code's installer failed: offline"));
    const again = withText(d, "Install Claude Code") as HTMLButtonElement;
    expect(again.disabled).toBe(false);
    setupFails = "";
    again.click();
    await vi.waitFor(() => expect(d.querySelector(".hire-status")!.textContent).toBe("Claude Code is installed. Click Add again."));
    expect(call).toHaveBeenCalledWith("setup_install", { step: "claude" });
  });

  it("leaves a newer result in place when an earlier setup step fails late", async () => {
    hired = { state: "problem", message: "Yoke can't find Claude Code on this Mac. Install it, sign in, then click Add again.", commands: [], setup: "claude" };
    let release!: () => void;
    setupGate = new Promise((r) => (release = r));
    setupFails = "Claude Code's installer failed: offline";
    const { d } = await openAddAgent();
    document.body.append(d);
    withText(d, "Claude")!.click();
    withText(d, "Add")!.click();
    await vi.waitFor(() => expect(withText(d, "Install Claude Code")).toBeTruthy());
    withText(d, "Install Claude Code")!.click();
    hired = { state: "hired" };
    withText(d, "Add")!.click();
    await vi.waitFor(() => expect(d.querySelector(".hire-status")!.textContent).toContain("Added Atlas"));
    release();
    await flush();
    expect(d.querySelector(".hire-status")!.textContent).toContain("Added Atlas");
    expect(d.textContent).not.toContain("didn't work");
  });

  it("leaves a newer result in place when an earlier setup step succeeds late", async () => {
    hired = { state: "problem", message: "Claude Code isn't signed in on this Mac. Sign in, then click Add again.", commands: [], setup: "sign_in" };
    let release!: () => void;
    setupGate = new Promise((r) => (release = r));
    const { d } = await openAddAgent();
    document.body.append(d);
    withText(d, "Claude")!.click();
    withText(d, "Add")!.click();
    await vi.waitFor(() => expect(withText(d, "Sign in to Claude…")).toBeTruthy());
    withText(d, "Sign in to Claude…")!.click();
    hired = { state: "hired" };
    withText(d, "Add")!.click();
    await vi.waitFor(() => expect(d.querySelector(".hire-status")!.textContent).toContain("Added Atlas"));
    release();
    await flush();
    expect(d.querySelector(".hire-status")!.textContent).toContain("Added Atlas");
  });

  it("shows plow setup in its own block when Plow isn't installed", async () => {
    chatList = { state: "no_plow" };
    const { d } = await openAddAgent();
    await vi.waitFor(() => expect(d.querySelector(".code-block code")?.textContent).toBe("plow setup"));
    const notice = d.querySelector(".code-block")!.parentElement!.querySelector(".notice")!;
    expect(notice.textContent).toContain("run this in Terminal");
    expect(notice.querySelector("code")).toBeNull();
  });

  it("starts a Claude agent on this Mac's node instead of kitchen when asked", async () => {
    const { d } = await openAddAgent();
    document.body.append(d);
    try {
      withText(d, "Claude")!.click();
      const node = d.querySelector<HTMLInputElement>(".hire-node input")!;
      expect(node.checked).toBe(false);
      node.checked = true;
      node.dispatchEvent(new Event("change"));
      expect((byLabel(d, "Account")?.closest("[hidden]") ?? null) !== null).toBe(true);
      withText(d, "Add")!.click();
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith("node_agent_start", { id: "p", name: "Atlas", folder: "/y" }));
      expect(call.mock.calls.some(([c]) => c === "agent_hire")).toBe(false);
      await vi.waitFor(() => expect(d.querySelector(".hire-status")!.textContent).toContain("Started Atlas on this Mac's node"));
      d.querySelector<HTMLButtonElement>(".node-agent-stop")!.click();
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith("node_agent_stop", { id: "p", agent: "a-1" }));
      await vi.waitFor(() => expect(d.querySelector(".hire-status")!.textContent).toBe("Stopped Atlas and everything it started."));
    } finally {
      d.remove();
    }
  });

  it("doesn't call a node agent the node has no record of finished when Stop it ends nothing", async () => {
    nodeStopped = "not_found";
    const { d } = await openAddAgent();
    document.body.append(d);
    try {
      withText(d, "Claude")!.click();
      const node = d.querySelector<HTMLInputElement>(".hire-node input")!;
      node.checked = true;
      node.dispatchEvent(new Event("change"));
      withText(d, "Add")!.click();
      await vi.waitFor(() => expect(d.querySelector(".node-agent-stop")).not.toBeNull());
      d.querySelector<HTMLButtonElement>(".node-agent-stop")!.click();
      await vi.waitFor(() => expect(d.querySelector(".hire-status")!.textContent).toBe("This Mac's node has no record of Atlas, so this Stop ended nothing and Atlas may still run."));
    } finally {
      d.remove();
    }
  });

  it("hires on the saved account with the most headroom unless the person picks another", async () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    const acc = (id: string, label: string, used: number, logged_in = true) => ({ id, provider: "claude", label, dir: id.endsWith("-default") ? "" : `/a/${id}`, email: null, logged_in, meter: { windows: [{ used_percent: used, resets_at: future }] } });
    accounts = [acc("claude-default", "This Mac's Claude login", 80), acc("work", "work@x.com", 20), acc("gone", "gone@x.com", 0, false)];
    const { d } = await openAddAgent();
    document.body.append(d);
    withText(d, "Claude")!.click();
    const pick = byLabel(d, "Account") as HTMLSelectElement;
    await vi.waitFor(() => expect(pick.value).toBe("work"));
    expect([...pick.options].map((o) => [o.textContent, o.disabled])).toEqual([
      ["This Mac's Claude login · 80% used", false],
      ["work@x.com · 20% used", false],
      ["gone@x.com · 0% used (signed out)", true],
    ]);
    withText(d, "Add")!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("agent_hire", { id: "p", name: "Atlas", folder: "/y", backend: "claude", account: "work" }));
    await vi.waitFor(() => expect(d.querySelector(".hire-status")!.textContent).toBe("Added Atlas on work@x.com. It's starting up and shows under Agents when it's ready."));
    pick.value = "claude-default";
    withText(d, "Add")!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("agent_hire", { id: "p", name: "Cedar", folder: "/y", backend: "claude", account: "claude-default" }));
  });

  it("offers the runtime's models and efforts, starts on the project's last choice, and hires with the pick", async () => {
    modelOffer = { models: ["sol", "luna", "astra"], efforts: ["low", "medium", "high", "xhigh", "max"], saved: { model: "luna", effort: "high" } };
    const { d } = await openAddAgent(false);
    document.body.append(d);
    withText(d, "Codex")!.click();
    const model = byLabel(d, "Model") as HTMLSelectElement;
    const effort = byLabel(d, "Effort") as HTMLSelectElement;
    await vi.waitFor(() => expect(model.value).toBe("luna"));
    expect(call).toHaveBeenCalledWith("agent_models", { id: "p", backend: "codex" });
    expect([...model.options].map((o) => o.textContent)).toEqual(["Default", "Sol", "Luna", "Astra"]);
    expect([...effort.options].map((o) => o.textContent)).toEqual(["Default", "Low", "Medium", "High", "Extra high", "Max"]);
    expect(effort.value).toBe("high");
    effort.value = "xhigh";
    withText(d, "Add")!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("agent_hire", expect.objectContaining({ name: "Atlas", backend: "codex", model: "luna", effort: "xhigh" })));
    await vi.waitFor(() => expect(d.querySelector(".hire-status")!.textContent).toContain("(Luna, extra high effort)"));
    // Back to Default sends neither, so the runtime chooses.
    model.value = "";
    effort.value = "";
    withText(d, "Add")!.click();
    await vi.waitFor(() => expect(call.mock.calls.filter(([c]) => c === "agent_hire").length).toBe(2));
    const last = call.mock.calls.filter(([c]) => c === "agent_hire").at(-1)![1] as Record<string, unknown>;
    expect(["model" in last, "effort" in last]).toEqual([false, false]);
  });

  it("starts a Claude account sign-in directly from Add agents without hiring", async () => {
    const { d } = await openAddAgent(false);
    document.body.append(d);
    withText(d, "Claude accountSign in")!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("account_signin_start", { provider: "claude" }));
    expect(d.querySelector('[aria-label="New Claude agent"]')).not.toBeNull();
    expect(d.querySelector('.type-tile[aria-pressed="true"]')?.textContent).toContain("Claude");
    expect(call.mock.calls.some(([cmd]) => cmd === "agent_hire")).toBe(false);
    withText(d.querySelector(".signin")!, "Cancel")!.click();
    expect(call).toHaveBeenCalledWith("account_signin_cancel");
  });

  it("keeps edited Claude fields and an active sign-in when the shortcut is clicked again", async () => {
    const { d } = await openAddAgent(false);
    document.body.append(d);
    withText(d, "Claude")!.click();
    const name = byLabel(d, "Name") as HTMLInputElement;
    const folder = byLabel(d, "Working folder") as HTMLInputElement;
    name.value = "my-agent";
    folder.value = "/my/project";
    withText(d, "Claude accountSign in")!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("account_signin_start", { provider: "claude" }));
    expect((byLabel(d, "Name") as HTMLInputElement).value).toBe("my-agent");
    expect((byLabel(d, "Working folder") as HTMLInputElement).value).toBe("/my/project");
    withText(d, "Claude accountSign in")!.click();
    await flush();
    expect(call.mock.calls.filter(([cmd]) => cmd === "account_signin_start")).toHaveLength(1);
    withText(d.querySelector(".signin")!, "Cancel")!.click();
  });

  it("walks a Claude sign-in from link to saved account, and stops one left behind", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { d } = await openAddAgent();
      document.body.append(d);
      withText(d, "Claude")!.click();
      const start = withText(d, "Sign in to another Claude account…") as HTMLButtonElement;
      start.click();
      expect(start.disabled).toBe(true);
      await vi.waitFor(() => expect(d.querySelector(".signin")!.textContent).toContain("Starting the Claude sign-in"));
      signinNext = { state: "open", provider: "claude", url: "https://claude.com/cai/oauth/authorize?x=1", code: null };
      vi.advanceTimersByTime(1000);
      await vi.waitFor(() => expect(withText(d, "Open in browser")).toBeDefined());
      // A poll that fails once doesn't end the sign-in: the next one asks again.
      const open = signinNext;
      signinNext = new Error("timed out");
      vi.advanceTimersByTime(1000);
      await flush();
      expect(withText(d, "Open in browser")).toBeDefined();
      expect(d.querySelector(".signin")!.textContent).not.toContain("timed out");
      signinNext = open;
      withText(d, "Open in browser")!.click();
      expect(call).toHaveBeenCalledWith("open_url", { url: "https://claude.com/cai/oauth/authorize?x=1" });
      withText(d, "Send code")!.click();
      expect(call.mock.calls.some(([c]) => c === "account_signin_code")).toBe(false);
      (byLabel(d, "Code from the sign-in page") as HTMLInputElement).value = "abc#def";
      // A poll with nothing new keeps the typed code.
      vi.advanceTimersByTime(1000);
      await flush();
      expect((byLabel(d, "Code from the sign-in page") as HTMLInputElement).value).toBe("abc#def");
      signinNext = { state: "saved", account: { id: "new", provider: "claude", label: "w@x.com" } };
      accounts = [{ id: "new", provider: "claude", label: "w@x.com", dir: "/a/new", email: "w@x.com", logged_in: true, meter: null }];
      withText(d, "Send code")!.click();
      expect(call).toHaveBeenCalledWith("account_signin_code", { code: "abc#def" });
      await vi.waitFor(() => expect(d.querySelector(".signin")!.textContent).toBe("Saved w@x.com. New agents can use it from now on."));
      await vi.waitFor(() => expect((byLabel(d, "Account") as HTMLSelectElement).value).toBe("new"));
      expect(start.disabled).toBe(false);

      // Started again, then the dialog goes away: the sign-in is stopped.
      signinNext = { state: "needs_name", provider: "claude" };
      start.click();
      // Polling begins once the start call has answered.
      await flush();
      vi.advanceTimersByTime(1000);
      await vi.waitFor(() => expect(byLabel(d, "Account name")).not.toBeNull());
      d.remove();
      vi.advanceTimersByTime(1000);
      expect(call).toHaveBeenCalledWith("account_signin_cancel");
    } finally {
      vi.useRealTimers();
      signinNext = { state: "idle" };
    }
  });

  it("leaves a newer tile's sign-in running when an older one's picker goes away", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      signinNext = { state: "starting", provider: "claude" };
      const { d } = await openAddAgent();
      document.body.append(d);
      withText(d, "Claude")!.click();
      withText(d, "Sign in to another Claude account…")!.click();
      await flush();
      const first = d.querySelector(".signin")!;
      withText(d, "Codex")!.click();
      expect(first.isConnected).toBe(false);
      withText(d, "Sign in to another ChatGPT account…")!.click();
      await flush();
      const polls = call.mock.calls.filter(([c]) => c === "account_signin_poll").length;
      vi.advanceTimersByTime(1000);
      await flush();
      // The newer picker polled; the older one noticed it was gone and left the session alone.
      expect(call.mock.calls.filter(([c]) => c === "account_signin_poll").length).toBe(polls + 1);
      expect(call.mock.calls.filter(([c]) => c === "account_signin_cancel")).toEqual([]);
      d.remove();
    } finally {
      vi.useRealTimers();
      signinNext = { state: "idle" };
    }
  });

  it("ends a sign-in whose polls keep failing, and one whose dialog closed while it started", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      signinNext = new Error("Yoke lost track of the sign-in");
      const { d } = await openAddAgent();
      document.body.append(d);
      withText(d, "Claude")!.click();
      const start = withText(d, "Sign in to another Claude account…") as HTMLButtonElement;
      start.click();
      await flush();
      const tick = async () => {
        vi.advanceTimersByTime(1000);
        await flush();
      };
      // Failures with an answer between them aren't "in a row".
      for (let i = 0; i < 3; i++) await tick();
      signinNext = { state: "starting", provider: "claude" };
      await tick();
      signinNext = new Error("Yoke lost track of the sign-in");
      for (let i = 0; i < 4; i++) await tick();
      expect(d.querySelector(".signin")!.textContent).toBe("Starting the Claude sign-in…Cancel");
      vi.advanceTimersByTime(1000);
      await vi.waitFor(() => expect(d.querySelector(".signin")!.textContent).toContain("Yoke lost track of the sign-in"));
      expect(start.disabled).toBe(false);
      expect(call.mock.calls.filter(([c]) => c === "account_signin_cancel").length).toBe(1);
      call.mockClear();

      signinNext = { state: "starting", provider: "claude" };
      start.click();
      d.remove();
      await flush();
      await flush();
      expect(call.mock.calls.filter(([c]) => c === "account_signin_cancel").length).toBe(1);
      // No timer was left polling for it.
      vi.advanceTimersByTime(3000);
      await flush();
      expect(call.mock.calls.filter(([c]) => c === "account_signin_poll")).toEqual([]);

    } finally {
      vi.useRealTimers();
      signinNext = { state: "idle" };
    }
  });

  it("starts Claude agents without a folder picker on another Mac", async () => {
    const remote = { ...p, kitchen: { host: "imac", name: "yoke" } };
    const { dialogOverlay, openDialog } = await import("./dialogs");
    app.selectedProject = () => remote;
    try {
      openDialog("bots", "p");
      const d = dialogOverlay()!;
      document.body.append(d);
      withText(d, "Claude")!.click();
      expect(named(d, "Choose…")).toBeUndefined();
      expect(named(d, "Claude account: Sign in")).toBeUndefined();
      expect((byLabel(d, "Name") as HTMLInputElement).value).toBe("Atlas");
      withText(d, "Add")!.click();
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith("agent_hire", { id: "p", name: "Atlas", folder: "/y", backend: "claude" }));
      expect(d.querySelector('[aria-label="Account"]')).toBeNull();
    } finally {
      app.selectedProject = () => p;
    }
  });

  it("adds an agent by picking one of the Plow chats, with no chat ID to copy", async () => {
    bots = { grok: "cht_g" };
    chatList = {
      state: "ready",
      chats: [
        { uid: "cht_g", name: "Grok", members: ["You", "Grok"], kind: "agent", people: [] },
        { uid: "cht_c", name: "Codex Bot", members: ["You", "Codex"], kind: "agent", people: [] },
      ],
    };
    const { d } = await openAddAgent();
    expect(call).toHaveBeenCalledWith("list_plow_chats");
    expect(d.textContent).toContain("Pick a Plow chat that has an agent in it. You can then talk to it in any chat by typing @name.");
    expect(d.textContent).not.toMatch(/uid|plow chat list/i);
    expect(d.querySelector(".bots input")).toBeNull();
    const rows = [...d.querySelectorAll<HTMLElement>(".chat-picks .pick")];
    expect(rows.map((r) => [r.textContent, (r as HTMLButtonElement).disabled])).toEqual([["GrokYou, GrokAdded as @grok", true], ["Codex BotYou, CodexAdd", false]]);
    rows[0].click();
    await flush();
    expect(call).not.toHaveBeenCalledWith("set_bot_alias", expect.anything());
    rows[1].click();
    await vi.waitFor(() => expect(d.querySelector(".chat-picks")?.textContent).toContain("Added as @codex-bot"));
    expect(call).toHaveBeenCalledWith("set_bot_alias", { alias: "codex-bot", chat: "cht_c" });
    expect(d.querySelector(".aliases")!.textContent).toBe("@grokGrokRemove@codex-botCodex BotRemove");
    // Where it went, and how to reach it, said beside the list it went to.
    const said = d.querySelector(".aliases")!.nextElementSibling!;
    expect([said.getAttribute("role"), said.textContent]).toEqual(["status", "Added @codex-bot, listed under Added. Type @codex-bot in any chat to message it, or click its name to rename it."]);
  });

  it("keeps chats with people out of the agents, and asks before adding one", async () => {
    bots = { swarm: "cht_s" };
    chatList = {
      state: "ready",
      chats: [
        { uid: "cht_g", name: "Grok", members: ["You", "Grok"], kind: "agent", people: [] },
        { uid: "cht_p", name: "Patrick, Sam", members: ["You", "Patrick", "Sam"], kind: "people", people: ["Patrick", "Sam"] },
        { uid: "cht_s", name: "Swarm", members: ["You", "Grok", "Ada"], kind: "people", people: ["Ada"] },
        { uid: "cht_me", name: "Just you", members: ["You"], kind: "own_line", people: [] },
      ],
    };
    const { d } = await openAddAgent();
    const agents = byLabel(d, "Agents in your Plow chats");
    expect([...agents.querySelectorAll(".chat-name")].map((n) => n.textContent)).toEqual(["Grok"]);
    const others = d.querySelector<HTMLDetailsElement>("details.other-chats")!;
    expect(others.open).toBe(false);
    expect(others.querySelector("summary")!.textContent).toBe("Other chats (3)");
    expect([...others.querySelectorAll(".pick .chat-name")].map((n) => n.textContent)).toEqual(["Patrick, Sam", "Swarm", "Just you"]);
    // An added chat that reaches people says so.
    expect(d.querySelector(".aliases")!.textContent).toContain("Reaches Ada");

    const patrick = () => [...others.querySelectorAll<HTMLElement>(".pick")].find((b) => b.textContent!.startsWith("Patrick, Sam"))!;
    document.body.append(d);
    patrick().click();
    await flush();
    expect(call).not.toHaveBeenCalledWith("set_bot_alias", expect.anything());
    const ask = d.querySelector<HTMLElement>(".confirm")!;
    expect(ask.textContent).toContain("This chat includes Patrick and Sam. Messages you @ will reach them.");
    expect(document.activeElement?.textContent).toBe("Cancel");
    // A redraw while it's open leaves focus where the user put it.
    const own = [...d.querySelectorAll<HTMLElement>(".aliases button.alias")][0];
    own.focus();
    (d.querySelector("details.other-chats") as HTMLDetailsElement).dispatchEvent(new Event("toggle"));
    withText(d, "Enter a chat ID manually")!.click();
    await flush();
    expect(d.querySelector(".confirm")!.contains(document.activeElement)).toBe(false);
    withText(ask, "Cancel")!.click();
    expect(d.querySelector(".confirm")).toBeNull();
    expect(call).not.toHaveBeenCalledWith("set_bot_alias", expect.anything());

    // The section stays open across a redraw.
    const othersNow = () => d.querySelector<HTMLDetailsElement>("details.other-chats")!;
    othersNow().open = true;
    othersNow().dispatchEvent(new Event("toggle"));
    [...othersNow().querySelectorAll<HTMLElement>(".pick")].find((b) => b.textContent!.startsWith("Patrick, Sam"))!.click();
    expect(othersNow().open).toBe(true);
    withText(d.querySelector(".confirm")!, "Add anyway")!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("set_bot_alias", { alias: "patrick-sam", chat: "cht_p" }));
    await vi.waitFor(() => expect(d.querySelector(".aliases")!.textContent).toContain("@patrick-samPatrick, SamReaches Patrick and Sam"));

    // Just you and this Mac: no one else to reach, so no question.
    [...othersNow().querySelectorAll<HTMLElement>(".pick")].find((b) => b.textContent!.startsWith("Just you"))!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("set_bot_alias", { alias: "me", chat: "cht_me" }));
  });

  it("keeps a press on Other chats and Add when the list redraws during it", async () => {
    const { installPressHold, resetPressHold } = await import("../pressHold");
    installPressHold(document);
    bots = { grok: "cht_g" };
    chatList = {
      state: "ready",
      chats: [
        { uid: "cht_g", name: "Grok", members: ["You", "Grok"], kind: "agent", people: [] },
        { uid: "cht_c", name: "Codex Bot", members: ["You", "Codex"], kind: "agent", people: [] },
        { uid: "cht_p", name: "Patrick", members: ["You", "Patrick"], kind: "people", people: ["Patrick"] },
      ],
    };
    const { d } = await openAddAgent();
    document.body.append(d);
    const others = () => d.querySelector<HTMLDetailsElement>("details.other-chats")!;
    const codex = () => [...d.querySelectorAll<HTMLElement>(".pick")].find((b) => b.textContent!.startsWith("Codex Bot"))!;
    const down = (on: Element) => on.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    const up = (on: Element) => on.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0 }));
    // Browsers send toggle in a later task than the click, by when a redraw has replaced the fold.
    const late = (e: Event) => e.stopImmediatePropagation();
    document.addEventListener("toggle", late, true);
    try {
      // The answer lands while the button is down: the list waits for the click.
      codex().click();
      const summary = others().querySelector("summary")!;
      // A press holds redraws for PRESS_HOLD_MS of real time, which a slow Mac can outlast: that clock and its timer stand still.
      vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
      const tick = () => vi.advanceTimersByTimeAsync(0);
      down(summary);
      const stale = codex();
      await tick();
      await tick();
      expect([summary.isConnected, d.querySelectorAll(".aliases > li").length]).toEqual([true, 1]);
      up(summary);
      summary.click();
      await tick();
      vi.useRealTimers();
      await vi.waitFor(() => expect(d.querySelectorAll(".aliases > li").length).toBe(2));
      expect([summary.isConnected, others().open]).toEqual([false, true]);

      // The answer lands right after the click: the fold stays as the press left it.
      others().querySelector("summary")!.click();
      withText(d, "Enter a chat ID manually")!.click();
      expect(others().open).toBe(false);

      // Add on a row drawn before that chat was added doesn't add it a second time.
      stale.click();
      await flush();
      expect(call.mock.calls.filter(([c]) => c === "set_bot_alias")).toEqual([["set_bot_alias", { alias: "codex-bot", chat: "cht_c" }]]);
    } finally {
      vi.useRealTimers();
      document.removeEventListener("toggle", late, true);
      resetPressHold();
      d.remove();
    }
  });

  it("Remove on a row whose agent was renamed during the press removes nothing and doesn't say it did", async () => {
    bots = { grok: "cht_g" };
    chatList = { state: "ready", chats: [{ uid: "cht_g", name: "Grok", members: ["You", "Grok"], kind: "agent", people: [] }] };
    const { d } = await openAddAgent();
    document.body.append(d);
    const stale = withText(d.querySelector(".aliases")!, "Remove")!;
    withText(d, "@grok")!.click();
    const field = d.querySelector<HTMLInputElement>("input.rename")!;
    field.value = "helper";
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(d.querySelector(".aliases")!.textContent).toContain("@helper"));
    stale.click();
    await flush();
    expect(call.mock.calls.filter(([c]) => c === "remove_bot_alias")).toEqual([]);
    expect(d.textContent).toContain("Renamed @grok to @helper.");
    d.remove();
  });

  it("renames an added agent inline", async () => {
    bots = { "codex-bot": "cht_c" };
    chatList = { state: "ready", chats: [{ uid: "cht_c", name: "Codex Bot", members: ["You", "Codex"], kind: "agent", people: [] }] };
    const { d } = await openAddAgent();
    withText(d, "@codex-bot")!.click();
    const field = byLabel(d, "New name for @codex-bot") as HTMLInputElement;
    field.value = "codex";
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(d.querySelector(".aliases")?.textContent).toBe("@codexCodex BotRemove"));
    expect(call).toHaveBeenCalledWith("rename_bot_alias", { from: "codex-bot", to: "codex" });
  });

  it("shows why a rename failed, and Escape in the field cancels the rename but keeps the dialog", async () => {
    bots = { a: "cht_a", b: "cht_b" };
    const { d, dialogOverlay } = await openAddAgent();
    document.body.append(d);
    withText(d, "@a")!.click();
    let field = byLabel(d, "New name for @a") as HTMLInputElement;
    field.value = "b";
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect([...d.querySelectorAll("[role=status]")].at(-1)?.textContent).toBe("@b is already taken"));
    expect(d.querySelector(".aliases")!.textContent).toBe("@aRemove@bRemove");

    withText(d, "@a")!.click();
    field = byLabel(d, "New name for @a") as HTMLInputElement;
    field.value = "half-typ";
    esc(field);
    expect(dialogOverlay()).toBe(d);
    expect(d.querySelector("input.rename")).toBeNull();
    expect(document.activeElement?.textContent).toBe("@a");
    field.dispatchEvent(new Event("blur"));
    await flush();
    expect(call).not.toHaveBeenCalledWith("rename_bot_alias", { from: "a", to: "half-typ" });
  });

  it("keeps a half-typed name, its caret and focus through a redraw, and saves it once they leave", async () => {
    bots = { a: "cht_a" };
    const { d } = await openAddAgent();
    document.body.append(d);
    const field = () => byLabel(d, "New name for @a") as HTMLInputElement;
    withText(d, "@a")!.click();
    await flush();
    const typed = field();
    typed.value = "half";
    typed.setSelectionRange(2, 2);
    const row = typed.closest("li")!;
    // As Chromium does when a redraw takes the field off the page.
    const append = Element.prototype.append;
    const taken = vi.spyOn(Element.prototype, "append").mockImplementation(function (this: Element, ...nodes) {
      if (nodes.includes(typed) && typed === document.activeElement) typed.blur();
      append.apply(this, nodes);
    });
    withText(d, "Enter a chat ID manually")!.click();
    taken.mockRestore();
    await flush();
    expect(row.isConnected).toBe(false);
    expect(document.activeElement).toBe(field());
    expect([field().value, field().selectionStart]).toEqual(["half", 2]);
    expect(call).not.toHaveBeenCalledWith("rename_bot_alias", expect.anything());
    field().blur();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("rename_bot_alias", { from: "a", to: "half" }));
    d.remove();
  });

  it("gives the next agent a name field of its own after a rename is cancelled", async () => {
    bots = { a: "cht_a", b: "cht_b" };
    const { d } = await openAddAgent();
    document.body.append(d);
    withText(d, "@a")!.click();
    esc(byLabel(d, "New name for @a")!);
    withText(d, "@b")!.click();
    const field = d.querySelector<HTMLInputElement>("input.rename");
    expect([field?.getAttribute("aria-label"), field?.value]).toEqual(["New name for @b", "b"]);
    d.remove();
  });

  it("a blur that comes once the dialog is gone saves nothing", async () => {
    bots = { a: "cht_a" };
    const { d, dialogOverlay } = await openAddAgent();
    document.body.append(d);
    withText(d, "@a")!.click();
    const field = byLabel(d, "New name for @a") as HTMLInputElement;
    field.value = "zzz";
    d.dispatchEvent(new MouseEvent("click"));
    expect(dialogOverlay()).toBeNull();
    d.remove();
    field.dispatchEvent(new Event("blur"));
    await flush();
    expect(call).not.toHaveBeenCalledWith("rename_bot_alias", expect.anything());
  });

  it("ignores a second pick while the first is saving", async () => {
    chatList = { state: "ready", chats: [{ uid: "cht_1", name: "Grok", members: ["You"], kind: "agent", people: [] }, { uid: "cht_2", name: "Grok", members: ["You"], kind: "agent", people: [] }] };
    const { d } = await openAddAgent();
    const [one, two] = d.querySelectorAll<HTMLElement>(".chat-picks .pick");
    one.click();
    two.click();
    await vi.waitFor(() => expect(d.querySelector(".aliases")?.textContent).toBe("@grokGrokRemove"));
    expect(call.mock.calls.filter(([c]) => c === "set_bot_alias")).toEqual([["set_bot_alias", { alias: "grok", chat: "cht_1" }]]);
  });

  it.each([
    ["an empty list", { state: "ready", chats: [] }, "isn't in any chats yet"],
    ["no plow", { state: "no_plow" }, "Plow isn't installed on this Mac"],
    ["plow signed out", { state: "signed_out", detail: "no credential" }, "Plow isn't signed in on this Mac"],
    ["a failed list", new Error("timed out"), "couldn't load your Plow chats (timed out)"],
  ])("says what to do for %s, not a blank list, and tries again", async (_, list, words) => {
    chatList = list;
    const { d } = await openAddAgent();
    expect(d.querySelector(".chat-picks")).toBeNull();
    expect(d.querySelector(".bots [role=status]")!.textContent).toContain(words);
    chatList = { state: "ready", chats: [{ uid: "cht_g", name: "Grok", members: ["You", "Grok"], kind: "agent", people: [] }] };
    withText(d, "Try again")!.click();
    await vi.waitFor(() => expect(d.querySelectorAll(".chat-picks .pick").length).toBe(1));
  });

  it.each([
    ["an agent: added under its name", "agent", "Added @atlas, listed under Plow chats. Type @atlas in any chat to talk to Atlas.", true],
    ["a person: texted but not added", "people", "Plow doesn't know +1 415 555 0100 as an agent, so Yoke didn't add it.", false],
  ])("starts a chat from the Plow agent tile with %s", async (_, kind, note, adds) => {
    started = { chat: { uid: "cht_new", name: "Atlas", members: ["You", "Atlas"], kind, people: kind === "people" ? ["Atlas"] : [] }, created: true };
    const { d } = await openAddAgent();
    const form = d.querySelector<HTMLFormElement>("form.start-chat")!;
    expect(form.textContent).toContain("Your Plow agent texts it: “Hi! This chat connects you to Yoke. Requests for you will come here.”");
    (byLabel(d, "Agent's number or email") as HTMLInputElement).value = "+1 415 555 0100";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(form.querySelector("[role=status]")!.textContent).toContain(note));
    expect(call).toHaveBeenCalledWith("start_plow_chat", { handle: "+1 415 555 0100", text: "Hi! This chat connects you to Yoke. Requests for you will come here." });
    expect(call.mock.calls.some(([c]) => c === "set_bot_alias")).toBe(adds);
    if (adds) await vi.waitFor(() => expect(d.querySelector(".aliases")?.textContent).toBe("@atlasAtlasRemove"));
  });

  it.each([
    ["an agent already added: keeps its name", { atlas: "cht_new" }, "", "Atlas is already added as @atlas."],
    ["a name that won't save: says the chat started", {}, "disk full", "The chat with +1 415 555 0100 started, but Yoke couldn't add it: disk full. Click Text this agent again: it won't text twice."],
  ])("starts a chat with %s", async (_, had, fails, note) => {
    bots = { ...had };
    aliasFails = fails;
    started = { chat: { uid: "cht_new", name: "Atlas", members: ["You", "Atlas"], kind: "agent", people: [] }, created: false };
    const { d } = await openAddAgent();
    const form = d.querySelector<HTMLFormElement>("form.start-chat")!;
    const input = byLabel(d, "Agent's number or email") as HTMLInputElement;
    input.value = "+1 415 555 0100";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(form.querySelector("[role=status]")!.textContent).toBe(note));
    expect(call.mock.calls.filter(([c]) => c === "set_bot_alias").length).toBe(fails ? 1 : 0);
    // The handle stays for a retry only when the name wasn't saved.
    expect(input.value).toBe(fails ? "+1 415 555 0100" : "");
  });

  it("says why a chat couldn't start, and texts nothing more", async () => {
    started = new Error("a number needs its country code, like +1 415 555 0100");
    const { d } = await openAddAgent();
    const form = d.querySelector<HTMLFormElement>("form.start-chat")!;
    (byLabel(d, "Agent's number or email") as HTMLInputElement).value = "415 555 0100";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(form.querySelector("[role=status]")!.textContent).toBe("a number needs its country code, like +1 415 555 0100"));
    expect(call.mock.calls.filter(([c]) => c === "start_plow_chat").length).toBe(1);
    expect(call).not.toHaveBeenCalledWith("set_bot_alias", expect.anything());
    expect(form.querySelector("button")!.disabled).toBe(false);
  });

  it("keeps a manual chat ID behind a link that says where to find it; Escape or a click outside closes", async () => {
    const { add, d, dialogOverlay } = await openAddAgent();
    expect(dialogOverlay()).toBe(d);
    withText(d, "Enter a chat ID manually")!.click();
    expect(d.querySelector(".manual .code-block code")!.textContent).toBe("PLOW_HOME=/Users/me/.plow plow chat list --pretty");
    expect(d.querySelector(".manual .help code")).toBeNull();
    (byLabel(d, "Name") as HTMLInputElement).value = "grok";
    (byLabel(d, "Chat ID") as HTMLInputElement).value = "cht_1";
    d.querySelector(".manual form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(d.querySelector(".aliases")?.textContent).toBe("@grokRemove"));
    expect(call).toHaveBeenCalledWith("set_bot_alias", { alias: "grok", chat: "cht_1" });
    esc();
    expect(dialogOverlay()).toBeNull();
    add.click();
    const again = dialogOverlay()!;
    again.dispatchEvent(new MouseEvent("click"));
    expect(dialogOverlay()).toBeNull();
  });

  it("offers Invite people only once the room relay answers", async () => {
    app.state.relayUp = false;
    const { sidebar } = await import("./sidebar");
    expect([named(sidebar(), "Invite people"), !!(await addAgentsButton())]).toEqual([undefined, true]);
    app.state.relayUp = true;
    expect(sidebar().querySelector(".people-invite")).not.toBeNull();
  });

  it("shows the project's people and a plus to invite another, and no agent, in the project's bar", async () => {
    vi.doMock("../room", async (real) => ({ ...(await real<typeof import("../room")>()), memberAvatars: () => Object.assign(document.createElement("span"), { className: "member-avatars" }) }));
    try {
      app.state.status.set("p", { agents: [{ name: "Dragon", role: "sous", state: "busy", backend: "claude" }] });
      const { toolbar } = await import("./toolbar");
      const bar = toolbar();
      expect([bar.querySelector(".kind"), bar.querySelector(".meta"), bar.textContent!.includes("Dragon")]).toEqual([null, null, false]);
      const plus = bar.querySelector(".member-avatars")!.nextElementSibling as HTMLButtonElement;
      expect([plus.className, plus.getAttribute("aria-label"), plus.disabled]).toEqual(["bar-invite", "Invite people", false]);
      plus.click();
      const { dialogOverlay } = await import("./dialogs");
      expect(dialogOverlay()!.querySelector("[role=dialog]")!.getAttribute("aria-label")).toBe("Share the Yoke project");
      dialogOverlay()!.dispatchEvent(new MouseEvent("click"));
      app.state.relayUp = false;
      expect(named(toolbar(), "Invite people")).toBeUndefined();
    } finally {
      vi.doUnmock("../room");
      app.state.status.delete("p");
    }
  });

  it("puts Invite people at the top right of the People page, and it opens the room", async () => {
    const { toolbar } = await import("./toolbar");
    app.state.mode = { kind: "people" };
    try {
      const bar = toolbar();
      const invite = bar.querySelector<HTMLButtonElement>("button.page-invite")!;
      expect(invite.textContent).toBe("Invite people");
      // After the breadcrumb, before Here/Away and Stop.
      expect(invite.compareDocumentPosition(byLabel(bar, "Here")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      invite.click();
      const { dialogOverlay } = await import("./dialogs");
      expect(dialogOverlay()!.querySelector("[role=dialog]")!.getAttribute("aria-label")).toBe("Share the Yoke project");
      dialogOverlay()!.dispatchEvent(new MouseEvent("click"));
      app.state.relayUp = false;
      expect(named(toolbar(), "Invite people")).toBeUndefined();
    } finally {
      app.state.mode = { kind: "view" };
    }
  });

  it("greys Invite people out, saying why, for an admitted Owner while the relay is down", async () => {
    app.state.role = "guest";
    app.state.relayUp = false;
    app.state.joined = [{ room: p.id, member: "m", name: "Mary", access: "owner", admitted: true, removed: false, connected: true, host_online: true, problem: null, omitted_beads: 0, outbox: [] }];
    const why = "Yoke is waiting for a connection to sharing.";
    const icon = (await import("./sidebar")).sidebar().querySelector<HTMLButtonElement>("button.people-invite")!;
    expect([icon.disabled, icon.title, icon.getAttribute("aria-description")]).toEqual([true, why, why]);
    const { toolbar } = await import("./toolbar");
    const plus = toolbar().querySelector<HTMLButtonElement>("button.bar-invite")!;
    expect([plus.disabled, plus.title, plus.getAttribute("aria-description")]).toEqual([true, why, why]);
    app.state.mode = { kind: "people" };
    try {
      const b = toolbar().querySelector<HTMLButtonElement>("button.page-invite")!;
      expect([b.disabled, b.title, b.getAttribute("aria-description")]).toEqual([true, why, why]);
    } finally {
      app.state.mode = { kind: "view" };
    }
  });

  it("gives a guest neither Invite people nor Add agents (D9)", async () => {
    app.state.role = "guest";
    const bar = (await import("./toolbar")).toolbar();
    expect([named(bar, "Invite people"), await addAgentsButton()].map(Boolean)).toEqual([false, false]);
  });

  it.each([
    ["owner", true, false, true], ["owner", false, false, false], ["owner", true, true, false],
  ] as const)("draws joined controls for %s (admitted %s, removed %s)", async (access, admitted, removed, owner) => {
    app.state.role = "guest";
    app.state.joined = [{ room: p.id, member: "m", name: "Mary", access, admitted, removed, connected: true, host_online: true, problem: null, omitted_beads: 0, outbox: [] }];
    const { toolbar } = await import("./toolbar");
    const { sidebar } = await import("./sidebar");
    const bar = toolbar();
    for (const label of ["Ship", "Use", "Invite people", "Here", "Away"]) {
      expect(!!named(bar, label), label).toBe(owner);
    }
    expect(!!(await addAgentsButton()), "Add agents").toBe(owner);
    expect(!!named(sidebar(), "People"), "People").toBe(owner);
    const invite = named(sidebar(), "Invite people");
    expect(!!invite, "Invite people").toBe(owner);
    const add = (await openSidebar()).querySelector<HTMLElement>(".add-proj")!;
    expect(!!add).toBe(true);
    add.click();
    expect(app.setMode).toHaveBeenCalledWith({ kind: "add" });
    if (!owner) return;
    const addAgents = (await addAgentsButton())!;
    expect(addAgents.disabled).toBe(false);
    expect((byLabel(bar, "Away") as HTMLButtonElement).disabled).toBe(true);
    invite!.click();
    const dialog = (await import("./dialogs")).dialogOverlay()!;
    expect(dialog.querySelector(".dialog")?.textContent).toContain("Copy invite link");
    expect(call).not.toHaveBeenCalledWith("room_view", expect.anything());
    // Add agents can also ask the host's app, which starts the agent on the host's Mac.
    addAgents.click();
    const adding = (await import("./dialogs")).dialogOverlay()!;
    const form = adding.querySelector<HTMLFormElement>('form[aria-label="Request an agent"]')!;
    expect(form).not.toBeNull();
    expect(adding.querySelector('[name="folder"]')).toBeNull();
    withText(adding.querySelector<HTMLElement>('[aria-label="Kinds of agent"]')!, "Codex")!.closest("button")!.click();
    form.querySelector<HTMLInputElement>('[name="cook"]')!.value = "helper";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(call).toHaveBeenCalledWith("guest_hire", { id: p.id, name: "helper", backend: "codex" });
    expect(call).not.toHaveBeenCalledWith("agent_hire", expect.anything());
    // It says it waits for the host's approval, and lists how the host answered once they do.
    await vi.waitFor(() => expect(form.querySelector(".hire-status")?.textContent).toContain("Nothing starts until they approve it"));
    // Approved on a full Mac, it waits for room, and whoever asked can cancel it.
    app.state.joined[0].hires = [{ id: "a0", name: "scout", state: "room" }];
    await vi.waitFor(() => expect(adding.querySelector(".held-agents")?.textContent).toContain("waits for room on the owner's Mac and starts by itself."), { timeout: 3000 });
    adding.querySelector<HTMLButtonElement>(".held-agent-cancel")!.click();
    expect(call).toHaveBeenCalledWith("chat_cancel", { id: p.id, message: "a0" });
    await vi.waitFor(() => expect(app.state.joined[0].hires).toEqual([]));
    app.state.joined[0].hires = [{ id: "a1", name: "helper", state: "refused", error: "the owner declined it." }];
    await vi.waitFor(() => expect(adding.querySelector(".held-agents")?.textContent).toContain("helper wasn't added: the owner declined it."), { timeout: 3000 });
    // Once the owner's name is known, their answer names them too.
    app.state.joined[0].host = { name: "Lena Ortiz" };
    await vi.waitFor(() => expect(adding.querySelector(".held-agents")?.textContent).toContain("helper wasn't added: Lena Ortiz declined it."), { timeout: 3000 });
    adding.querySelector<HTMLButtonElement>(".held-agent-dismiss")!.click();
    expect(call).toHaveBeenCalledWith("guest_dismiss", { id: p.id, msg: "a1" });
    app.state.joined[0].access = "collaborator";
    expect((await import("./dialogs")).dialogOverlay()).toBeNull();
  });

  it("starts an admitted Owner's own agent on their Mac, in their own project, and asks the host for nothing", async () => {
    const own = { id: "mine", name: "Garden", folder: "/garden", kitchen: { host: "local", name: "garden" }, subtitle: "" };
    const far = { id: "far", name: "Attic", folder: "/attic", kitchen: { host: "mini", name: "attic" }, subtitle: "" };
    app.state.role = "host";
    app.state.projects = [p, far, own];
    const mine: import("../app").GuestView = { room: p.id, member: "m", name: "Mary", access: "owner", admitted: true, removed: false, connected: true, host_online: true, problem: null, omitted_beads: 0, outbox: [], host: { name: "Dana" }, hires: [{ id: "h1", name: "helper", state: "waiting" }], offers: [{ name: "builder-mary", runtime: "claude", state: "withdrawn" }] };
    // Another project they joined first says nothing of this one's agents.
    app.state.joined = [{ ...mine, room: "elsewhere", hires: [], offers: [] }, mine];
    try {
      call.mockClear();
      const { openDialog, dialogOverlay } = await import("./dialogs");
      openDialog("bots", p.id);
      const adding = dialogOverlay()!;
      // Whose Mac is a choice they can see: their own to start with, the host's as a request.
      const places = [...adding.querySelectorAll<HTMLButtonElement>('[aria-label="Whose Mac it runs on"] button')];
      expect(places.map((b) => [b.querySelector(".label")!.textContent, b.getAttribute("aria-pressed")])).toEqual([["On my Mac", "true"], ["Ask for one on Dana's Mac", "false"]]);
      const asking = adding.querySelector<HTMLElement>(".ask-host")!;
      expect(asking.hidden).toBe(true);
      // A request they sent before shows, but never chooses the host's Mac for them.
      expect(adding.querySelector(".held-agents")!.textContent).toContain("helper waits for Dana's approval.");
      places[1].click();
      expect(asking.hidden).toBe(false);
      expect(asking.querySelector(".help")!.textContent).toContain("This sends Dana a request for an agent on their Mac, not on yours.");
      expect(asking.querySelector('button[type="submit"]')!.textContent).toBe("Send request");
      expect(adding.querySelector<HTMLElement>('form[aria-label="Your own agent"]')!.closest("[hidden]")).not.toBeNull();
      places[0].click();
      expect(asking.hidden).toBe(true);
      const form = adding.querySelector<HTMLFormElement>('form[aria-label="Your own agent"]')!;
      expect(form.querySelector(".help")!.textContent).toContain("with nobody to ask");
      // A new folder for the joined project comes first, then their own projects on this Mac, never
      // one on another Mac.
      const place = form.querySelector<HTMLSelectElement>('[name="own-project"]')!;
      const choices = () => [...place.options].map((o) => o.value);
      expect(choices()).toEqual(["", "mine"]);
      expect(place.value).toBe("");
      const name = form.querySelector<HTMLInputElement>('[name="own-agent"]')!;
      const submit = () => form.dispatchEvent(new Event("submit", { cancelable: true }));
      // Once the accounts on this Mac are known.
      const ready = () => vi.waitFor(() => expect(form.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled).toBe(false));
      await ready();
      name.value = "Builder-Mary";
      submit();
      expect(form.querySelector(".hire-status")!.textContent).toContain("already used");
      // Nor one of an agent already running on this Mac.
      await vi.waitFor(() => expect(adding.querySelector('[aria-label="Your running agents"]')).not.toBeNull());
      name.value = "acme-merger";
      submit();
      expect(form.querySelector(".hire-status")!.textContent).toContain("already used");
      name.value = "builder-2";
      place.value = "mine";
      submit();
      await vi.waitFor(() => expect(form.querySelector(".hire-status")!.textContent).toContain("Started builder-2 on this Mac, in Garden."));
      expect(call).toHaveBeenCalledWith("node_agent_start", { id: "mine", name: "builder-2", folder: "/garden", backend: "claude" });
      expect(call).not.toHaveBeenCalledWith("guest_hire", expect.anything());
      // The one they started is added, and it alone: their other running agent is only listed here.
      const offered = () => call.mock.calls.filter(([c]) => c === "guest_offer_agent").map(([, a]) => a);
      expect(offered()).toEqual([{ id: p.id, name: "builder-2" }]);
      const running = adding.querySelector('[aria-label="Your running agents"]')!;
      expect([...running.querySelectorAll(".name")].map((n) => n.textContent)).toEqual(["acme-merger"]);
      expect(call.mock.calls.filter(([c, a]) => c !== "own_agents_here" && JSON.stringify(a ?? {}).includes("acme-merger"))).toEqual([]);
      running.querySelector<HTMLButtonElement>("button")!.click();
      await vi.waitFor(() => expect(running.textContent).toContain("Sent"));
      expect(offered().at(-1)).toEqual({ id: p.id, name: "acme-merger" });
      form.querySelector<HTMLButtonElement>(".node-agent-stop")!.click();
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith("node_agent_stop", { id: "mine", agent: "a-1" }));
      // Picking Codex starts the next one on it, and presses that tile alone. The choice for an agent
      // on the host's Mac is its own.
      const kinds = [...form.querySelectorAll<HTMLButtonElement>('[aria-label="Kind of your agent"] button')];
      const pressed = () => kinds.map((b) => [b.textContent, b.getAttribute("aria-pressed")]);
      expect(pressed()).toEqual([["Claude", "true"], ["Codex", "false"]]);
      kinds[1].click();
      expect(pressed()).toEqual([["Claude", "false"], ["Codex", "true"]]);
      expect([...adding.querySelectorAll('[aria-label="Kinds of agent"] button')].map((b) => b.getAttribute("aria-pressed"))).toEqual(["true", "false"]);
      await ready();
      name.value = "builder-3";
      submit();
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith("node_agent_start", { id: "mine", name: "builder-3", folder: "/garden", backend: "codex" }));
      await vi.waitFor(() => expect(offered().at(-1)).toEqual({ id: p.id, name: "builder-3" }));
      await vi.waitFor(() => expect(form.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled).toBe(false));
      // A new folder for the project: the agent starts there, for the joined project, still on Codex, and joins it.
      name.value = "builder-4";
      place.value = "";
      submit();
      await vi.waitFor(() => expect(form.querySelector(".hire-status")!.textContent).toContain("Started builder-4 on this Mac, in /Users/me/Projects/Launch."));
      expect(call).toHaveBeenCalledWith("guest_own_agent_start", { id: p.id, name: "builder-4", folder: "", backend: "codex" });
      expect(offered().at(-1)).toEqual({ id: p.id, name: "builder-4" });
      form.querySelector<HTMLButtonElement>(".node-agent-stop")!.click();
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith("guest_own_agent_stop", { id: p.id, agent: "a-2" }));
      // Theirs from here on, for the next agent too, unless they choose another.
      expect(place.value).toBe("/Users/me/Projects/Launch");
      withText(form, "Choose…")!.click();
      await vi.waitFor(() => expect(place.value).toBe("/Users/me/picked"));
      expect(place.selectedOptions[0].textContent).toBe("picked (/Users/me)");
      expect(choices()).toEqual(["/Users/me/picked", "/Users/me/Projects/Launch", "", "mine"]);
      kinds[0].click();
      await ready();
      name.value = "builder-5";
      submit();
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith("guest_own_agent_start", { id: p.id, name: "builder-5", folder: "/Users/me/picked", backend: "claude" }));
      await vi.waitFor(() => expect(app.state.joined.map((v) => v.folder)).toEqual([undefined, "/Users/me/picked"]));
      // With no project of their own here it still works, and opens on the folder they last used.
      app.state.projects = [p, far];
      openDialog("bots", p.id);
      const again = dialogOverlay()!.querySelector<HTMLSelectElement>('[name="own-project"]')!;
      expect([...again.options].map((o) => o.value)).toEqual(["/Users/me/picked", ""]);
      expect(again.value).toBe("/Users/me/picked");
    } finally {
      app.state.projects = [p];
    }
  });

  it.each([["claude", "Claude", "Claude", 0], ["codex", "Codex", "ChatGPT", 1]] as const)("has an invited Admin nobody is signed in for on %s sign in, see the account, and start on it", async (backend, label, vendor, tile) => {
    app.state.role = "guest";
    app.state.projects = [p];
    app.state.joined = [{ room: p.id, member: "m", name: "Mary", access: "owner", admitted: true, removed: false, connected: true, host_online: true, problem: null, omitted_beads: 0, outbox: [], host: { name: "Dana" }, hires: [], offers: [] }];
    const login = (id: string, logged_in: boolean, name: string, dir = "") => ({ id, provider: backend, label: name, dir, email: null, logged_in, meter: null });
    const own = login(`${backend}-default`, false, `This Mac's ${label} login`);
    accounts = [own];
    signinNext = { state: "starting", provider: backend };
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    call.mockClear();
    try {
      const { openDialog, dialogOverlay } = await import("./dialogs");
      openDialog("bots", p.id);
      const adding = dialogOverlay()!;
      document.body.append(adding);
      const form = adding.querySelector<HTMLFormElement>('form[aria-label="Your own agent"]')!;
      const start = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
      const press = () => form.dispatchEvent(new Event("submit", { cancelable: true }));
      const calls = (cmd: string) => call.mock.calls.filter(([c]) => c === cmd).map(([, a]) => a);
      const help = () => form.querySelector<HTMLElement>(".account-pick > .help")!;
      const poll = async () => { await flush(); vi.advanceTimersByTime(1000); await flush(); };
      expect(start.disabled).toBe(true);
      await flush();
      expect(calls("account_signin_start")).toEqual([]);
      // Picking the kind starts its sign-in, once.
      const kind = form.querySelectorAll<HTMLButtonElement>('[aria-label="Kind of your agent"] button')[tile];
      kind.click();
      await vi.waitFor(() => expect(calls("account_signin_start")).toEqual([{ provider: backend }]));
      kind.click();
      await flush();
      expect(calls("account_signin_start")).toHaveLength(1);
      press();
      expect(form.querySelector(".hire-status")!.textContent).toContain("Sign in first");

      // Cancelled: nothing was started or offered, and it says what to do.
      withText(form.querySelector(".signin")!, "Cancel")!.click();
      expect(calls("account_signin_cancel")).toHaveLength(1);
      expect([start.disabled, help().hidden, help().textContent]).toEqual([true, false, `You aren't signed in to ${vendor} on this Mac. Sign in, then start your agent.`]);

      // Failed: the same, with why and Try again.
      withText(form, `Sign in to ${vendor}…`)!.click();
      signinNext = { state: "failed", provider: backend, message: "It timed out." };
      await poll();
      expect(form.querySelector(".signin")!.textContent).toBe("It timed out.Try again");
      expect([start.disabled, help().hidden]).toEqual([true, false]);
      press();
      for (const cmd of ["guest_own_agent_start", "guest_offer_agent"]) expect(calls(cmd)).toEqual([]);

      // Signed in: the account shows, and nothing starts until they press Start.
      signinNext = { state: "starting", provider: backend };
      withText(form, "Try again")!.click();
      accounts = [own, login("acc-9", true, "zqxv@example.com", "/a/9")];
      signinNext = { state: "saved", account: { id: "acc-9", provider: backend, label: "zqxv@example.com" } };
      await poll();
      await vi.waitFor(() => expect(start.disabled).toBe(false));
      expect(form.querySelector<HTMLSelectElement>('[name="account"]')!.selectedOptions[0].textContent).toBe("zqxv@example.com");
      expect(help().hidden).toBe(true);
      expect(form.querySelector(".signin")!.textContent).toBe("Saved zqxv@example.com. Press Start on this Mac to start your agent.");
      expect(calls("guest_own_agent_start")).toEqual([]);
      form.querySelector<HTMLInputElement>('[name="own-agent"]')!.value = "scout";
      press();
      await vi.waitFor(() => expect(calls("guest_offer_agent")).toEqual([{ id: p.id, name: "scout" }]));
      expect(calls("guest_own_agent_start")).toEqual([{ id: p.id, name: "scout", folder: "", backend, account: "acc-9" }]);
      adding.remove();
    } finally {
      vi.useRealTimers();
      accounts = [];
      signinNext = { state: "idle" };
    }
  });

  describe("the account of an invited Admin's own agent", () => {
    const saved = (id: string, email: string, used: number, more = {}) => ({ id, provider: "claude", label: email, dir: id.endsWith("-default") ? "" : `/a/${id}`, email, logged_in: true, meter: { windows: [{ used_percent: used, resets_at: Date.now() / 1000 + 9999 }] }, ...more });
    const mac = (used: number, more = {}) => saved("claude-default", "sam@example.com", used, { label: "This Mac's Claude login", ...more });
    const twins = [mac(60, { same_login_as: "sam@example.com" }), saved("acc-sam", "sam@example.com", 60, { mac_login: true })];
    const other = saved("acc-other", "other@example.com", 5);
    let adding: HTMLElement;
    const open = async () => {
      app.state.role = "guest";
      app.state.projects = [p];
      app.state.joined = [{ room: p.id, member: "m", name: "Mary", access: "owner", admitted: true, removed: false, connected: true, host_online: true, problem: null, omitted_beads: 0, outbox: [], host: { name: "Dana" }, hires: [], offers: [] }];
      call.mockClear();
      const { openDialog, dialogOverlay } = await import("./dialogs");
      openDialog("bots", p.id);
      adding = dialogOverlay()!;
      document.body.append(adding);
      const form = adding.querySelector<HTMLFormElement>('form[aria-label="Your own agent"]')!;
      await flush();
      const [start, pick] = [form.querySelector<HTMLButtonElement>('[type="submit"]')!, form.querySelector<HTMLSelectElement>('[name="account"]')!];
      return {
        form, start, pick,
        help: form.querySelector<HTMLElement>(".account-pick > .help")!,
        another: () => { withText(form, "Sign in to another Claude account…")!.click(); return flush(); },
        poll: async () => { await flush(); vi.advanceTimersByTime(1000); await flush(); },
        /** The account a press on Start names. */
        starts: async () => {
          form.dispatchEvent(new Event("submit", { cancelable: true }));
          await vi.waitFor(() => expect(call.mock.calls.map(([c]) => c)).toContain("guest_own_agent_start"));
          return (call.mock.calls.find(([c]) => c === "guest_own_agent_start")![1] as { account?: string }).account;
        },
      };
    };
    beforeEach(() => void vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }));
    afterEach(() => {
      adding.remove();
      vi.useRealTimers();
      accounts = [];
      signinNext = { state: "idle" };
    });

    it.each([["this Mac's own login", [mac(5)], undefined], ["a saved account", [mac(5, { logged_in: false }), other], "acc-other"]] as const)("can still start on %s after a sign-in was cancelled or timed out", async (_, list, account) => {
      accounts = list;
      signinNext = { state: "starting", provider: "claude" };
      const f = await open();
      await f.another();
      expect(f.start.disabled).toBe(true);
      withText(f.form.querySelector(".signin")!, "Cancel")!.click();
      expect(f.start.disabled).toBe(false);
      await f.another();
      signinNext = { state: "failed", provider: "claude", message: "It timed out." };
      await f.poll();
      expect(f.form.querySelector(".signin")!.textContent).toBe("It timed out.Try again");
      expect([f.start.disabled, f.help.hidden]).toEqual([false, true]);
      expect(await f.starts()).toBe(account);
    });

    it("starts on the saved account it names, when this Mac's login is signed in to it too", async () => {
      accounts = twins;
      const f = await open();
      expect([...f.pick.options].map((o) => o.textContent)).toEqual(["sam@example.com · 60% used"]);
      expect(await f.starts()).toBe("acc-sam");
    });

    it("picks the account just signed in to, not the one with more room, and waits until it is listed", async () => {
      accounts = [mac(60), other];
      signinNext = { state: "starting", provider: "claude" };
      const f = await open();
      expect(f.pick.value).toBe("acc-other");
      await f.another();
      let listed!: (all: unknown) => void;
      accounts = new Promise((done) => (listed = done));
      signinNext = { state: "saved", account: { id: "acc-sam", provider: "claude", label: "sam@example.com" } };
      await f.poll();
      expect(f.form.querySelector(".signin")!.textContent).toContain("Saved sam@example.com.");
      expect(f.start.disabled).toBe(true);
      listed([...twins, other]);
      await flush();
      expect([f.pick.value, f.pick.selectedOptions[0].textContent, f.start.disabled]).toEqual(["acc-sam", "sam@example.com · 60% used", false]);
      expect(await f.starts()).toBe("acc-sam");
    });

    it("never puts another account in place of one just signed in to that can't be used", async () => {
      accounts = [mac(60), other];
      signinNext = { state: "starting", provider: "claude" };
      const f = await open();
      await f.another();
      accounts = [mac(60), other, saved("acc-new", "new@example.com", 1, { logged_in: false })];
      signinNext = { state: "saved", account: { id: "acc-new", provider: "claude", label: "new@example.com" } };
      await f.poll();
      expect([f.pick.value, f.start.disabled, f.help.hidden]).toEqual(["acc-new", true, false]);
      // Theirs to change.
      f.pick.value = "acc-other";
      f.pick.dispatchEvent(new Event("change"));
      expect([f.start.disabled, f.help.hidden]).toEqual([false, true]);
      expect(await f.starts()).toBe("acc-other");
    });

    it("starts nothing and says why when this Mac's accounts can't be read", async () => {
      accounts = new Error("accounts.json is damaged");
      const f = await open();
      expect([f.start.disabled, f.help.hidden]).toEqual([true, false]);
      expect(f.help.textContent).toBe("Couldn't read the accounts on this Mac, so your agent can't start. Close Add agents and open it again to retry. What went wrong: accounts.json is damaged");
      f.form.dispatchEvent(new Event("submit", { cancelable: true }));
      expect(call.mock.calls.map(([c]) => c)).not.toContain("guest_own_agent_start");
    });
  });

  it("offers an invited Admin the owner's Mac only while the project has agents there", async () => {
    app.state.role = "guest";
    app.state.joined = [{ room: p.id, member: "m", name: "Mary", access: "owner", admitted: true, removed: false, connected: true, host_online: true, problem: null, omitted_beads: 0, outbox: [], hires: [{ id: "h1", name: "helper", state: "waiting" }] }];
    const before = app.state.status.get(p.id);
    try {
      app.state.status.set(p.id, { kitchen_id: "k", agents: [] });
      const { openDialog, dialogOverlay } = await import("./dialogs");
      openDialog("bots", p.id);
      const adding = dialogOverlay()!;
      const where = adding.querySelector<HTMLElement>('[aria-label="Whose Mac it runs on"]')!;
      const asking = adding.querySelector<HTMLElement>(".ask-host")!;
      const own = () => adding.querySelector<HTMLElement>('form[aria-label="Your own agent"]')!.closest("[hidden]") === null;
      where.querySelector<HTMLButtonElement>(".where-host")!.click();
      expect([where.hidden, asking.hidden, own()]).toEqual([false, false, false]);
      // The owner took their agents away while it was open: only their own Mac is left, and what they asked for.
      app.state.status.set(p.id, { kitchen_id: "", agents: [], without_agents: true });
      await vi.waitFor(() => expect([where.hidden, asking.hidden, own()]).toEqual([true, true, true]), { timeout: 3000 });
      expect(adding.querySelector(".held-agents")!.textContent).toContain("helper waits for the owner's approval.");
      // The choice returns once the owner sets up agents.
      app.state.status.set(p.id, { kitchen_id: "k", agents: [] });
      await vi.waitFor(() => expect([where.hidden, own()]).toEqual([false, true]), { timeout: 3000 });
      app.state.status.set(p.id, { kitchen_id: "", agents: [], without_agents: true });
      openDialog("bots", p.id);
      expect(dialogOverlay()!.querySelector<HTMLElement>('[aria-label="Whose Mac it runs on"]')!.hidden).toBe(true);
    } finally {
      if (before === undefined) app.state.status.delete(p.id);
      else app.state.status.set(p.id, before);
    }
  });

  it.each([["collaborator", false], ["viewer", false], ["owner", false], ["collaborator", true], ["owner", true]] as const)("gives a Mac that only joined, as %s (removed %s), Add project for a project of its own", async (access, removed) => {
    app.state.role = "guest";
    app.state.joined = [{ room: p.id, member: "m", name: "Mary", access, admitted: true, removed, connected: true, host_online: true, problem: null, omitted_beads: 0, outbox: [] }];
    (await openSidebar()).querySelector<HTMLElement>(".add-proj")!.click();
    expect(app.setMode).toHaveBeenLastCalledWith({ kind: "add" });
  });
});

 it("does not expose host machine metadata in the guest toolbar tooltip", async () => {
  app.state.role = "guest";
  const bar = (await import("./toolbar")).toolbar();
  expect(bar.querySelector(".meta[title]")).toBeNull();
 });
