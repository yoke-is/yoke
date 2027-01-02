// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  call: vi.fn(async (..._args: unknown[]): Promise<unknown> => null), render: vi.fn(), select: vi.fn(), setView: vi.fn(), setMode: vi.fn(), loadProjects: vi.fn(), removeProject: vi.fn(), forgetMac: vi.fn(), showNotice: vi.fn(), refreshProject: vi.fn(), selectedProject: vi.fn(),
  state: { role: "host", selected: "p", projects: [] as unknown[], status: new Map<string, unknown>(), mode: { kind: "view" }, view: "chat", beads: new Map(), rooms: new Map(), joined: [] },
}));
vi.mock("../app", () => app);
vi.mock("./sidebar", () => ({ renameForm: vi.fn() }));

const project = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
// Its ticket names no task: only the claim says what it works on.
const app1 = { name: "app", role: "eng", state: "busy", active: "t1", backend: "claude" };
const task = { id: "yoke-1", title: "Ship it", description: "", status: "in_progress", issue_type: "task", priority: 2, assignee: "app", labels: [] as string[], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null };

afterEach(async () => (await import("./liveView")).closeLive());

it("turns an agent amber on its row, in its live view and in chat when the task it claimed is blocked", async () => {
  app.state.projects = [project];
  app.state.status.set("p", { kitchen_id: "k", agents: [app1] });
  app.selectedProject.mockReturnValue(project);
  const { agents } = await import("../agents");
  const { noteBeads } = await import("../chat");
  const { agentsPanel } = await import("./agentsPanel");
  const { agentPill, repaintAgentPills } = await import("./agentReference");
  const { liveOverlay, openLive } = await import("./liveView");
  agents.briefs.set("p", { tickets: { t1: "Please carry on" }, last_reports: {} } as never);
  const pill = agentPill(project as never, app1 as never, "@app", () => {});
  const line = document.createElement("p");
  line.append(pill);
  openLive(project as never, "app");
  const mark = (el: Element | null | undefined) => [...(el?.classList ?? [])].find((c) => c.startsWith("mark-"));
  const drawn = (over: object) => {
    noteBeads("p", [{ ...task, ...over }] as never);
    repaintAgentPills(project as never, [line], [app1 as never]);
    const row = [...agentsPanel(project as never).querySelectorAll(".agent")].find((r) => r.querySelector(".task-pill"));
    return [mark(row), mark(liveOverlay()!.querySelector(".live-name")), mark(pill)];
  };
  expect(drawn({})).toEqual(["mark-green", "mark-green", "mark-green"]);
  expect(drawn({ status: "blocked" })).toEqual(["mark-amber", "mark-amber", "mark-amber"]);
  expect(pill.title).toBe("working, its task is blocked");
  expect(drawn({ status: "blocked", labels: ["needs-you"] })).toEqual(["mark-red", "mark-red", "mark-red"]);
});
