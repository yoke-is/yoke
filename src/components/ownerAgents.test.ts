// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../chat", () => ({ loadThreads: vi.fn(), ensureBeadIds: vi.fn() }));
vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
const { state } = await import("../app");
const { ownerAgentsGroup } = await import("./ownerAgents");

it("heads an invited person's own agents Your agents, also where this window has no offers, and others' by name", () => {
  const agent = (member: string, owner: string) => ({ member, owner, name: "finch", runtime: "codex" });
  const heads = (offers: unknown[]) => {
    Object.assign(state, { role: "host", projects: [], selected: "r1", joined: [{ room: "r1", member: "m1", name: "Ana Lee", host: null, offers }] });
    state.status.set("r1", { agents: [], owner_agents: [agent("m1", "Ana Lee"), agent("m2", "Mira Holt")] } as never);
    return [...ownerAgentsGroup({ id: "r1", name: "Rocket" } as never)!.querySelectorAll("h2")].map((n) => n.textContent);
  };
  expect(heads([])).toEqual(["Your agents", "Mira Holt's agents"]);
  expect(heads([{ name: "finch", runtime: "codex", state: "approved" }])).toEqual(["Your agents", "Mira Holt's agents"]);
});

it("names the project's owner on the status of an Owner's own agents, once the name is known", () => {
  const project = { id: "r1", name: "Rocket" } as never;
  const offers = [{ name: "probe", runtime: "codex", state: "waiting" }, { name: "scout", runtime: "codex", state: "declined" }];
  const lines = (host: { name: string } | null) => {
    Object.assign(state, { role: "host", projects: [], selected: "r1", joined: [{ room: "r1", member: "m1", name: "Ana Lee", host, offers }] });
    return [...ownerAgentsGroup(project)!.querySelectorAll(".owner-offer .note")].map((n) => n.textContent);
  };
  expect(lines({ name: "Lena Ortiz" })).toEqual(["Waiting for Lena Ortiz's Approve", "Lena Ortiz declined it"]);
  expect(lines(null)).toEqual(["Waiting for the owner's Approve", "The owner declined it"]);
});

it("keeps the host's Stop and Remove inside an Owner's agent, and gives an invited person nothing to open", async () => {
  const project = { id: "r2", name: "Rocket" } as never;
  const finch = { member: "m1", owner: "Sam Ortiz", name: "finch", runtime: "codex" };
  const shown = () => [...ownerAgentsGroup(project)!.querySelectorAll("button")].map((b) => b.textContent);
  const room = { members: [], held: [], owner_agents: [finch, { ...finch, name: "scout", waiting: true }] };
  invoke.mockImplementation(async (cmd) => (cmd === "room_view" ? room : null));
  Object.assign(state, { role: "host", projects: [project], selected: "r2", joined: [], relayUp: true });
  await vi.waitFor(() => expect(ownerAgentsGroup(project)).not.toBeNull());
  expect(shown()).toEqual(["finch"]);
  ownerAgentsGroup(project)!.querySelector("button")!.click();
  expect(shown()).toEqual(["finch", "Stop", "Remove"]);
  Object.assign(state, { joined: [{ room: "r2", member: "m2", name: "Ana Lee" }] });
  state.status.set("r2", { agents: [], owner_agents: [finch] } as never);
  expect(shown()).toEqual([]);
});
