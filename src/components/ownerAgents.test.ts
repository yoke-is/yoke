// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../chat", () => ({ loadThreads: vi.fn(), ensureBeadIds: vi.fn() }));
vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
const { state } = await import("../app");
const { ownerAgentsGroup } = await import("./ownerAgents");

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
