// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  call: vi.fn(async (..._args: unknown[]): Promise<unknown> => null), render: vi.fn(), select: vi.fn(), setView: vi.fn(), setMode: vi.fn(), loadProjects: vi.fn(), removeProject: vi.fn(), forgetMac: vi.fn(), showNotice: vi.fn(), refreshProject: vi.fn(), selectedProject: vi.fn(),
  state: { role: "host", selected: "p", projects: [] as unknown[], status: new Map<string, unknown>(), mode: { kind: "view" }, view: "chat", beads: new Map(), rooms: new Map(), joined: [] as unknown[], relayUp: true },
}));
vi.mock("../app", () => app);

const project = { id: "p", name: "Yoke", folder: "/p", kitchen: { host: "local", name: "yoke" } };
const none = { working: 0, idle: 0, blocked: 0, other: 0 };
const agent = { name: "sous", role: "sous", state: "idle", active: null, backend: "claude", owner: { name: "Hana", this_mac: false } };
const hosts = [{ name: "Studio", here: true, agents: none }, { name: "Bravo", role: "ci", by_hand: true }];
const others = [
  { member: "m1", owner: "Sam", name: "Sam's Mac", agents: { ...none, working: 2 } },
  { member: "m2", owner: "Priya", name: "Mini", agents: none },
];

beforeEach(() => {
  vi.resetModules();
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v) });
  app.state.projects = [project]; app.state.joined = [];
  app.call.mockImplementation(async (cmd: unknown) => cmd === "room_view" ? { online: true, held: [], members: [], member_macs: others } : null);
});

/** The panel's people and their Macs, and what each row says. */
async function tree(): Promise<string[]> {
  const { agentsPanel } = await import("./agentsPanel");
  const draw = () => [...agentsPanel(project as never).querySelectorAll(".owner-head, .mac-head, .mac-note")].map((r) =>
    [r.matches(".owner-head") ? "#" : "", r.querySelector(".owner-name, .name")?.textContent ?? r.textContent, r.querySelector(".mac-role")?.textContent, r.querySelector(".agent-counts")?.getAttribute("aria-label"), r.querySelector(".mac-none")?.textContent].filter(Boolean).join(" "));
  // The host's window reads its room after the first draw.
  draw();
  await new Promise((r) => setTimeout(r));
  return draw();
}
const guest = (host_online = true) => { app.state.joined = [{ room: "p", host_online, member: "m1", name: "Sam", access: "viewer", admitted: true, host: { name: "Hana" } }]; };

it("shows the host each invited person's Macs under that person, one with no agents too", async () => {
  app.state.status = new Map([["p", { kitchen_id: "k", agents: [], macs: hosts }]]);
  expect(await tree()).toEqual(["# You", "This Mac No agents", "Bravo Runs CI", "# Sam 2 working, 0 idle", "Sam's Mac 2 working, 0 idle", "# Priya", "Mini No agents"]);
});

it("shows an invited person everyone's Macs, the project's agents under the host's", async () => {
  guest();
  app.state.status = new Map([["p", { kitchen_id: "k", agents: [agent], macs: [...hosts, ...others] }]]);
  expect(await tree()).toEqual(["#", "# Hana 0 working, 1 idle", "Studio 0 working, 1 idle", "Bravo Runs CI", "# Priya", "Mini No agents"].flatMap((r) => r === "#" ? ["# You 2 working, 0 idle", "Sam's Mac 2 working, 0 idle"] : [r]));
});

it("names the host's Macs under them even with no agent in the project", async () => {
  guest();
  app.state.status = new Map([["p", { kitchen_id: "k", agents: [], macs: [hosts[1]] }]]);
  expect(await tree()).toEqual(["# Hana", "Bravo Runs CI"]);
});

it("keeps the Mac the project runs on under the host with no agent in the project", async () => {
  guest();
  app.state.status = new Map([["p", { kitchen_id: "k", agents: [], macs: hosts }]]);
  expect(await tree()).toEqual(["# Hana", "Studio No agents", "Bravo Runs CI"]);
});

it("reads the room again once a quiet person's counts stop holding", async () => {
  let reads = 0;
  app.call.mockImplementation(async (cmd: unknown) => cmd !== "room_view" ? null : ++reads === 1
    ? { online: true, held: [], members: [], member_macs: others, member_macs_until: Date.now() + 100 }
    : { online: true, held: [], members: [], member_macs: others.map(({ agents: _, ...m }) => m) });
  app.state.status = new Map([["p", { kitchen_id: "k", agents: [], macs: hosts }]]);
  expect(await tree()).toContain("Sam's Mac 2 working, 0 idle");
  await vi.waitFor(() => expect(reads).toBe(2));
  expect(await tree()).toContain("Sam's Mac Agents unknown");
  expect(reads).toBe(2);
});

it("counts every project's agents on the Mac this one runs on, each once", async () => {
  guest();
  const ben = { ...agent, name: "ben", role: "eng", state: "busy", owner: { name: "Ben", this_mac: false } };
  // Idle when the Macs were read, and waiting for its person since.
  const held = { ...agent, name: "held", role: "eng", state: "blocked", blocked: { reason: "permission prompt" } };
  const studio = { name: "Studio", here: true, agents: { working: 3, idle: 3, blocked: 1, other: 0 }, others: { working: 2, idle: 0, blocked: 1, other: 0 } };
  app.state.status = new Map([["p", { kitchen_id: "k", agents: [agent, held, ben], macs: [studio] }]]);
  // Hana's own count leaves out Ben's agent, which is under Ben.
  expect(await tree()).toEqual(["# You", "# Hana 2 working, 1 idle, 1 waiting, 1 needs you", "Studio 3 working, 1 idle, 1 waiting, 1 needs you", "# Ben 1 working, 0 idle"]);
});

it("leaves to a Mac's own row only the agents that row counts", async () => {
  const there = { ...project, kitchen: { host: "attic.local", name: "yoke" } };
  const attic = { id: "attic", name: "Attic", folder: "/a", kitchen: { host: "attic.local", name: "a" }, remote_agent: true };
  app.state.projects = [there, attic];
  const mine = { ...agent, owner: { name: "Hana", this_mac: true } };
  const ben = { ...agent, name: "ben", role: "eng", state: "busy", owner: { name: "Ben", this_mac: false } };
  // The project's swarm k, the Attic row's a, and a third nobody here lists.
  const swarms = { k: { ...none, working: 1, idle: 1 }, a: { ...none, working: 1 }, z: { ...none, idle: 2 } };
  const mac = { name: "Attic", here: true, agents: { ...none, working: 2, idle: 3 }, others: { ...none, working: 1, idle: 2 }, swarms };
  app.state.status = new Map<string, unknown>([
    ["p", { kitchen_id: "k", agents: [mine, ben], macs: [mac] }],
    ["attic", { kitchen_id: "a", agents: [{ ...agent, name: "ph-1", role: "eng", state: "busy" }] }],
  ]);
  const { agentsPanel } = await import("./agentsPanel");
  await tree();
  const says = () => [...agentsPanel(there as never).querySelectorAll(".owner-head, .mac-head")].slice(0, 4).map((r) => r.querySelector(".agent-counts")?.getAttribute("aria-label"));
  // The person, the project's Mac with Ben's agent and the third swarm's, the Attic row, and Ben.
  expect(says().slice(0, 3)).toEqual(["1 working, 3 idle", "1 working, 3 idle", "1 working, 0 idle"]);
  // With that row's agents unread, they count on the project's Mac.
  app.state.status.set("attic", { kind: "failed", message: "It broke." });
  expect(says()[1]).toBe("2 working, 3 idle");
  // A row for the project's own swarm takes nothing from the others.
  app.state.status.set("attic", { kitchen_id: "k", agents: [] });
  expect(says()[1]).toBe("2 working, 3 idle");
});

it("shows an invited person no counts while the host's Yoke is away, but the Macs and their roles", async () => {
  guest(false);
  const macs = [{ ...hosts[0], role: "ci" }, ...others];
  app.state.status = new Map([["p", { kitchen_id: "k", agents: [], macs }]]);
  expect(await tree()).toEqual(["# You", "Sam's Mac Agents unknown", "# Hana", "Studio Runs CI Agents unknown", "# Priya", "Mini Agents unknown"]);
  // The agents the host last sent stay listed, and are counted for no one.
  const ben = { ...agent, name: "ben", role: "eng", state: "busy", owner: { name: "Ben", this_mac: false } };
  app.state.status = new Map([["p", { kitchen_id: "k", agents: [agent, ben], macs }]]);
  expect(await tree()).toEqual(["# You", "Sam's Mac Agents unknown", "# Hana", "Studio Runs CI", "# Ben", "# Priya", "Mini Agents unknown"]);
  // The header's total and the folded panel's button keep theirs, whose red says an agent waits for this person.
  const { agentsPanel } = await import("./agentsPanel");
  expect(agentsPanel(project as never).querySelectorAll(".panel-head .agent-counts, .agents .agent-counts")).toHaveLength(1);
});

it("keeps the others' Macs in the host's panel while the project's agents can't be read", async () => {
  app.state.status = new Map([["p", { kind: "failed", message: "It broke." }]]);
  expect(await tree()).toEqual(expect.arrayContaining(["# Sam 2 working, 0 idle", "# Priya", "Mini No agents"]));
});

it("adds nothing to a project whose Yoke shares no Macs", async () => {
  app.call.mockImplementation(async () => null);
  app.state.status = new Map([["p", { kitchen_id: "k", agents: [agent] }]]);
  expect(await tree()).toEqual([]);
});

it("says above everyone's Macs that an invited person's project has no agents", async () => {
  guest();
  const { agentsPanel } = await import("./agentsPanel");
  const note = () => [...agentsPanel(project as never).querySelectorAll(".no-agents, .mac-head")].map((r) => r.querySelector(".name")?.textContent ?? r.textContent);
  const status = (macs: unknown[]) => { app.state.status = new Map([["p", { kitchen_id: "", agents: [], without_agents: true, macs }]]); };
  status([...hosts, ...others]);
  expect(note()).toEqual(["No agents here yet.", "Sam's Mac", "Studio", "Bravo", "Mini"]);
  // With nobody else's Macs to list, the host's and their own stay.
  status([hosts[1], others[0]]);
  expect(note()).toEqual(["No agents here yet.", "Sam's Mac", "Bravo"]);
});

it("counts a person's agents beside their name once an Admin's own agents are in the total too", async () => {
  const room = { online: true, held: [], members: [], owner_agents: [{ member: "m1", owner: "Sam", name: "finch", runtime: "codex" }] };
  app.call.mockImplementation(async (cmd: unknown) => cmd === "room_view" ? room : null);
  const mine = { ...agent, owner: { name: "Hana", this_mac: true } };
  app.state.status = new Map([["p", { kitchen_id: "k", agents: [mine], macs: hosts }]]);
  expect((await tree())[0]).toBe("# Hana 0 working, 1 idle");
  room.owner_agents = [];
  vi.resetModules();
  expect((await tree())[0]).toBe("# Hana");
});

it.each([
  ["has no agents", { kitchen_id: "", agents: [], without_agents: true }],
  ["has none running", { kind: "agents_closed", message: "This project's agents aren't running right now." }],
])("counts every agent on the host's Mac as another project's when this one %s", async (_, status) => {
  guest();
  // With no swarm of the project's, its host sends no `others`.
  const macs = [{ name: "Studio", here: true, agents: { ...none, working: 3 } }, { name: "Attic", agents: { ...none, working: 2 } }, others[0]];
  app.state.status = new Map([["p", { ...status, macs }]]);
  expect(await tree()).toEqual(["# You 2 working, 0 idle", "Sam's Mac 2 working, 0 idle", "# Hana 5 working, 0 idle", "Studio 3 working, 0 idle", "Attic 2 working, 0 idle"]);
});

it("counts the agents on This Mac in the host's own window of a project without agents", async () => {
  const empty = { ...project, kitchen: { host: "local", name: "no-swarm:p" } };
  app.state.projects = [empty];
  app.state.status = new Map([["p", { kitchen_id: "", agents: [], macs: [{ name: "Studio", here: true, agents: { ...none, working: 3 } }] }]]);
  const { agentsPanel } = await import("./agentsPanel");
  await tree();
  const says = [...agentsPanel(empty as never).querySelectorAll(".owner-head, .mac-head")].slice(0, 2).map((r) => r.querySelector(".agent-counts")?.getAttribute("aria-label"));
  expect(says).toEqual(["3 working, 0 idle", "3 working, 0 idle"]);
});
