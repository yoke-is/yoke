// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  state: { role: "host", projects: [{ id: "p", name: "Yoke", kitchen: { host: "local", name: "p" } }, { id: "q", name: "Site", kitchen: { host: "local", name: "q" } }], mode: { kind: "view" }, view: "chat", selected: "q", loadError: null },
  call: vi.fn(async () => null), render: vi.fn(), select: vi.fn(), setMode: vi.fn(), setView: vi.fn(), loadProjects: vi.fn(), removeProject: vi.fn(), renameProject: vi.fn(),
  selectedProject: () => undefined,
}));
vi.mock("../app", () => app);
const inbox = vi.hoisted(() => ({ talk: new Set<string>(), counts: {} as Record<string, number> }));
vi.mock("./inboxView", () => ({
  inboxBadge: () => 0,
  hasAgentTalk: (p: string) => inbox.talk.has(p),
  unreadCount: (p: string, kind: string) => inbox.counts[`${p}:${kind}`] ?? 0,
}));
const openAgentChatLog = vi.hoisted(() => vi.fn());
vi.mock("./agentChatLogPanel", () => ({ agentChatLogOpen: () => false, openAgentChatLog }));
vi.mock("../statusLights", () => ({ ensureLights: () => {}, lightOf: () => null }));
vi.mock("./allocation", () => ({ allocationBadge: () => null, shareLabel: () => null, syncAllocation: () => {} }));
vi.mock("../commandPalette", () => ({ commandPaletteButton: () => null }));
vi.mock("./accountMenu", () => ({ accountMenu: () => null }));

beforeEach(() => {
  app.state.role = "host";
  inbox.talk = new Set();
  inbox.counts = {};
  app.select.mockReset();
  openAgentChatLog.mockReset();
});

const { sidebar } = await import("./sidebar");

it("shows each project's unread count beside its name, capped at 99+", () => {
  inbox.counts = { "p:chat": 3, "q:chat": 120 };
  const badges = [...sidebar().querySelectorAll("ul.projects .unread-badge")].map((b) => b.textContent);
  expect(badges).toEqual(["3", "99+"]);
});

it("lists Agent conversations only for projects whose agents talk, and a row opens that log", () => {
  expect(sidebar().querySelector("[aria-label='Agent conversations']")).toBeNull();
  inbox.talk = new Set(["p"]);
  inbox.counts = { "p:agents": 2 };
  const el = sidebar();
  const rows = [...el.querySelectorAll(".agent-talk button")];
  expect(rows.map((r) => r.textContent)).toEqual(["Yoke2"]);
  (rows[0] as HTMLButtonElement).click();
  expect(app.select).toHaveBeenCalledWith("p");
  expect(openAgentChatLog).toHaveBeenCalledWith("p");
});

it("keeps both lists in one scroll, projects first, so agent conversations never squeeze them out", () => {
  inbox.talk = new Set(["p"]);
  expect([...sidebar().querySelector(".side-lists")!.children].map((x) => x.className)).toEqual(["projects", "side-group"]);
});

it("a shortened project name shows in full on hover", () => {
  inbox.talk = new Set(["p"]);
  expect(sidebar().querySelector(".agent-talk .name")!.getAttribute("title")).toBe("Yoke");
});

it("a guest sees no Agent conversations", () => {
  app.state.role = "guest";
  inbox.talk = new Set(["p"]);
  expect(sidebar().querySelector("[aria-label='Agent conversations']")).toBeNull();
});

it("puts Inbox first, above the projects and the other rows; a guest's sidebar starts at the projects", () => {
  const order = () => [...sidebar().querySelectorAll<HTMLElement>("nav.side > button, nav.side > .side-head, nav.side > .side-lists")]
    .map((el) => (el.classList.contains("side-head") ? "head" : el.classList.contains("side-lists") ? "lists" : el.textContent!.replace(/\d+$/, "")));
  expect(order()).toEqual(["Inbox", "head", "lists", "People", "Hands"]);
  app.state.role = "guest";
  expect(order()[0]).toBe("head");
  expect(order()).not.toContain("Inbox");
});
