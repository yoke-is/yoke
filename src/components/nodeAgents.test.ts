// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const listed = vi.hoisted(() => ({ agents: [] as { id: string; name: string; life: string; at: number }[] }));
const app = vi.hoisted(() => ({
  state: { joined: null as { access: string } | null },
  call: vi.fn(async (cmd: string) => (cmd === "node_agents" || cmd === "guest_own_agents" ? structuredClone(listed.agents) : null)),
  render: vi.fn(),
  showNotice: vi.fn(),
}));
vi.mock("../app", () => app);
vi.mock("../role", () => ({ isGuestIn: () => !!app.state.joined, onServer: () => undefined }));

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } } as never;
const reads = () => app.call.mock.calls.filter((c) => c[0] === "node_agents").length;
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  app.call.mockClear();
  app.render.mockClear();
  listed.agents = [];
  app.state.joined = null;
  document.body.replaceChildren();
});
afterEach(() => vi.useRealTimers());

it("reads the node again every 5 seconds while it shows, and redraws only on a change", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  // No agents yet: the section is on the page, hidden, so one started later still shows.
  document.body.append(nodeAgents(p)!);
  await settle();
  expect(reads()).toBe(1);
  expect(document.querySelector<HTMLElement>(".node-agents")!.hidden).toBe(true);
  app.render.mockClear();

  await vi.advanceTimersByTimeAsync(5_000);
  expect(reads()).toBe(2);
  expect(app.render).not.toHaveBeenCalled();

  listed.agents = [{ id: "a1", name: "Atlas", life: "running", at: 1 }];
  await vi.advanceTimersByTimeAsync(5_000);
  expect(reads()).toBe(3);
  expect(app.render).toHaveBeenCalledTimes(1);

  // Closed, it stops reading.
  document.body.replaceChildren();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(reads()).toBe(3);
});

it("draws nothing for a read that leaves the section empty, whether or not the node answered", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  // While the project's swarm is being prepared the read fails, then it answers with no agents.
  app.call.mockImplementationOnce(async () => {
    throw new Error("being prepared");
  });
  document.body.append(nodeAgents(p)!);
  await settle();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(reads()).toBe(2);
  expect(app.render).not.toHaveBeenCalled();

  listed.agents = [{ id: "a1", name: "Atlas", life: "running", at: 1 }];
  await vi.advanceTimersByTimeAsync(5_000);
  expect(app.render).toHaveBeenCalledTimes(1);
});

it("doesn't keep saying Running once the node stops answering", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.agents = [{ id: "a1", name: "Atlas", life: "running", at: 1 }];
  document.body.append(nodeAgents(p)!);
  await settle();
  document.body.replaceChildren(nodeAgents(p)!);
  expect(document.querySelector(".node-agent-state")!.textContent).toBe("Running");

  app.call.mockImplementationOnce(async () => {
    throw new Error("no answer");
  });
  await vi.advanceTimersByTimeAsync(5_000);
  document.body.replaceChildren(nodeAgents(p)!);
  expect(document.querySelector(".node-agent-state")!.textContent).toBe("Node not answering");
  expect(document.querySelector(".node-life.green")).toBeNull();
  // The agent may still run, so its Stop stays.
  expect(document.querySelector(".node-agent-row-stop")).not.toBeNull();
  // One press stops it, so it is drawn red.
  expect(document.querySelector(".node-agent-row-stop")!.classList.contains("danger")).toBe(true);

  await vi.advanceTimersByTimeAsync(5_000);
  document.body.replaceChildren(nodeAgents(p)!);
  expect(document.querySelector(".node-agent-state")!.textContent).toBe("Running");
});

it("leaves its next read alone once the page is gone, as after a test file's environment is torn down", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  document.body.append(nodeAgents(p)!);
  await settle();
  expect(reads()).toBe(1);

  vi.stubGlobal("document", undefined);
  try {
    await expect(vi.advanceTimersByTimeAsync(5_000)).resolves.not.toThrow();
  } finally {
    vi.unstubAllGlobals();
  }
  expect(reads()).toBe(1);
});

it("lists and stops an Owner's own agents in a project they joined, and nobody else's there", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  const joined = { ...(p as object), kitchen: { host: "the host's Mac", name: "kitchen" } } as never;
  for (const access of ["collaborator", "viewer"]) {
    app.state.joined = { access };
    expect(nodeAgents(joined), access).toBeNull();
  }
  expect(app.call).not.toHaveBeenCalled();
  app.state.joined = { access: "owner" };
  listed.agents = [{ id: "a1", name: "Atlas", life: "running", at: 1 }];
  nodeAgents(joined);
  await settle();
  expect(app.call.mock.calls).toEqual([["guest_own_agents", { id: "p" }]]);
  nodeAgents(joined)!.querySelector<HTMLButtonElement>(".node-agent-row-stop")!.click();
  expect(app.call).toHaveBeenLastCalledWith("guest_own_agent_stop", { id: "p", agent: "a1" });
});
