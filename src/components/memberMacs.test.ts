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
  const busy = { working: 3, idle: 2, blocked: 2, other: 0 };
  const ben = { ...agent, name: "ben", role: "eng", state: "busy", owner: { name: "Ben", this_mac: false } };
  const held = { ...agent, name: "held", role: "eng", state: "blocked", blocked: { reason: "permission prompt" } };
  app.state.status = new Map([["p", { kitchen_id: "k", agents: [agent, held, ben], macs: [{ name: "Studio", here: true, agents: busy }] }]]);
  // Hana's own count leaves out Ben's agent, which is under Ben.
  expect(await tree()).toEqual(["# You", "# Hana 2 working, 2 idle, 1 waiting, 1 needs you", "Studio 3 working, 2 idle, 1 waiting, 1 needs you", "# Ben 1 working, 0 idle"]);
});

it("shows an invited person no counts while the host's Yoke is away, but the Macs and their roles", async () => {
  guest(false);
  app.state.status = new Map([["p", { kitchen_id: "k", agents: [], macs: [{ ...hosts[0], role: "ci" }, ...others] }]]);
  expect(await tree()).toEqual(["# You", "Sam's Mac Agents unknown", "# Hana", "Studio Runs CI Agents unknown", "# Priya", "Mini Agents unknown"]);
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
