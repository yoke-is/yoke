// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  call: vi.fn(async (..._args: unknown[]): Promise<unknown> => null), render: vi.fn(), select: vi.fn(), setView: vi.fn(), setMode: vi.fn(), loadProjects: vi.fn(), removeProject: vi.fn(), forgetMac: vi.fn(), showNotice: vi.fn(), refreshProject: vi.fn(), selectedProject: vi.fn(),
  state: { role: "host", selected: "local", projects: [] as unknown[], status: new Map<string, unknown>(), mode: { kind: "view" }, view: "chat", beads: new Map(), rooms: new Map(), joined: [] as { room: string }[] },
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
  app.state.role = "host"; app.state.selected = "local"; app.state.projects = [local, other, remote]; app.state.joined = []; app.state.view = "chat";
  app.state.status = new Map<string, unknown>([["local", { kitchen_id: "l", agents: [] }], ["remote", { kitchen_id: "r", agents: structuredClone(cooks) }]]);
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
  const open = () => { app.state.selected = "local"; app.state.projects = [local, other, remote]; app.state.joined = []; openProjectTask("remote", "yoke-ph1", null); };
  open();
  expect(chatTaskPanel(local as never)).not.toBeNull();
  // Another project of this Mac's.
  app.state.selected = "other";
  expect(chatTaskRequest("other")).toBeNull();
  open();
  // A project the person joined, on screen.
  app.state.joined = [{ room: "local" }];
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
  ["a project the person joined is on screen", () => { app.state.joined = [{ room: "local" }]; }],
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

it("deduplicates ticket and task reads across repeated renders", async () => {
  await view(false); await view(false);
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("agent_brief", { id: remote.id }));
  await view(false);
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "agent_brief")).toHaveLength(1);
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "beads_list")).toHaveLength(1);
});

/** One working task, held by an agent here, on the iMac and on the Mini, whose tickets open with no task id. */
const mini = { id: "mini", name: "Pool House Mac Mini", folder: "/Users/me/Plow/agents/mini", kitchen: { host: "DROdio-Mac-Mini.local", name: "mini" }, chief: "MM" };
const claimed = (id: string, assignee: string) => ({ ...beads[0], id, assignee, priority: 1, labels: ["size:S"] });
const onBoard = [claimed("yoke-a1", "hazel"), claimed("yoke-a2", "imac-ph-1"), claimed("yoke-a3", "mini-101")];

async function threeMacs(list: unknown[] | null = onBoard, tickets: Record<string, string> = { t: "#2481 merged, so carry on" }, again: () => unknown = () => { throw new Error("no answer"); }) {
  const working = (name: string) => ({ kitchen_id: name, agents: [{ name, role: "eng", state: "busy", active: "t", backend: "claude" }] });
  app.state.projects = [local, remote, mini];
  app.state.status = new Map([["local", working("hazel")], ["remote", working("ph-1")], ["mini", working("101")]]);
  const { agents } = await import("../agents");
  const { noteBeads } = await import("../chat");
  for (const id of ["local", "remote", "mini"]) agents.briefs.set(id, { tickets, last_reports: {} });
  for (const id of ["remote", "mini"]) noteBeads(id, []);
  if (list) noteBeads("local", list as never);
  app.call.mockImplementation(async (cmd: unknown) => cmd === "beads_list" ? again() : null);
  const { agentsPanel } = await import("./agentsPanel");
  return agentsPanel(local as never);
}
const pillOf = (row: Element | null | undefined) => [".pill-id", ".prio", ".size"].map((s) => row?.querySelector(`.who > .task-pill ${s}`)?.textContent);

it("a working agent's pill, priority and size read the same here, on the iMac and on the Mini", async () => {
  const el = await threeMacs();
  const rows = [el.querySelector(".agent.busy:not(.remote-cook)"), el.querySelector('[data-cook="ph-1"]'), el.querySelector('[data-cook="101"]')];
  expect(rows.map(pillOf)).toEqual(["a1", "a2", "a3"].map((n) => [`task-${n}`, "P1", "S"]));
  expect(rows.map((r) => r?.querySelector(".name, .agent-state, .task-gap"))).toEqual([null, null, null]);
});

it("another Mac's agent's claimed task opens over the project on screen", async () => {
  const el = await threeMacs();
  el.querySelector<HTMLButtonElement>('[data-cook="ph-1"] .task-pill .pill-open')!.click();
  expect([app.state.selected, app.select.mock.calls.length, app.setView.mock.calls.length]).toEqual(["local", 0, 0]);
  const { chatTask, clearChatTask } = await import("./chatTaskPanel");
  expect(chatTask("local")).toBe("yoke-a2");
  clearChatTask();
});

it("another Mac's working row says when it has no task, or when its task couldn't be read", async () => {
  const said = (el: Element) => el.querySelector('[data-cook="ph-1"] .task-gap')?.textContent;
  expect(said(await threeMacs([]))).toBe("No task found in this project");
  vi.resetModules();
  expect(said(await threeMacs(null))).toBe("Task not read");
  vi.resetModules();
  expect(said(await threeMacs([], {}))).toBe("Task not read");
});

it("a pill whose task list can no longer be read says its details aren't there", async () => {
  await threeMacs(onBoard, { t: "yoke-a2: Build it" });
  const { loadBeadIds } = await import("../chat");
  await loadBeadIds("local");
  const { agentsPanel } = await import("./agentsPanel");
  const row = agentsPanel(local as never).querySelector('[data-cook="ph-1"]');
  expect([pillOf(row)[0], row?.querySelector(".task-gap")?.textContent]).toEqual(["yoke-a2", "Priority and size not read"]);
});

/** The iMac's ph-1's reason for no task, and its pill, with `assignee` holding the one claim. */
async function claimedAs(assignee: string, change: () => void = () => {}) {
  const list = [claimed("yoke-a2", assignee)];
  await threeMacs(list, undefined, () => ({ version: null, beads: list }));
  change();
  const row = (await import("./agentsPanel")).agentsPanel(local as never).querySelector('[data-cook="ph-1"]');
  return [pillOf(row)[0], row?.querySelector(".task-gap")?.textContent];
}
const roster = (...names: string[]) => ({ kitchen_id: "k", agents: names.map((name) => ({ name, role: "eng", state: "busy", active: "t", backend: "claude" })) });
const unsure = [undefined, "Can't tell which task"];

it("another Mac's row shows only a claim no other agent could have signed, and says when it can't tell", async () => {
  expect(await claimedAs("imac-ph-1")).toEqual(["task-a2", undefined]);
  vi.resetModules();
  expect(await claimedAs("ph-1"), "a bare name").toEqual(unsure);
  vi.resetModules();
  expect(await claimedAs("imac-ph-1", () => app.state.status.set("local", roster("imac-ph-1"))), "an agent here").toEqual(unsure);
  vi.resetModules();
  expect(await claimedAs("imac-ph-1", () => app.state.status.set("remote", roster("ph-1", "imac-ph-1"))), "its own Mac").toEqual(unsure);
  vi.resetModules();
  const office = { ...mini, kitchen: { host: "imac.office", name: "mini" } };
  expect(await claimedAs("imac-ph-1", () => { app.state.projects = [local, remote, office]; app.state.status.set("mini", roster("ph-1")); }), "another Mac").toEqual(unsure);
  vi.resetModules();
  expect(await claimedAs("imac-ph-1", () => { app.state.projects = [local, remote, office]; app.state.status.set("mini", { kind: "unreachable", message: "no route" }); }), "a Mac that can't be read").toEqual(unsure);
});

it("a list that changes only which of an agent's claims was touched last is news, and one that reorders other agents' isn't", async () => {
  const { noteBeads } = await import("../chat");
  const at = (id: string, assignee: string, day: number) => ({ ...claimed(id, assignee), updated_at: `2026-12-${day}T00:00:00Z` });
  const list = (long: number, short: number, hazel: number) => noteBeads("local", [at("yoke-a1", "hazel", hazel), at("yoke-a2", "DROdio-Mac-Mini-101", long), at("yoke-a3", "mini-101", short)] as never);
  list(12, 11, 10);
  expect(list(12, 11, 20), "hazel's moves first").toBe(false);
  expect(list(12, 13, 20), "the Mini's 101 moves to its other task").toBe(true);
  expect(list(12, 13, 20)).toBe(false);
});

it("two swarms on one Mac are told apart: an agent of the same name in the other may have signed", async () => {
  const second = { ...remote, id: "second", name: "Pool House iMac, second swarm", kitchen: { host: remote.kitchen.host, name: "second" } };
  expect(await claimedAs("imac-ph-1", () => { app.state.projects = [local, remote, second]; app.state.status.set("second", roster("ph-1")); })).toEqual(unsure);
  vi.resetModules();
  expect(await claimedAs("imac-ph-1", () => { app.state.projects = [local, remote, second]; app.state.status.set("second", roster("ph-2")); })).toEqual(["task-a2", undefined]);
});

it("the side panel of an agent in another Mac's project that isn't listed still counts the agents beside it", async () => {
  const list = [claimed("yoke-a2", "imac-ph-1")];
  await threeMacs(list, undefined, () => ({ version: null, beads: list }));
  const unlisted = { ...remote, folder: "/Users/me/site", chief: null };
  app.state.projects = [local, unlisted];
  const { otherMacs } = await import("./remoteAgents");
  expect(otherMacs(local as never)).toEqual([]);
  const { openAgentPanel, agentPanel } = await import("./agentPanel");
  openAgentPanel(unlisted as never, "ph-1");
  const shown = (...names: string[]) => {
    app.state.status.set("remote", roster(...names));
    return agentPanel(local as never)?.querySelector(".agent-panel-work .pill-id")?.textContent;
  };
  expect([shown("ph-1", "imac-ph-1"), shown("ph-1", "ph-2")]).toEqual([undefined, "task-a2"]);
});

it("a row says its task wasn't read, not that there is none, until a switched tracker has been read", async () => {
  let answer!: (list: unknown) => void;
  const list = new Promise((r) => { answer = r; });
  await threeMacs([], undefined, () => list);
  const { resetTracker } = await import("../chat");
  const { agentsPanel } = await import("./agentsPanel");
  const row = () => agentsPanel(local as never).querySelector('[data-cook="ph-1"]');
  resetTracker(local as never);
  expect(row()?.querySelector(".task-gap")?.textContent).toBe("Task not read");
  app.render.mockClear();
  answer({ version: null, beads: [] });
  await vi.waitFor(() => expect(row()?.querySelector(".task-gap")?.textContent).toBe("No task found in this project"));
  expect(app.render).toHaveBeenCalled();
});

it("the open project's own agents sign after their Mac too when it is another Mac", async () => {
  const list = [claimed("yoke-a2", "imac-ph-1")];
  await threeMacs(list, undefined, () => ({ version: null, beads: list }));
  const here = { ...local, kitchen: { host: "imac", name: "yoke" } };
  const office = { ...remote, name: "Office iMac", kitchen: { host: "10.0.0.5", name: "office" } };
  app.state.projects = [here, office];
  app.state.status.set("local", roster("ph-1"));
  const row = (await import("./agentsPanel")).agentsPanel(here as never).querySelector('.remote-cook[data-cook="ph-1"]');
  expect([pillOf(row)[0], row?.querySelector(".task-gap")?.textContent]).toEqual(unsure);
});

it("judges a missing task by the open project's list alone: the other Mac's own may have failed or not exist", async () => {
  const here = [claimed("yoke-a1", "hazel")];
  await threeMacs(here, undefined, () => ({ version: null, beads: here }));
  const { chat } = await import("../chat");
  chat.beadClaims.delete("remote");
  const row = (await import("./agentsPanel")).agentsPanel(local as never).querySelector('[data-cook="ph-1"]');
  expect(row?.querySelector(".task-gap")?.textContent).toBe("No task found in this project");
});

it("takes the task from the other Mac's own list first, whoever else has the agent's name", async () => {
  await threeMacs();
  app.state.status.set("local", roster("ph-1"));
  (await import("../chat")).noteBeads("remote", [claimed("site-1", "ph-1")] as never);
  const row = (await import("./agentsPanel")).agentsPanel(local as never).querySelector('[data-cook="ph-1"]');
  expect([pillOf(row)[0], row?.querySelector(".task-gap")]).toEqual(["task-1", null]);
});

it("a blocked task on the other Mac's own list gives way to one its agent works on from the open board", async () => {
  const at = async (board: object[], own: object[], tickets?: Record<string, string>) => {
    vi.resetModules();
    await threeMacs(board, tickets, () => ({ version: null, beads: board }));
    (await import("../chat")).noteBeads("remote", own as never);
    const row = (await import("./agentsPanel")).agentsPanel(local as never).querySelector('[data-cook="ph-1"]');
    return [pillOf(row)[0], [...(row?.classList ?? [])].find((c) => c.startsWith("mark-"))];
  };
  const stuck = { ...claimed("site-1", "ph-1"), status: "blocked" };
  const going = claimed("yoke-a2", "imac-ph-1");
  expect(await at([going], [stuck]), "claimed on the board").toEqual(["task-a2", "mark-green"]);
  expect(await at([claimed("yoke-a3", "hazel")], [stuck], { t: "yoke-a3: Help out" }), "named by its ticket").toEqual(["task-a3", "mark-green"]);
  expect(await at([], [stuck]), "nothing else").toEqual(["task-1", "mark-amber"]);
  expect(await at([{ ...going, status: "blocked" }], [stuck]), "both blocked").toEqual(["task-1", "mark-amber"]);
  expect(await at([{ ...going, status: "blocked" }], []), "blocked on the board").toEqual(["task-a2", "mark-amber"]);
  expect(await at([going], [stuck], { t: "site-1: Unblock it" }), "its ticket names the blocked one").toEqual(["task-1", "mark-amber"]);
});

it("this Mac's agent in a project that isn't open keeps its own task in the side panel, and never takes a claim signed after a Mac", async () => {
  const here = [claimed("yoke-a1", "ph-1"), claimed("yoke-a2", "site-ph-9")];
  await threeMacs(here, undefined, () => ({ version: null, beads: here }));
  app.state.projects = [local, other, remote];
  app.state.status.set("local", roster("ph-1"));
  app.state.status.set("other", roster("ph-1", "ph-9"));
  const { agents } = await import("../agents");
  agents.briefs.set("other", { tickets: { t: "#2481 merged, so carry on" }, last_reports: {} });
  (await import("../chat")).noteBeads("other", [claimed("site-1", "ph-1")] as never);
  const { openAgentPanel, agentPanel } = await import("./agentPanel");
  const shown = (name: string) => {
    openAgentPanel(other as never, name);
    return agentPanel(local as never)?.querySelector(".agent-panel-work .pill-id")?.textContent;
  };
  expect([shown("ph-1"), shown("ph-9")]).toEqual(["task-1", undefined]);
});

it("an agent is no rival of its own when the open project shares its swarm", async () => {
  const list = [claimed("yoke-a2", "imac-ph-1")];
  await threeMacs(list, undefined, () => ({ version: null, beads: list }));
  const here = { ...local, kitchen: remote.kitchen };
  app.state.projects = [here, remote];
  app.state.status.set("local", roster("ph-1"));
  const row = (await import("./agentsPanel")).agentsPanel(here as never).querySelector('.remote-cook[data-cook="ph-1"]');
  expect([pillOf(row)[0], row?.querySelector(".task-gap")?.textContent]).toEqual(["task-a2", undefined]);
});

it("a working Concierge on another Mac says nothing of tasks", async () => {
  await threeMacs([]);
  app.state.status.set("remote", { kitchen_id: "r", agents: [{ name: "sous", role: "sous", state: "busy", active: "t", backend: "claude" }] });
  const { agentsPanel } = await import("./agentsPanel");
  expect(agentsPanel(local as never).querySelector('[data-cook="sous"] .task-gap')).toBeNull();
});

/** The rows of two other Macs' ph-1, whose own projects list `theirs` (the iMac's, the Mini's), while
 *  the open project lists only its own task: each one's pill, reason for none, and whether it is red. */
async function twoPh1(theirs: [unknown[], unknown[]], change: () => void = () => {}) {
  await threeMacs([claimed("site-1", "hazel")], undefined, () => ({ version: null, beads: [claimed("site-1", "hazel")] }));
  app.state.status.set("mini", roster("ph-1"));
  const { noteBeads } = await import("../chat");
  noteBeads("remote", theirs[0] as never);
  noteBeads("mini", theirs[1] as never);
  change();
  // As the app does with each status it reads.
  const { noteAgents } = await import("../lastAgents");
  for (const [id, st] of app.state.status) noteAgents(id, st as never);
  const el = (await import("./agentsPanel")).agentsPanel(local as never);
  return ["remote", "mini"].map((id) => {
    const row = [...el.querySelectorAll('.remote-cook[data-cook="ph-1"]')][id === "remote" ? 0 : 1];
    return [pillOf(row)[0], row?.querySelector(".task-gap")?.textContent, row?.classList.contains("mark-red")];
  });
}
const waiting = { ...claimed("yoke-a2", "ph-1"), labels: ["size:S", "needs-you"] };

it("two other Macs' agents of one name on one board: neither shows the task claimed under that name, nor its colour", async () => {
  expect(await twoPh1([[waiting], [waiting]])).toEqual([[undefined, "Can't tell which task", false], [undefined, "Can't tell which task", false]]);
});

it("a blocked task claimed under a name two Macs share shows on neither, and leaves a task signed for one Mac on its row", async () => {
  const stuck = { ...claimed("yoke-a2", "ph-1"), status: "blocked" };
  const neither = [undefined, "Can't tell which task", false];
  expect(await twoPh1([[stuck], [stuck]])).toEqual([neither, neither]);
  vi.resetModules();
  const { noteBeads } = await import("../chat");
  const signed = () => noteBeads("local", [claimed("yoke-b1", "imac-ph-1")] as never);
  expect(await twoPh1([[stuck], [stuck]], signed)).toEqual([["task-b1", undefined, false], neither]);
  vi.resetModules();
  expect((await twoPh1([[stuck], []]))[0], "one Mac has it").toEqual(["task-a2", undefined, false]);
});

it("another Mac's agent keeps its bare-named claim when no other swarm that lists the task has the name", async () => {
  const mine = ["task-a2", undefined, true];
  expect((await twoPh1([[waiting], [claimed("yoke-b1", "ph-1")]])), "a list each").toEqual([mine, ["task-b1", undefined, false]]);
  vi.resetModules();
  expect((await twoPh1([[waiting], [waiting]], () => app.state.status.set("mini", roster("101"))))[0], "another name").toEqual(mine);
  vi.resetModules();
  const sameSwarm = { ...mini, kitchen: remote.kitchen };
  expect((await twoPh1([[waiting], [waiting]], () => { app.state.projects = [local, remote, sameSwarm]; }))[0], "one swarm in two projects").toEqual(mine);
});

it("a Mac that can't be reached counts by its agents as last read, and one never read hides no other Mac's tasks", async () => {
  const asleep = () => app.state.status.set("mini", { kind: "unreachable", message: "no route" });
  expect((await twoPh1([[waiting], [waiting]], asleep))[0], "never read").toEqual(["task-a2", undefined, true]);
  vi.resetModules();
  // Read before anyone claimed anything, then lost before the claim arrives.
  await twoPh1([[], []]);
  asleep();
  const { noteBeads } = await import("../chat");
  for (const id of ["remote", "mini"]) noteBeads(id, [waiting] as never);
  const row = (await import("./agentsPanel")).agentsPanel(local as never).querySelector('.remote-cook[data-cook="ph-1"]');
  expect([pillOf(row)[0], row?.querySelector(".task-gap")?.textContent], "had a ph-1").toEqual([undefined, "Can't tell which task"]);
});

it("a project open on another Mac says it on its own agents' rows too", async () => {
  await twoPh1([[waiting], [waiting]]);
  app.state.selected = "remote";
  const row = (await import("./agentsPanel")).agentsPanel(remote as never).querySelector(".agent.busy:not(.remote-cook)");
  expect([pillOf(row)[0], row?.querySelector(".task-gap")?.textContent]).toEqual([undefined, "Can't tell which task"]);
});

it("an agent whose ticket names the task shows it, whoever else has its name", async () => {
  const { agents } = await import("../agents");
  const rows = await twoPh1([[waiting], [waiting]], () => agents.briefs.set("remote", { tickets: { t: "yoke-a2: Build it" }, last_reports: {} }));
  expect(rows).toEqual([["task-a2", undefined, true], [undefined, "Can't tell which task", false]]);
});

it.each([
  ["both Macs have a ph-1", "ph-1", null],
  ["only this one does", "101", "ph-1"],
])("the directory names the claimed task as the agent's only when it is sure: %s", async (_case, onMini, title) => {
  await twoPh1([[waiting], [waiting]], () => app.state.status.set("mini", roster(onMini)));
  app.state.selected = "remote";
  // Titles come from the list as last loaded.
  app.call.mockImplementation(async (cmd: unknown) => cmd === "beads_list" ? { version: null, beads: [waiting] } : null);
  await (await import("../chat")).loadBeadIds("remote");
  const { currentDirectory } = await import("./directoryView");
  expect(currentDirectory().flatMap((p) => p.agents).map((a) => [a.name, a.on])).toEqual([["ph-1", title]]);
});

it("this Mac's agent keeps its claim when another Mac's list and agents have both", async () => {
  await twoPh1([[claimed("site-1", "hazel")], []], () => app.state.status.set("remote", roster("hazel")));
  const el = (await import("./agentsPanel")).agentsPanel(local as never);
  expect([".agent.busy:not(.remote-cook)", ".remote-cook[data-cook=hazel]"].map((s) => pillOf(el.querySelector(s))[0])).toEqual(["task-1", undefined]);
});
