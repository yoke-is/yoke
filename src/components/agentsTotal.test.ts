// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
let channel: { name: string; agents: string[] } | null = null;
vi.mock("./channelsPanel", async (original) => ({ ...(await original<object>()), limitedChannel: () => channel }));
const { state } = await import("../app");
const { agentsTotal } = await import("./agentsPanel");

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
