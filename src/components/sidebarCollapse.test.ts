// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { Bell, Inbox } from "lucide";

const app = vi.hoisted(() => ({
  state: { role: "host", projects: [{ id: "p", name: "Yoke", kitchen: { host: "local", name: "p" } }, { id: "q", name: "Site", kitchen: { host: "local", name: "q" } }], mode: { kind: "view" }, view: "chat", selected: "q", loadError: null },
  call: vi.fn(async () => null), render: vi.fn(), select: vi.fn(), setMode: vi.fn(), setView: vi.fn(), loadProjects: vi.fn(), removeProject: vi.fn(), renameProject: vi.fn(),
  selectedProject: () => undefined,
}));
vi.mock("../app", () => app);
const inbox = vi.hoisted(() => ({ badge: 0, unread: 0, counts: {} as Record<string, number>, mentions: {} as Record<string, number> }));
vi.mock("./inboxView", () => ({
  inboxBadge: () => inbox.badge,
  inboxUnreadCount: () => inbox.unread,
  mentionCounts: () => new Map(Object.entries(inbox.mentions)),
  hasAgentTalk: () => false,
  unreadCount: (p: string, kind: string) => inbox.counts[`${p}:${kind}`] ?? 0,
}));
vi.mock("../statusLights", () => ({ ensureLights: () => {}, lightOf: () => null }));
vi.mock("./allocation", () => ({ allocationBadge: () => null, shareLabel: () => null, syncAllocation: () => {} }));
vi.mock("../commandPalette", () => ({ commandPaletteButton: () => Object.assign(document.createElement("button"), { className: "command-launch" }) }));
vi.mock("./accountMenu", () => ({ accountMenu: () => null }));

const { keepingFocus } = await import("../dom");
const { sidebar } = await import("./sidebar");
const panes = await import("./panes");
const { icon } = await import("./icons");

beforeEach(() => {
  localStorage.clear();
  panes.loadPanes();
  inbox.badge = 0;
  inbox.unread = 0;
  inbox.counts = {};
  inbox.mentions = {};
  app.render.mockReset();
  app.state.mode = { kind: "view" };
});

const toggle = (el: HTMLElement) => el.querySelector<HTMLButtonElement>(".side-toggle")!;
const sideWidth = () => document.documentElement.style.getPropertyValue("--side-w");

it("folds the sidebar to its icons and opens it again, keeping the choice for this window", () => {
  const open = sidebar();
  expect([open.classList.contains("collapsed"), toggle(open).getAttribute("aria-label")]).toEqual([false, "Collapse the sidebar"]);
  expect(sideWidth()).toBe("232px");
  toggle(open).click();
  expect(app.render).toHaveBeenCalledTimes(1);
  const folded = sidebar();
  expect([folded.classList.contains("collapsed"), toggle(folded).getAttribute("aria-label")]).toEqual([true, "Open the sidebar"]);
  expect(sideWidth()).toBe(`${panes.RAIL}px`);
  // A new window session reads it back; opening it again restores the width the person chose.
  panes.loadPanes();
  expect(sidebar().classList.contains("collapsed")).toBe(true);
  toggle(sidebar()).click();
  expect([sidebar().classList.contains("collapsed"), sideWidth()]).toEqual([false, "232px"]);
  panes.loadPanes();
  expect(sidebar().classList.contains("collapsed")).toBe(false);
  // What a window saved earlier is what it opens with.
  localStorage.setItem("yoke.panes.main", JSON.stringify({ side: 232, panel: 264, collapsed: true }));
  panes.loadPanes();
  expect([panes.sideCollapsed(), sideWidth()]).toEqual([true, `${panes.RAIL}px`]);
  localStorage.setItem("yoke.panes.main", JSON.stringify({ side: 232, panel: 264 }));
  panes.loadPanes();
  expect(panes.sideCollapsed()).toBe(false);
});

it("keeps focus on the fold button when a redraw replaces the sidebar", () => {
  for (const [folded, name] of [[true, "Open the sidebar"], [false, "Collapse the sidebar"]] as const) {
    panes.setSideCollapsed(folded);
    document.body.replaceChildren(sidebar());
    toggle(document.body).focus();
    keepingFocus(() => document.body.replaceChildren(sidebar()));
    expect(document.activeElement?.getAttribute("aria-label")).toBe(name);
  }
  document.body.replaceChildren();
});

it("never folds a narrow guest window's drawer, and ends a rename in progress when folding", () => {
  panes.setSideCollapsed(true);
  const drawer = sidebar(undefined, undefined, true);
  expect([drawer.classList.contains("collapsed"), drawer.querySelector(".side-toggle")]).toEqual([false, null]);
  panes.setSideCollapsed(false);
  app.state.mode = { kind: "rename", id: "p" } as never;
  toggle(sidebar()).click();
  expect([app.state.mode, panes.sideCollapsed()]).toEqual([{ kind: "view" }, true]);
});

it("shows the Inbox as a bell with its count when folded, and keeps each row's name for screen readers", () => {
  inbox.badge = 4;
  inbox.unread = 1;
  const row = (rail: boolean) => {
    panes.setSideCollapsed(rail);
    return sidebar().querySelector<HTMLElement>("nav.side > button")!;
  };
  const svg = (node: typeof Bell) => icon(node).outerHTML;
  const folded = row(true);
  expect(folded.querySelector("svg")!.outerHTML).toBe(svg(Bell));
  expect(row(false).querySelector("svg")!.outerHTML).toBe(svg(Inbox));
  const badge = folded.querySelector(".inbox-badge")!;
  expect([badge.textContent, badge.classList.contains("unread"), badge.getAttribute("aria-label")]).toEqual(["4", true, "4 waiting, 1 unread"]);
  expect([folded.querySelector(".label")!.textContent, folded.title]).toEqual(["Inbox", "Inbox"]);
  inbox.badge = 0;
  expect(row(true).querySelector(".inbox-badge")).toBeNull();
});

it("marks a folded project that has something new or mentions you, with the counts in its tooltip", () => {
  inbox.counts = { "p:chat": 3 };
  inbox.mentions = { q: 2 };
  panes.setSideCollapsed(true);
  const rows = [...sidebar().querySelectorAll<HTMLElement>("ul.projects .proj")];
  expect(rows.map((r) => r.querySelector(".rail-dot")?.className)).toEqual(["rail-dot", "rail-dot mentioned"]);
  expect(rows.map((r) => r.title)).toEqual(["Yoke. 3 new", "Site. 2 mentioning you"]);
});

it("keeps Search at the top beside the logo, open or folded, and not at the bottom", () => {
  for (const folded of [false, true]) {
    localStorage.clear(); panes.loadPanes();
    if (folded) toggle(sidebar()).click();
    const el = sidebar();
    expect(el.classList.contains("collapsed")).toBe(folded);
    const search = el.querySelectorAll(".command-launch");
    expect(search).toHaveLength(1);
    expect(search[0].closest(".side-top")).not.toBeNull();
    // It comes before the folding toggle, so the toggle stays at the far right.
    expect(search[0].nextElementSibling).toBe(toggle(el));
  }
});
