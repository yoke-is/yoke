// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  state: {
    role: "host",
    projects: [] as unknown[],
    joined: [] as unknown[],
    mode: { kind: "view" },
    view: "chat",
    selected: "a",
    loadError: null,
  },
  call: vi.fn(async () => null), render: vi.fn(), select: vi.fn(), setMode: vi.fn(), setView: vi.fn(), loadProjects: vi.fn(), removeProject: vi.fn(), renameProject: vi.fn(),
  selectedProject: () => undefined,
}));
vi.mock("../app", () => app);
vi.mock("./inboxView", () => ({ inboxBadge: () => 0, inboxUnreadCount: () => 0, mentionCounts: vi.fn(() => new Map()), hasAgentTalk: () => false, unreadCount: () => 0 }));
vi.mock("../statusLights", () => ({ ensureLights: () => {}, lightOf: () => null }));
vi.mock("../commandPalette", () => ({ commandPaletteButton: () => null }));
vi.mock("./accountMenu", () => ({ accountMenu: () => null }));

const { setProjectMenu, sidebar } = await import("./sidebar");

beforeEach(() => {
  app.state.role = "host";
  app.state.joined = [];
  setProjectMenu(false);
  setProjectMenu(true);
});

const rows = () => [...sidebar().querySelectorAll<HTMLElement>("ul.projects .proj")];
/** Each row's tooltip after its name, less the rename hint. */
const tips = () => rows().map((r) => r.title.split(". ").slice(1).filter((x) => x !== "F2 to rename").join(". "));

it("keeps where a project is hosted to its tooltip, and shows a second line only for its own subtitle", () => {
  app.state.projects = [
    { id: "a", name: "Yoke", folder: "/a", kitchen: { host: "local", name: "yoke" }, storage: { environment: "local" } },
    { id: "b", name: "Site", folder: "/b", kitchen: { host: "imac", name: "site" }, subtitle: "Marketing site" },
    { id: "c", name: "New", folder: "/c", kitchen: { host: "local", name: "" } },
  ];
  expect(tips()).toEqual(["Hosted on this Mac", "Hosted on imac", "Hosted on this Mac, finding swarm"]);
  expect(rows().map((r) => r.querySelector(".sub")?.textContent)).toEqual([undefined, "Marketing site", undefined]);
});

it("names the server for a joined project on the server, and the host for one on their Mac", () => {
  app.state.projects = [
    { id: "s", name: "Launch", folder: "", kitchen: { host: "local", name: "" } },
    { id: "m", name: "Their app", folder: "", kitchen: { host: "local", name: "" } },
  ];
  app.state.joined = [{ room: "s", server: { requests: {}, mine: false, people: [], at: "yoke.is" }, host: { name: "Mark" } }];
  expect(tips()[0]).toBe("Hosted on yoke.is");
  app.state.joined = [{ room: "m", host: { name: "Mark" } }];
  expect(tips()[1]).toBe("Shared by Mark");
  // A host who never named themselves: where their swarm runs.
  app.state.projects = [{ id: "m", name: "Their app", folder: "", kitchen: { host: "local", name: "theirs" } }];
  app.state.joined = [{ room: "m", host: null }];
  expect(tips()).toEqual(["theirs on this Mac"]);
});
