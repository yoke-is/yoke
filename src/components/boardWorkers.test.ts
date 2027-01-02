// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

const mac = (id: string, host: string) => ({ id, name: id, folder: `/Users/me/Plow/agents/${id}`, kitchen: { host, name: id } });
const status = { kitchen_id: "k", agents: [{ name: "ph-1", role: "eng", state: "busy", active: null, backend: "claude" }] };
const app = vi.hoisted(() => ({
  call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), selectedProject: vi.fn(), showNotice: vi.fn(), setView: vi.fn(), setMode: vi.fn(), select: vi.fn(),
  state: { role: "host", selected: "imac", projects: [] as unknown[], status: new Map<string, unknown>(), mode: { kind: "view" }, view: "board", beads: new Map(), rooms: new Map(), joined: [] },
}));
vi.mock("../app", () => app);
vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });

it("a Board card shows another Mac's agent on its task only when no other Mac's could have claimed it", async () => {
  const { workers } = await import("./boardView");
  const { noteBeads } = await import("../chat");
  const { noteAgents } = await import("../lastAgents");
  const [imac, mini] = [mac("imac", "imac"), mac("mini", "mini.local")];
  app.state.projects = [imac, mini];
  app.state.status = new Map([["imac", status], ["mini", status]]);
  noteAgents("mini", status as never);
  const task = { id: "yoke-a2", title: "Build it", description: "", status: "in_progress", issue_type: "task", priority: 1, assignee: "ph-1", labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null };
  noteBeads("imac", [task] as never);
  const on = () => [...workers(imac as never)].map(([id, who]) => [id, who.map((w) => w.agent)]);
  expect(on()).toEqual([["yoke-a2", ["ph-1"]]]);
  noteBeads("mini", [task] as never);
  expect(on()).toEqual([]);
});
