// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

type P = { id: string; name: string; subtitle?: string; folder?: string; kitchen: { host: string; name: string } };
const project = (id: string, name: string, subtitle?: string): P => ({ id, name, subtitle, folder: `/${id}`, kitchen: { host: "local", name: id } });
const app = vi.hoisted(() => ({
  state: { role: "host", projects: [] as unknown[], mode: { kind: "view" }, view: "chat", selected: "a", loadError: null, notice: null as string | null, swarmFailures: new Set<string>() },
  call: vi.fn(async () => null), render: vi.fn(), select: vi.fn(), setMode: vi.fn(), setView: vi.fn(), loadProjects: vi.fn(), removeProject: vi.fn(), renameProject: vi.fn(),
  selectedProject: () => undefined,
}));
vi.mock("../app", () => app);
const inbox = vi.hoisted(() => ({ counts: {} as Record<string, number>, mentions: {} as Record<string, number> }));
vi.mock("./inboxView", () => ({
  inboxBadge: () => 0, inboxUnreadCount: () => 0, hasAgentTalk: () => false,
  mentionCounts: () => new Map(Object.entries(inbox.mentions)),
  unreadCount: (p: string) => inbox.counts[p] ?? 0,
}));
const lights = vi.hoisted(() => new Map<string, { color: string; why: string }>());
vi.mock("../statusLights", () => ({ ensureLights: () => {}, lightOf: (p: { id: string }) => lights.get(p.id) ?? null }));
vi.mock("../commandPalette", () => ({ commandPaletteButton: () => null }));
vi.mock("./accountMenu", () => ({ accountMenu: () => null }));

const { setProjectMenu, sidebar } = await import("./sidebar");
const { closeProjectBrowser } = await import("./projectBrowser");
const { resetRecentProjects } = await import("../recentProjects");
const panes = await import("./panes");

const draw = () => document.querySelector("#side")!.replaceChildren(sidebar());
const $ = <T extends HTMLElement>(q: string) => document.querySelector<T>(q);
const names = (root: string) => [...document.querySelectorAll(`${root} .proj .name-text`)].map((x) => x.textContent);
const key = (k: string) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
const focused = () => document.activeElement?.closest(".proj")?.querySelector(".name-text")?.textContent ?? document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent;
const settle = () => new Promise((r) => setTimeout(r));

beforeEach(() => {
  closeProjectBrowser();
  localStorage.clear();
  resetRecentProjects();
  panes.loadPanes();
  document.body.innerHTML = '<div id="side"></div>';
  for (const f of [app.select, app.setMode, app.renameProject, app.removeProject]) f.mockReset();
  app.render.mockReset().mockImplementation(draw);
  app.select.mockImplementation((id: string) => { app.state.selected = id; draw(); });
  app.state.mode = { kind: "view" };
  app.state.selected = "a";
  app.state.notice = null;
  app.state.swarmFailures.clear();
  app.state.projects = [project("a", "Yoke", "Building Yoke"), project("b", "Recipes", "A cookbook"), project("c", "Market"), project("d", "Field notes"), project("e", "Photo booth", "Before and after"), project("f", "Site", "yoke.is")];
  inbox.counts = {};
  inbox.mentions = {};
  lights.clear();
  setProjectMenu(false);
  draw();
});

const openWindow = () => {
  setProjectMenu(true);
  $<HTMLButtonElement>(".project-menu .browse")!.click();
};

it("lists the open project and the two opened last, and what the rest hold on Browse all", () => {
  for (const id of ["f", "e", "a"]) app.select(id);
  inbox.counts = { b: 4, c: 7, e: 9 };
  inbox.mentions = { d: 1 };
  setProjectMenu(true);
  expect(names(".project-menu")).toEqual(["Yoke", "Photo booth", "Site"]);
  expect($(".project-menu .proj .tick")!.closest(".proj")!.querySelector(".name-text")!.textContent).toBe("Yoke");
  const browse = $(".project-menu .browse")!;
  expect([browse.querySelector(".unread-badge")!.textContent, browse.querySelector(".mention-badge")!.textContent, browse.getAttribute("aria-label")]).toEqual(["11", "@", "Browse all projects. 11 new, 1 mentioning you"]);
});

it("moves no row while the menu is open, but updates counts and marks Browse all when one needs the person", () => {
  setProjectMenu(true);
  expect(names(".project-menu")).toEqual(["Yoke", "Recipes", "Market"]);
  localStorage.setItem("yoke.recentProjects", JSON.stringify(["f", "e"]));
  inbox.counts = { c: 2 };
  lights.set("d", { color: "red", why: "1 task is blocked" });
  draw();
  expect(names(".project-menu")).toEqual(["Yoke", "Recipes", "Market"]);
  expect($(".project-menu .projects .unread-badge")!.textContent).toBe("2");
  expect([$(".browse")!.classList.contains("needs-you"), $(".browse")!.title]).toEqual([true, "Browse all projects. Field notes needs you: 1 task is blocked"]);
  setProjectMenu(false);
  setProjectMenu(true);
  expect(names(".project-menu")).toEqual(["Yoke", "Site", "Photo booth", "Field notes"]);
});

it("moves through every row of the menu with the arrows, Home and End", () => {
  setProjectMenu(true);
  $(".project-menu .proj")!.focus();
  key("ArrowUp");
  expect(focused()).toBe("New project");
  key("ArrowDown");
  expect(focused()).toBe("Yoke");
  key("End");
  key("ArrowUp");
  expect(focused()).toBe("Rename Yoke…");
  key("ArrowUp");
  expect(focused()).toBe("Browse all projects");
  key("Home");
  key("ArrowDown");
  expect(focused()).toBe("Recipes");
});

it("keeps the keyboard on its row of the menu through a redraw", async () => {
  const { keepingFocus } = await import("../dom");
  setProjectMenu(true);
  for (const row of [".proj:not([aria-current])", ".browse", ".add-proj"]) {
    const el = $(`.project-menu ${row}`)!;
    el.focus();
    keepingFocus(draw);
    expect([el.isConnected, document.activeElement], row).toEqual([false, $(`.project-menu ${row}`)]);
  }
});

it("shows the same projects folded, in the list's order, with one that needs the person at once", () => {
  panes.setSideCollapsed(true);
  for (const id of ["f", "a"]) app.select(id);
  expect(names(".side.collapsed")).toEqual(["Yoke", "Recipes", "Site"]);
  app.select("f");
  expect(names(".side.collapsed")).toEqual(["Yoke", "Recipes", "Site"]);
  lights.set("d", { color: "red", why: "blocked" });
  inbox.mentions = { e: 1 };
  draw();
  expect(names(".side.collapsed")).toEqual(["Yoke", "Recipes", "Field notes", "Site"]);
  expect($(".side.collapsed .browse .rail-dot")!.className).toBe("rail-dot mentioned");
  $<HTMLButtonElement>(".side.collapsed .browse")!.click();
  key("Escape");
  expect(document.activeElement!.classList.contains("browse")).toBe(true);
});

it("searches every project as you type; Return opens the first, and the window and menu close", () => {
  openWindow();
  expect(names(".project-browser")).toEqual(["Yoke", "Recipes", "Market", "Field notes", "Photo booth", "Site"]);
  // ⌘1 to ⌘9 don't reach through a dialog, so its rows don't offer them.
  expect($(".project-browser [data-shortcut]")).toBeNull();
  const input = $<HTMLInputElement>(".project-browser input")!;
  expect(document.activeElement).toBe(input);
  input.value = "cook";
  input.dispatchEvent(new Event("input"));
  expect(names(".project-browser")).toEqual(["Recipes"]);
  key("Enter");
  expect(app.select).toHaveBeenCalledWith("b");
  expect([$(".project-browser"), $(".project-menu")]).toEqual([null, null]);
});

it("moves from the search box through the rows and back, and offers New project when nothing matches", () => {
  openWindow();
  const input = $<HTMLInputElement>(".project-browser input")!;
  key("ArrowDown");
  key("ArrowDown");
  expect(focused()).toBe("Recipes");
  key("m");
  expect(document.activeElement).toBe(input);
  key("ArrowDown");
  key("ArrowUp");
  expect(document.activeElement).toBe(input);
  input.value = "zebra";
  input.dispatchEvent(new Event("input"));
  expect($(".project-browser .none p")!.textContent).toBe("No project matches “zebra”.");
  $<HTMLButtonElement>(".project-browser .none button")!.click();
  expect([app.setMode.mock.lastCall, $(".project-browser")]).toEqual([[{ kind: "add" }], null]);
});

it("renames in the window, offering the folder when the swarm couldn't be checked", async () => {
  app.state.swarmFailures.add("b");
  openWindow();
  $<HTMLButtonElement>('[aria-label="Rename Recipes"]')!.click();
  await settle();
  const form = $<HTMLFormElement>(".project-browser form.rename")!;
  expect([...form.querySelectorAll("input")].map((x) => x.getAttribute("aria-label"))).toEqual(["Project name", "Project subtitle", "Project folder"]);
  form.querySelector("input")!.value = "Cookbook";
  // A refresh under the form leaves it, and what was typed, alone.
  draw();
  expect($<HTMLInputElement>(".project-browser form.rename input")!.value).toBe("Cookbook");
  form.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(app.renameProject).toHaveBeenCalledWith("b", "Cookbook", "A cookbook", "/b");
  expect([$(".project-browser form.rename"), focused()]).toEqual([null, "Recipes"]);
});

it("opens on the rename form from F2 in the menu, and Escape leaves the form before the window", async () => {
  setProjectMenu(true);
  $(".project-menu .proj")!.focus();
  key("F2");
  await settle();
  expect([$(".project-menu"), document.activeElement!.getAttribute("aria-label")]).toEqual([null, "Project name"]);
  // Taken by the form, so the dialog around it doesn't close.
  expect(key("Escape")).toBe(false);
  expect([$(".project-browser form.rename"), focused(), app.renameProject.mock.calls.length]).toEqual([null, "Yoke", 0]);
});

it("opens on the current project's rename form from Rename in the menu", async () => {
  app.state.selected = "b";
  setProjectMenu(true);
  const rename = $<HTMLButtonElement>(".project-menu .rename-proj")!;
  expect(rename.textContent).toBe("Rename Recipes…");
  rename.click();
  await settle();
  expect([$(".project-menu"), document.activeElement!.getAttribute("aria-label"), (document.activeElement as HTMLInputElement).value]).toEqual([null, "Project name", "Recipes"]);
});

it("asks before forgetting a project, and keeps the window up to date with the list", () => {
  openWindow();
  $<HTMLButtonElement>('[aria-label="Remove Market"]')!.click();
  expect($("dialog.confirm-dialog h2")!.textContent).toBe("Forget Market?");
  $<HTMLButtonElement>(".confirm-dialog-yes")!.click();
  expect(app.removeProject).toHaveBeenCalledTimes(1);
  app.state.projects = app.state.projects.filter((p) => (p as P).id !== "c");
  draw();
  expect(names(".project-browser")).not.toContain("Market");
});

it("says in the window why a rename or Forget failed, and drops it once the notice goes", () => {
  openWindow();
  const said = () => $(".project-browser .said")!.textContent;
  expect(said()).toBe("");
  $<HTMLButtonElement>('[aria-label="Remove Market"]')!.click();
  app.removeProject.mockImplementation(() => { app.state.notice = "Couldn't forget Market: its folder is busy."; draw(); });
  $<HTMLButtonElement>(".confirm-dialog-yes")!.click();
  expect([said(), names(".project-browser").includes("Market")]).toEqual(["Couldn't forget Market: its folder is busy.", true]);
  const line = $(".project-browser .said .notice");
  draw();
  expect($(".project-browser .said .notice")).toBe(line);
  app.state.notice = null;
  draw();
  expect(said()).toBe("");
});

it("stays open when the project on screen is forgotten, and closes when the person moves to another", () => {
  openWindow();
  app.state.projects = app.state.projects.slice(1);
  app.state.selected = "b";
  draw();
  expect(names(".project-browser")[0]).toBe("Recipes");
  app.state.selected = "c";
  draw();
  expect($(".project-browser")).toBeNull();
  // The same from an agent on another Mac, which has no row.
  app.state.projects = [...app.state.projects, { ...project("mini", "Mac mini"), remote_agent: true }];
  app.state.selected = "mini";
  openWindow();
  app.state.selected = "c";
  draw();
  expect($(".project-browser")).toBeNull();
});

it("closes when the page changes under it, and keeps a row that hasn't changed", () => {
  openWindow();
  const row = $(".project-browser .proj");
  draw();
  expect($(".project-browser .proj")).toBe(row);
  app.state.mode = { kind: "settings" };
  draw();
  expect($(".project-browser")).toBeNull();
});
