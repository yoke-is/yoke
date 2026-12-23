// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  call: vi.fn(async (..._args: unknown[]): Promise<unknown> => null), render: vi.fn(), select: vi.fn(), setView: vi.fn(), setMode: vi.fn(), loadProjects: vi.fn(), removeProject: vi.fn(), forgetMac: vi.fn(), showNotice: vi.fn(), refreshProject: vi.fn(), selectedProject: vi.fn(),
  state: { role: "host", selected: "local", projects: [] as unknown[], status: new Map<string, unknown>(), mode: { kind: "view" }, view: "chat", beads: new Map(), rooms: new Map(), joined: null as { room: string } | null },
}));
const board = vi.hoisted(() => ({ openBead: vi.fn(), filterBoardLabel: vi.fn() }));
const details = vi.hoisted(() => ({ showLabel: null as ((label: string) => void) | null }));
vi.mock("../app", () => app);
vi.mock("../board", () => board);
vi.mock("./sidebar", () => ({ renameForm: vi.fn() }));
vi.mock("./boardView", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./boardView")>()),
  taskDetailsView: (_p: unknown, _close: () => void, showLabel: (label: string) => void) => { details.showLabel = showLabel; return document.createElement("section"); },
}));

const local = { id: "local", name: "Yoke", folder: "/local", kitchen: { host: "local", name: "yoke" } };
const other = { id: "other", name: "Site", folder: "/site", kitchen: { host: "local", name: "site" } };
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
  app.state.role = "host"; app.state.selected = "local"; app.state.projects = [local, other, remote]; app.state.joined = null; app.state.view = "chat";
  app.state.status = new Map([["remote", { kitchen_id: "r", agents: structuredClone(cooks) }]]);
  app.select.mockImplementation((id: string) => { app.state.selected = id; });
  app.selectedProject.mockImplementation(() => app.state.projects.find((p) => (p as { id: string }).id === app.state.selected));
  app.call.mockImplementation(async (cmd: unknown) => cmd === "agent_brief" ? brief : cmd === "beads_list" ? beads : null);
  document.body.replaceChildren();
});

async function view(withFacts = true) {
  if (withFacts) {
    const { agents } = await import("../agents"); agents.briefs.set(remote.id, brief);
    const { noteBeads } = await import("../chat"); noteBeads(remote.id, beads as never);
  }
  const { macRows } = await import("./remoteAgents");
  const { h } = await import("../dom");
  const { remoteAgentRow } = await import("./agentsPanel");
  return h("ul", {}, ...macRows(local as never, remoteAgentRow));
}

it("lists every remote cook under its Mac with backend marks, live state and the correct task pill", async () => {
  const { setOpen } = await import("../agentOpen");
  for (const a of cooks.slice(1)) setOpen(remote.id, a.name, true);
  const el = await view();
  // The Mac's row, then its lead drawn as this Mac's lead is, with its agents nested under it.
  expect(el.querySelector('.mac-head .name')?.textContent).toBe("Pool House iMac");
  const lead = el.querySelector<HTMLElement>('.remote-cook[data-cook="sous"]')!;
  expect([lead.querySelector('.name')?.textContent, lead.classList.contains('agent-child'), lead.querySelector('.kind')?.getAttribute('title')]).toEqual(["AP", false, expect.stringContaining("Claude")]);
  const rows = [...el.querySelectorAll<HTMLElement>('.remote-cook.agent-child')];
  expect(rows.map((r) => r.querySelector('.name')?.textContent)).toEqual(["ph-1", "ph-2", "ph-3", "ph-4"]);
  expect(rows.map((r) => r.querySelector('.kind')?.getAttribute('title'))).toEqual(expect.arrayContaining([expect.stringContaining("Codex"), expect.stringContaining("Claude")]));
  expect(rows.map((r) => r.querySelector('.task-pill .pill-id')?.textContent)).toEqual(["task-ph1", "task-ph2", "task-ph3", "task-ph4"]);
  expect(rows[0].classList).toContain('mark-green');
  // As in a local row, an idle agent's state is in its mark, not a line.
  expect(rows[2].querySelector('.kind')?.getAttribute('title')).toContain('idle');
  expect(rows[3].querySelector('.now')?.textContent).toContain('permission prompt');
  expect(rows[3].classList).not.toContain('mark-green');
});

it("a remote cook's task pill opens the task over the chat on screen, which stays selected", async () => {
  const el = await view();
  el.querySelector<HTMLButtonElement>('.remote-cook[data-cook="ph-1"] .task-pill')!.click();
  expect([app.state.selected, app.select.mock.calls.length, app.setView.mock.calls.length]).toEqual(["local", 0, 0]);
  const { chatTask, chatTaskRequest, clearChatTask } = await import("./chatTaskPanel");
  expect(chatTaskRequest("local")).toMatchObject({ project: "remote", id: "yoke-ph1" });
  // Going back to this project names no task of the other Mac's.
  expect(chatTask("local")).toBeNull();
  clearChatTask();
});

it("another Mac's task stays over the project it was opened over only", async () => {
  const { chatTaskPanel, chatTaskRequest, openProjectTask } = await import("./chatTaskPanel");
  const open = () => { app.state.selected = "local"; app.state.projects = [local, other, remote]; app.state.joined = null; openProjectTask("remote", "yoke-ph1", null); };
  open();
  expect(chatTaskPanel(local as never)).not.toBeNull();
  // Another project of this Mac's.
  app.state.selected = "other";
  expect(chatTaskRequest("other")).toBeNull();
  open();
  // A project the person joined, on screen.
  app.state.joined = { room: "local" };
  expect(chatTaskRequest("local")).toBeNull();
  open();
  // The Mac forgotten.
  app.state.projects = [local, other];
  expect(chatTaskPanel(local as never)).toBeNull();
  expect(chatTaskRequest("local")).toBeNull();
});

it("a label in another Mac's task filters that Mac's Board", async () => {
  const { chatTaskPanel, openProjectTask } = await import("./chatTaskPanel");
  openProjectTask("remote", "yoke-ph1", null);
  chatTaskPanel(local as never);
  details.showLabel!("frontend");
  expect([app.state.selected, app.setView.mock.calls, board.filterBoardLabel.mock.calls]).toEqual(["remote", [["board"]], [["frontend"]]]);
});

it("a remote cook is closed by default like a local one: its mark and its task's pill, and the caret opens it", async () => {
  const el = await view();
  const row = el.querySelector<HTMLElement>('.remote-cook[data-cook="ph-1"]')!;
  const caret = row.querySelector<HTMLButtonElement>('.caret')!;
  expect(caret.getAttribute('aria-expanded')).toBe('false');
  // Closed on a task, the task's pill takes the place of its name and role.
  expect(row.querySelector('.name, .role')).toBeNull();
  expect(row.querySelector('.who > .task-pill .pill-id')?.textContent).toBe('task-ph1');
  // A held agent's reason stays on a closed row.
  expect(el.querySelector('.remote-cook[data-cook="ph-4"] .now')?.textContent).toContain('permission prompt');
  caret.click();
  const { isOpen } = await import("../agentOpen");
  expect(isOpen(remote.id, "ph-1")).toBe(true);
  const opened = (await view()).querySelector<HTMLElement>('.remote-cook[data-cook="ph-1"]')!;
  expect(opened.querySelector('.caret')?.getAttribute('aria-expanded')).toBe('true');
  expect(opened.querySelector('.task-pill .pill-id')?.textContent).toBe('task-ph1');
});

it("the host renames a remote cook in Yoke, kept by its Mac's project", async () => {
  app.call.mockImplementation(async (cmd: unknown) => cmd === "agent_brief" ? brief : cmd === "beads_list" ? beads : cmd === "set_agent_alias" ? { projects: { [remote.id]: { "ph-1": "Builder" } } } : null);
  // Like a local agent, it renames from its open row; closed, its whole pill opens it.
  const { setOpen } = await import("../agentOpen");
  setOpen(remote.id, "ph-1", true);
  const el = await view();
  document.body.append(el);
  el.querySelector<HTMLButtonElement>('.remote-cook[data-cook="ph-1"] button.name')!.click();
  // The box replaces the name at the next render.
  document.body.replaceChildren(await view());
  const input = document.querySelector<HTMLInputElement>('.remote-cook[data-cook="ph-1"] .agent-rename input')!;
  expect(input.value).toBe('ph-1');
  input.value = 'Builder';
  input.form!.dispatchEvent(new Event('submit', { cancelable: true }));
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith('set_agent_alias', { id: remote.id, cook: 'ph-1', alias: 'Builder' }));
  const again = await view();
  expect(again.querySelector('.remote-cook[data-cook="ph-1"] .name .label')?.textContent).toBe('Builder');
});

it("an open remote cook shows its live screen and ⋯ actions; a closed one reads no screen", async () => {
  const { setOpen } = await import("../agentOpen");
  setOpen(remote.id, "ph-1", true);
  const el = await view();
  const open = el.querySelector<HTMLElement>('.remote-cook[data-cook="ph-1"]')!;
  expect(open.querySelector('.peek .preview')).not.toBeNull();
  expect(open.querySelector('.acts button')).not.toBeNull();
  const closed = el.querySelector<HTMLElement>('.remote-cook[data-cook="ph-3"]')!;
  expect(closed.querySelector('.preview')).toBeNull();
});

it("a remote cook's live screen opens over the project on screen, which stays selected", async () => {
  const { setOpen } = await import("../agentOpen");
  setOpen(remote.id, "ph-1", true);
  const el = await view();
  el.querySelector<HTMLButtonElement>('.remote-cook[data-cook="ph-1"] .peek')!.click();
  expect([app.state.selected, app.select.mock.calls.length]).toEqual(["local", 0]);
  const { closeLive, liveCook, liveOverlay } = await import("./liveView");
  expect(liveOverlay()).not.toBeNull();
  expect(liveCook()).toEqual({ project: remote.id, cook: "ph-1" });
  // Its screen poll outlives vi.resetModules and would call app.call in later tests.
  closeLive();
});

it.each([
  ["Instructions", "Instructions for ph-1"],
  ["Reset instructions", "Reset ph-1's instructions"],
  ["Autonomy", "ph-1's autonomy"],
])("a remote cook's %s opens over the project on screen, which stays selected", async (label, title) => {
  const { setOpen } = await import("../agentOpen");
  setOpen(remote.id, "ph-1", true);
  (await view()).querySelector<HTMLButtonElement>('.remote-cook[data-cook="ph-1"] .acts button')!.click();
  const menu = (await view()).querySelector<HTMLElement>('.remote-cook[data-cook="ph-1"]')!;
  const item = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent === label)!;
  item.click();
  expect([app.state.selected, app.select.mock.calls.length]).toEqual(["local", 0]);
  const { dialogOverlay } = await import("./dialogs");
  const dialog = dialogOverlay();
  expect(dialog?.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe(title);
  // It doesn't follow the window to another project, and stays closed on the way back.
  app.state.selected = "other";
  expect(dialogOverlay()).toBeNull();
  app.state.selected = "local";
  expect(dialogOverlay()).toBeNull();
});

it.each([
  ["a project the person joined is on screen", () => { app.state.joined = { room: "local" }; }],
  ["the Mac is forgotten", () => { app.state.projects = [local, other]; }],
])("another Mac's agent dialog closes when %s", async (_case, change) => {
  const { dialogOverlay, openInstructions } = await import("./dialogs");
  openInstructions("remote", "ph-1", "ph-1", false);
  expect(dialogOverlay()).not.toBeNull();
  change();
  expect(dialogOverlay()).toBeNull();
});

it("lists no remote cooks in someone else's project: they aren't its agents", async () => {
  app.state.role = "guest";
  expect((await view()).children).toHaveLength(0);
});

it("updates membership and states from a new bridge snapshot without showing stale cooks", async () => {
  await view();
  app.state.status.set(remote.id, { kitchen_id: "r", agents: [{ ...cooks[0] }, { ...cooks[1], state: "stopped" }] });
  const el = await view();
  expect(el.querySelectorAll('.remote-cook.agent-child')).toHaveLength(1);
  expect(el.querySelector('.remote-cook.agent-child .kind')?.getAttribute('title')).toContain('stopped');
  expect(el.querySelector('.remote-cook.agent-child')?.classList).not.toContain('mark-green');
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
  const { setOpen } = await import("../agentOpen");
  for (const a of cooks.slice(1)) setOpen(remote.id, a.name, true);
  await view(false);
  await vi.waitFor(() => {
    expect(app.call).toHaveBeenCalledWith('agent_brief', { id: remote.id });
    expect(app.call).toHaveBeenCalledWith('beads_list', { id: remote.id, known: '' });
  });
  expect((await view(false)).querySelectorAll('.task-pill')).toHaveLength(4);
  vi.resetModules(); app.call.mockClear(); app.state.role = 'guest';
  await view(false);
  // Long enough for any poll an earlier test left running (the live screen's) to have fired.
  const { PEEK_MS } = await import("./liveView");
  await new Promise((r) => setTimeout(r, PEEK_MS + 200));
  expect(app.call).not.toHaveBeenCalled();
});

it("colours another Mac's agent alike on its row, in its live view's header and on its chat pill", async () => {
  const { agents } = await import("../agents");
  const { chat, noteBeads } = await import("../chat");
  const { agentPill, repaintAgentPills } = await import("./agentReference");
  const { closeLive, liveOverlay, openLive } = await import("./liveView");
  // The Mac's own project has no task list: ph-1's ticket names a task on the open project's board.
  app.call.mockImplementation(async (cmd: unknown) => {
    if (cmd === "beads_list") throw { kind: "failed", message: "no beads database found" };
    return cmd === "agent_brief" ? brief : null;
  });
  agents.briefs.set(remote.id, brief);
  const ph1 = cooks[1];
  const pill = agentPill(remote as never, ph1 as never, "@ph-1", () => {});
  const chatLine = document.createElement("p");
  chatLine.append(pill);
  openLive(remote as never, "ph-1");
  const mark = (el: Element | null | undefined) => [...(el?.classList ?? [])].find((c) => c.startsWith("mark-"));
  const drawn = async () => {
    repaintAgentPills(local as never, [chatLine], [], () => [remote as never, [ph1 as never]]);
    const row = (await view(false)).querySelector('.remote-cook[data-cook="ph-1"]');
    return { row: mark(row), live: mark(liveOverlay()!.querySelector(".live-name")), pill: mark(pill) };
  };
  try {
    const task = beads[0];
    noteBeads("local", [task] as never);
    expect(await drawn()).toEqual({ row: "mark-green", live: "mark-green", pill: "mark-green" });
    noteBeads("local", [{ ...task, status: "blocked" }] as never);
    expect(await drawn()).toEqual({ row: "mark-amber", live: "mark-amber", pill: "mark-amber" });
    expect(pill.title).toMatch(/blocked/i);
    noteBeads("local", [{ ...task, labels: ["needs-you"] }] as never);
    expect(await drawn()).toEqual({ row: "mark-red", live: "mark-red", pill: "mark-red" });
    // With its own project open, its row is drawn from that project's board alone, and so are they.
    app.state.selected = remote.id;
    const { agentsPanel } = await import("./agentsPanel");
    repaintAgentPills(remote as never, [chatLine], [ph1 as never]);
    const own = [...agentsPanel(remote as never).querySelectorAll(".agent")].find((x) => x.querySelector(".name")?.textContent === "ph-1");
    expect([mark(own), mark(liveOverlay()!.querySelector(".live-name")), mark(pill)]).toEqual(["mark-green", "mark-green", "mark-green"]);
  } finally {
    closeLive();
    for (const m of [chat.beadIds, chat.beadColumns, chat.beadNeedsYou, chat.beadClaims]) m.delete("local");
  }
});

it("deduplicates ticket and task reads across repeated renders", async () => {
  await view(false); await view(false);
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("agent_brief", { id: remote.id }));
  await view(false);
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "agent_brief")).toHaveLength(1);
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "beads_list")).toHaveLength(1);
});
