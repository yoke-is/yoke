// @vitest-environment happy-dom
import { LifeBuoy } from "lucide";
import { beforeEach, expect, it, vi } from "vitest";
import { icon } from "./icons";

const app = vi.hoisted(() => ({
  state: { role: "host", projects: [] as unknown[], joined: null as unknown, mode: { kind: "view" }, view: "chat", selected: "a", loadError: null },
  call: vi.fn(async () => null), render: vi.fn(), select: vi.fn(), setMode: vi.fn(), setView: vi.fn(), loadProjects: vi.fn(), removeProject: vi.fn(), renameProject: vi.fn(),
  selectedProject: () => app.state.projects[0],
}));
vi.mock("../app", () => app);
vi.mock("./inboxView", () => ({ inboxBadge: () => 0, inboxUnreadCount: () => 0, mentionCounts: vi.fn(() => new Map()), hasAgentTalk: () => false, unreadCount: () => 0 }));
vi.mock("../statusLights", () => ({ ensureLights: () => {}, lightOf: () => null }));
vi.mock("./allocation", () => ({ allocationBadge: () => null, shareLabel: () => null, syncAllocation: () => {} }));
vi.mock("../commandPalette", () => ({ commandPaletteButton: () => null }));
vi.mock("./accountMenu", () => ({ accountMenu: () => Object.assign(document.createElement("div"), { className: "account" }) }));
const help = vi.hoisted(() => ({ openHelp: vi.fn() }));
vi.mock("./helpCard", () => help);
const panes = vi.hoisted(() => ({ folded: false }));
vi.mock("./panes", () => ({ sideCollapsed: () => panes.folded, setSideCollapsed: () => {} }));

const { sidebar } = await import("./sidebar");

const project = { id: "a", name: "Yoke", folder: "/a", kitchen: { host: "local", name: "yoke" } };
const helpRow = (nav: HTMLElement) => [...nav.querySelectorAll("button")].filter((b) => b.textContent === "Help");

beforeEach(() => {
  vi.clearAllMocks();
  panes.folded = false;
  app.state.role = "host";
  app.state.projects = [project];
  app.state.joined = null;
});

it.each([
  ["a project on this Mac", () => {}],
  ["a project on the server", () => { app.state.joined = { room: "a", server: { requests: {}, mine: false, people: [], at: "yoke.is" }, host: null }; }],
  ["a guest's project", () => { app.state.role = "guest"; app.state.joined = { room: "a", host: { name: "Mark" } }; }],
  ["no project yet", () => { app.state.projects = []; }],
])("shows Help with a life preserver at the foot of the sidebar in %s", (_, set) => {
  set();
  const [row, ...more] = helpRow(sidebar());
  expect(more).toEqual([]);
  expect(row.querySelector("svg")!.innerHTML).toBe(icon(LifeBuoy).innerHTML);
  expect(row.previousElementSibling?.className).toBe("grow");
  expect(row.nextElementSibling?.className).toBe("account");
});

it("opens Help through the sidebar's own navigation, which closes the narrow window's drawer", () => {
  const gone: (() => void)[] = [];
  helpRow(sidebar((go) => void gone.push(go)))[0].click();
  expect(help.openHelp).not.toHaveBeenCalled();
  gone[0]();
  expect(help.openHelp).toHaveBeenCalledOnce();
});

it("stays at the foot when the sidebar is folded to icons, named in its tooltip", () => {
  panes.folded = true;
  const [row] = helpRow(sidebar());
  expect(row.title).toBe("Help");
  expect(row.previousElementSibling?.textContent).toBe("Memory");
  expect(row.nextElementSibling?.className).toBe("account");
});
