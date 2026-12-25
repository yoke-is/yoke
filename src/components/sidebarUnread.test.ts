// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  state: { role: "host", projects: [{ id: "p", name: "Yoke", kitchen: { host: "local", name: "p" } }, { id: "q", name: "Site", kitchen: { host: "local", name: "q" } }], mode: { kind: "view" }, view: "chat", selected: "q", loadError: null },
  call: vi.fn(async () => null), render: vi.fn(), select: vi.fn(), setMode: vi.fn(), setView: vi.fn(), loadProjects: vi.fn(), removeProject: vi.fn(), renameProject: vi.fn(),
  selectedProject: () => undefined,
}));
vi.mock("../app", () => app);
const inbox = vi.hoisted(() => ({ talk: new Set<string>(), counts: {} as Record<string, number>, mentions: {} as Record<string, number>, badge: 0, unread: 0 }));
vi.mock("./inboxView", () => ({
  inboxBadge: () => inbox.badge,
  inboxUnreadCount: () => inbox.unread,
  mentionCounts: vi.fn(() => new Map(Object.entries(inbox.mentions))),
  hasAgentTalk: (p: string) => inbox.talk.has(p),
  unreadCount: (p: string, kind: string) => inbox.counts[`${p}:${kind}`] ?? 0,
}));
const lights = vi.hoisted(() => new Map<string, { color: string; why: string }>());
vi.mock("../statusLights", () => ({ ensureLights: () => {}, lightOf: (p: { id: string }) => lights.get(p.id) ?? null }));
vi.mock("./allocation", () => ({ allocationBadge: () => null, shareLabel: () => null, syncAllocation: () => {} }));
vi.mock("../commandPalette", () => ({ commandPaletteButton: () => null }));
vi.mock("./accountMenu", () => ({ accountMenu: () => null }));

beforeEach(() => {
  app.state.role = "host";
  inbox.talk = new Set();
  inbox.counts = {};
  inbox.mentions = {};
  inbox.badge = 0;
  inbox.unread = 0;
  app.select.mockReset();
  lights.clear();
  app.state.selected = "q";
  app.state.mode = { kind: "view" };
  setProjectMenu(false);
  setProjectMenu(true);
});

const { setProjectMenu, sidebar } = await import("./sidebar");

it("shows each project's unread count beside its name, capped at 99+", () => {
  inbox.counts = { "p:chat": 3, "q:chat": 120 };
  const badges = [...sidebar().querySelectorAll("ul.projects .unread-badge")].map((b) => b.textContent);
  expect(badges).toEqual(["3", "99+"]);
});

it("lists no Agent conversations: they open from the agents panel", () => {
  inbox.talk = new Set(["p", "q"]);
  inbox.counts = { "p:agents": 2 };
  const el = sidebar();
  expect([el.querySelector("[aria-label='Agent conversations']"), el.querySelector(".agent-talk")]).toEqual([null, null]);
  expect([...el.querySelector(".project-menu")!.children].map((x) => x.className || x.tagName)).toEqual(["menu-head", "projects"]);
});

it("puts Inbox first, above the projects and the other rows; a guest's sidebar starts at the projects", () => {
  const order = () => [...sidebar().querySelectorAll<HTMLElement>("nav.side > button, nav.side > .project-switcher, nav.side > .project-sections > button")]
    .map((el) => (el.classList.contains("project-switcher") ? "projects" : el.textContent!.replace(/\d+$/, "")));
  // The Inbox lists what only the person can do: there is no Hands row of its own.
  expect(order()).toEqual(["Inbox", "projects", "People", "Help"]);
  app.state.role = "guest";
  expect(order()[0]).toBe("projects");
  expect(order()).not.toContain("Inbox");
});

it("gives a guest Mac the People row only where it is an admitted Owner", () => {
  const rows = () => [...sidebar().querySelectorAll<HTMLElement>("nav.side > button, nav.side > .project-sections > button")].map((el) => el.textContent);
  const st = app.state as typeof app.state & { joined?: unknown };
  app.state.role = "guest";
  app.state.selected = "q";
  try {
    st.joined = [{ room: "q", access: "collaborator", admitted: true, removed: false }];
    expect(rows()).not.toContain("People");
    st.joined = [{ room: "q", access: "owner", admitted: true, removed: false }];
    expect(rows()).toContain("People");
    st.joined = [{ room: "q", access: "owner", admitted: false, removed: false }];
    expect(rows()).not.toContain("People");
  } finally {
    delete st.joined;
  }
});

it("shows the Inbox count as a red pill while anything there is unread, and white once it has all been seen", () => {
  const pill = () => {
    const b = sidebar().querySelector<HTMLElement>("nav.side > button .inbox-badge");
    return b && [b.textContent, b.classList.contains("unread"), b.getAttribute("aria-label")];
  };
  expect(pill()).toBeNull();
  inbox.badge = 3;
  inbox.unread = 2;
  expect(pill()).toEqual(["3", true, "3 waiting, 2 unread"]);
  inbox.unread = 0;
  expect(pill()).toEqual(["3", false, "3 waiting, all seen"]);
});

it("turns a project's row blue while messages there @-mention you unopened, with how many", async () => {
  inbox.mentions = { q: 2 };
  inbox.counts = { "q:chat": 3 };
  const { mentionCounts } = await import("./inboxView");
  vi.mocked(mentionCounts).mockClear();
  const rows = [...sidebar().querySelectorAll<HTMLElement>("ul.projects .proj")];
  expect(rows.map((r) => r.classList.contains("mentioned"))).toEqual([false, true]);
  const badge = rows[1].querySelector(".mention-badge")!;
  expect([badge.textContent, badge.getAttribute("aria-label")]).toEqual(["@2", "2 messages mention you, not opened yet"]);
  expect(rows[1].querySelector(".unread-badge")!.textContent).toBe("3");
  // One read serves every row.
  expect(mentionCounts).toHaveBeenCalledTimes(1);
  inbox.mentions = { p: 1 };
  expect(sidebar().querySelector("ul.projects .proj.mentioned .mention-badge")!.textContent).toBe("@");
});

it("keeps the projects in a dropdown that, closed, still shows what's new or mentions you in the others", () => {
  setProjectMenu(false);
  inbox.counts = { "p:chat": 4, "q:chat": 2 };
  inbox.mentions = { p: 1 };
  const el = sidebar();
  expect(el.querySelector("ul.projects")).toBeNull();
  const trigger = el.querySelector<HTMLElement>("button.project-switch")!;
  expect([trigger.querySelector(".name-text")!.textContent, trigger.getAttribute("aria-expanded")]).toEqual(["Site", "false"]);
  // Site is open: only Yoke's count and mention are hidden in the menu, so they show here.
  expect([trigger.querySelector(".switch-marks .unread-badge")!.textContent, trigger.querySelector(".switch-marks .mention-badge")!.textContent]).toEqual(["4", "@"]);
  expect(trigger.title).toBe("Site: switch project or make a new one. 1 message mentions you in other projects. 4 new in other projects' chats");
  inbox.counts = {};
  inbox.mentions = {};
  expect(sidebar().querySelector(".switch-marks")!.childElementCount).toBe(0);
});

it("switches project from the open dropdown and closes it", () => {
  const row = [...sidebar().querySelectorAll<HTMLButtonElement>(".project-menu button.proj")].find((b) => b.querySelector(".name-text")!.textContent === "Yoke")!;
  row.click();
  expect(app.select).toHaveBeenCalledWith("p");
  expect(sidebar().querySelector(".project-menu")).toBeNull();
});

it("closes the dropdown on Escape inside it, but not on an Escape that answers something else", () => {
  document.body.replaceChildren(sidebar());
  const dialog = document.body.appendChild(document.createElement("dialog"));
  dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(sidebar().querySelector(".project-menu")).not.toBeNull();
  document.body.querySelector(".project-menu .proj")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(sidebar().querySelector(".project-menu")).toBeNull();
  document.body.replaceChildren();
});

it("shows only the active project while the dropdown is closed: another that needs you is in the button's tooltip", () => {
  lights.set("p", { color: "red", why: "2 blocked tasks" });
  setProjectMenu(false);
  const el = sidebar();
  expect(el.textContent).not.toContain("Yoke");
  expect(el.querySelector<HTMLElement>("button.project-switch")!.title).toBe("Site: switch project or make a new one. Yoke needs you: 2 blocked tasks");
});

it("marks the closed button red, with why, in a window with no Inbox to list what another project needs", () => {
  const mark = () => sidebar().querySelector(".project-switch .need-mark");
  setProjectMenu(false);
  lights.set("p", { color: "red", why: "1 question waits on your answer" });
  inbox.counts = { "p:chat": 4 };
  expect(mark()).toBeNull();
  app.state.role = "guest";
  expect([mark()?.getAttribute("role"), mark()?.getAttribute("aria-label")]).toEqual(["img", "Yoke needs you: 1 question waits on your answer"]);
  // The project on screen has its own colour on the button.
  lights.set("q", lights.get("p")!);
  lights.set("p", { color: "amber", why: "imac is slow to answer" });
  expect(mark()).toBeNull();
});

it("closes the dropdown when a shortcut moves to another project or page, or the keyboard leaves it", async () => {
  expect(sidebar().querySelector(".project-menu")).not.toBeNull();
  app.state.selected = "p";
  expect(sidebar().querySelector(".project-menu")).toBeNull();
  setProjectMenu(true);
  app.state.mode = { kind: "add" };
  expect(sidebar().querySelector(".project-menu")).toBeNull();
  setProjectMenu(true);
  document.body.replaceChildren(sidebar());
  const outside = document.body.appendChild(document.createElement("button"));
  document.body.querySelector(".project-menu .proj")!.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: outside }));
  await new Promise((r) => setTimeout(r));
  expect(sidebar().querySelector(".project-menu")).toBeNull();
  document.body.replaceChildren();
});

it("closes the dropdown once a right-click, Ctrl-click or middle click outside it ends, not on the press", async () => {
  // Ctrl-click on the Mac presses the main button and ends in a context menu, with no click.
  const presses = [
    ["right-click", { button: 2 }, "contextmenu"],
    ["Ctrl-click", { button: 0, ctrlKey: true }, "contextmenu"],
    ["middle click", { button: 1 }, "auxclick"],
  ] as const;
  for (const [how, press, end] of presses) {
    setProjectMenu(true);
    document.body.replaceChildren(sidebar());
    const outside = document.body.appendChild(document.createElement("main"));
    outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, ...press }));
    await new Promise((r) => setTimeout(r));
    expect(sidebar().querySelector(".project-menu"), `${how}: open until the press ends`).not.toBeNull();
    outside.dispatchEvent(new MouseEvent(end, { bubbles: true, detail: 1, ...press }));
    await new Promise((r) => setTimeout(r));
    expect(sidebar().querySelector(".project-menu"), how).toBeNull();
  }
  document.body.replaceChildren();
});

it("closes the dropdown when the keyboard leaves it after a right-click whose menu took the release", async () => {
  // In WebKit a right-click's context menu takes the release: the press ends in contextmenu, with no pointerup.
  document.body.replaceChildren(sidebar());
  const outside = document.body.appendChild(document.createElement("button"));
  outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 2 }));
  outside.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, button: 2 }));
  await new Promise((r) => setTimeout(r));
  expect(sidebar().querySelector(".project-menu")).toBeNull();
  setProjectMenu(true);
  document.body.replaceChildren(sidebar(), outside);
  document.body.querySelector(".project-menu .proj")!.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: outside }));
  await new Promise((r) => setTimeout(r));
  expect(sidebar().querySelector(".project-menu"), "Tab out of the reopened menu").toBeNull();
  document.body.replaceChildren();
});

it("leaves the dropdown open after a click inside it, or in a dialog it opened", async () => {
  document.body.replaceChildren(sidebar());
  const dialog = document.body.appendChild(document.createElement("dialog"));
  for (const target of [document.body.querySelector(".project-menu")!, dialog]) {
    target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    target.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0 }));
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 }));
    await new Promise((r) => setTimeout(r));
    expect(sidebar().querySelector(".project-menu"), target.tagName).not.toBeNull();
  }
  document.body.replaceChildren();
});
