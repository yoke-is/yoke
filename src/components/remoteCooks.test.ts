// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  call: vi.fn(async (..._args: unknown[]): Promise<unknown> => null), render: vi.fn(), select: vi.fn(), setView: vi.fn(), setMode: vi.fn(), loadProjects: vi.fn(), removeProject: vi.fn(), showNotice: vi.fn(), refreshProject: vi.fn(),
  state: { role: "host", selected: "local", projects: [] as unknown[], status: new Map<string, unknown>(), mode: { kind: "view" }, view: "chat", beads: new Map(), rooms: new Map() },
}));
const board = vi.hoisted(() => ({ openBead: vi.fn() }));
vi.mock("../app", () => app);
vi.mock("../board", () => board);
vi.mock("./sidebar", () => ({ renameForm: vi.fn() }));

const local = { id: "local", name: "Yoke", folder: "/local", kitchen: { host: "local", name: "yoke" } };
const remote = { id: "remote", name: "Pool House iMac", folder: "/Users/me/Plow/agents/pool-house", kitchen: { host: "imac", name: "pool-house" }, chief: "AP" };
const cooks = [
  { name: "sous", role: "sous", state: "busy", active: null, backend: "claude" },
  { name: "ph-1", role: "eng", state: "busy", active: "r1", backend: "codex" },
  { name: "ph-2", role: "eng", state: "busy", active: "r2", backend: "claude", queued: 2 },
  { name: "ph-3", role: "eng", state: "idle", active: null, backend: "codex" },
  { name: "ph-4", role: "eng", state: "blocked", active: "r4", backend: "claude", blocked: { reason: "permission prompt" } },
];
const brief = { tickets: { r1: "yoke-ph1: Build it", r2: "yoke-ph2: Review it", r4: "yoke-ph4: Check permissions" }, last_reports: {} };
const beads = cooks.slice(1).map((a, i) => ({ id: `yoke-ph${i + 1}`, title: a.name, description: "", status: "in_progress", issue_type: "task", priority: 2, assignee: a.name, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null }));

beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks();
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v) });
  app.state.role = "host"; app.state.selected = "local"; app.state.projects = [local, remote];
  app.state.status = new Map([["remote", { kitchen_id: "r", agents: structuredClone(cooks) }]]);
  app.select.mockImplementation((id: string) => { app.state.selected = id; });
  app.call.mockImplementation(async (cmd: unknown) => cmd === "agent_brief" ? brief : cmd === "beads_list" ? beads : null);
  document.body.replaceChildren();
});

async function view(withFacts = true) {
  if (withFacts) {
    const { agents } = await import("../agents"); agents.briefs.set(remote.id, brief);
    const { noteBeads } = await import("../chat"); noteBeads(remote.id, beads as never);
  }
  return (await import("./remoteAgents")).remoteGroup(local as never)!;
}

it("lists every remote cook under its Mac with backend marks, live state and the correct task pill", async () => {
  const el = await view();
  const rows = [...el.querySelectorAll<HTMLElement>('.remote-cook')];
  expect(rows.map((r) => r.querySelector('.name')?.textContent)).toEqual(["ph-1", "ph-2", "ph-3", "ph-4"]);
  expect(rows.map((r) => r.querySelector('.kind')?.getAttribute('title'))).toEqual(expect.arrayContaining([expect.stringContaining("Codex"), expect.stringContaining("Claude")]));
  expect(rows.map((r) => r.querySelector('.task-pill .pill-id')?.textContent)).toEqual(["task-ph1", "task-ph2", "task-ph3", "task-ph4"]);
  expect(rows[0].classList).toContain('mark-green');
  expect(rows[2].querySelector('.now')?.textContent).toContain('idle');
  expect(rows[3].querySelector('.now')?.textContent).toContain('permission prompt');
  expect(rows[3].classList).not.toContain('mark-green');
  let projectAtOpen = "";
  board.openBead.mockImplementation(() => { projectAtOpen = app.state.selected; });
  rows[0].querySelector<HTMLButtonElement>('.task-pill')!.click();
  expect(projectAtOpen).toBe(remote.id);
  expect(app.setView).toHaveBeenCalledWith('board');
  expect(board.openBead).toHaveBeenCalledWith('yoke-ph1');
});

it("updates membership and states from a new bridge snapshot without showing stale cooks", async () => {
  await view();
  app.state.status.set(remote.id, { kitchen_id: "r", agents: [{ ...cooks[0] }, { ...cooks[1], state: "stopped" }] });
  const el = await view();
  expect(el.querySelectorAll('.remote-cook')).toHaveLength(1);
  expect(el.querySelector('.remote-cook .now')?.textContent).toContain('stopped');
  expect(el.querySelector('.remote-cook')?.classList).not.toContain('mark-green');
});

it("shows checking and unreachable states instead of cached cook rows", async () => {
  app.state.status.delete(remote.id);
  expect((await view()).textContent).toContain('Checking agents');
  app.state.status.set(remote.id, { kind: 'unreachable', message: 'raw ssh failure' });
  const el = await view();
  expect(el.querySelectorAll('.remote-cook')).toHaveLength(0);
  expect(el.textContent).toContain("Can't reach imac");
  expect(el.textContent).not.toContain('raw ssh failure');
});

it("loads remote ticket and task facts through existing commands, while guests issue no host reads", async () => {
  await view(false);
  await vi.waitFor(() => {
    expect(app.call).toHaveBeenCalledWith('agent_brief', { id: remote.id });
    expect(app.call).toHaveBeenCalledWith('beads_list', { id: remote.id, known: '' });
  });
  expect((await view(false)).querySelectorAll('.task-pill')).toHaveLength(4);
  vi.resetModules(); app.call.mockClear(); app.state.role = 'guest';
  await view(false);
  expect(app.call).not.toHaveBeenCalled();
});

it("deduplicates ticket and task reads across repeated renders", async () => {
  await view(false); await view(false);
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("agent_brief", { id: remote.id }));
  await view(false);
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "agent_brief")).toHaveLength(1);
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "beads_list")).toHaveLength(1);
});
