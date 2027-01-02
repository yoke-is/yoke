// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { ringFor } from "../ringLogic";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
let channel: { name: string; agents: string[] } | null = null;
vi.mock("./channelsPanel", async (original) => ({ ...(await original<object>()), limitedChannel: () => channel }));
vi.mock("../signin", async (original) => ({ ...(await original<object>()), signedInPerson: () => ({ user_id: "u2", name: "Ana Lee" }) }));
const { state } = await import("../app");
const { agentsPanel, agentsTotal } = await import("./agentsPanel");
const { ownerAgentsGroup } = await import("./ownerAgents");

it("adds the agents Owners brought to the project's total, but not one waiting for Approve or in a channel for chosen agents", () => {
  const project = { id: "r1", name: "Rocket", kitchen: { host: "local", name: "rocket" } } as never;
  const finch = { member: "m1", owner: "Sam Ortiz", name: "finch", runtime: "codex" };
  const wren = { member: "m4", owner: "Kim Park", name: "wren", runtime: "claude" };
  const own = { green: 0, gray: 1, amber: 0, red: 0, stopped: 0 };
  Object.assign(state, { role: "host", projects: [], selected: "r1", joined: [{ room: "r1", member: "m2", name: "Ana Lee" }] });
  const total = (owner_agents: unknown[]) => {
    state.status.set("r1", { agents: [{ name: "app", role: "eng", state: "idle" }], owner_agents } as never);
    return agentsTotal(project);
  };
  expect(total([])).toEqual(own);
  expect(total([finch, wren, { ...finch, name: "scout", waiting: true }])).toEqual({ ...own, unknown: 2 });
  channel = { name: "design", agents: ["app"] };
  expect(total([finch, wren])).toEqual(own);
});

it("keeps the only person's counts on their own row once the total holds someone else's agents too", () => {
  channel = null;
  const project = { id: "r2", name: "Rocket", kitchen: { host: "local", name: "rocket" } } as never;
  const finch = { member: "m1", owner: "Sam Ortiz", name: "finch", runtime: "codex" };
  Object.assign(state, { role: "host", projects: [], selected: "r2", joined: [{ room: "r2", member: "m2", name: "Ana Lee", access: "owner", admitted: true }] });
  const rowCounts = (owner_agents: unknown[]) => {
    state.status.set("r2", { agents: [{ name: "app", role: "eng", state: "idle", owner: { name: "Ana Lee", user_id: "u2" } }], owner_agents } as never);
    const rows = [...agentsPanel(project).querySelectorAll(".owner-head")];
    return rows.map((r) => r.querySelector(".agent-counts")?.getAttribute("aria-label") ?? null);
  };
  expect(rowCounts([])).toEqual([null]);
  expect(rowCounts([{ ...finch, waiting: true }])).toEqual([null]);
  expect(rowCounts([finch])).toEqual(["0 working, 1 idle"]);
});

it("counts each person's agents beside their name, the viewer's own too", () => {
  const agent = (member: string, owner: string, name: string) => ({ member, owner, name, runtime: "codex" });
  const offers = [{ name: "finch", runtime: "codex", state: "approved" }];
  Object.assign(state, { role: "host", projects: [], selected: "r4", joined: [{ room: "r4", member: "m1", name: "Ana Lee", host: null, offers }] });
  state.status.set("r4", { agents: [], owner_agents: [agent("m1", "Ana Lee", "finch"), agent("m2", "Mira Holt", "wren"), agent("m2", "Mira Holt", "robin")] } as never);
  const heads = [...ownerAgentsGroup({ id: "r4", name: "Rocket" } as never)!.querySelectorAll(".owner-agents-head")];
  expect(heads.map((x) => x.querySelector<HTMLElement>(".avatar")!.style.getPropertyValue("--ring"))).toEqual([ringFor({ id: "u2", name: "" }), ringFor({ id: "m2", name: "" })]);
  expect(heads.map((n) => n.querySelector(".agent-counts")?.getAttribute("aria-label"))).toEqual(["1 unknown", "2 unknown"]);
});
