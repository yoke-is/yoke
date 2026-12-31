// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  call: vi.fn(async () => null), render: vi.fn(), select: vi.fn(), setView: vi.fn(), setMode: vi.fn(), showNotice: vi.fn(), refreshProject: vi.fn(), statusWriter: vi.fn(), forgetMac: vi.fn(),
  state: { role: "host", selected: "p", projects: [] as unknown[], status: new Map<string, unknown>(), mode: { kind: "view" }, view: "board", joined: [] as unknown[] },
}));
const live = vi.hoisted(() => ({ openLive: vi.fn() }));
vi.mock("../app", () => app);
vi.mock("./liveView", async (real) => ({ ...(await real<object>()), ...live }));
import { noteBeads } from "../chat";
import { openBead } from "../board";
import { taskDetailsView } from "./boardView";
import { taskSession } from "./taskSession";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const imac = { id: "r", name: "Pool House", folder: "/Users/me/Plow/agents/pool", kitchen: { host: "imac", name: "pool" } };
const agent = (name: string) => ({ name, role: "eng", state: "idle", active: null });
const bead = (id: string, status: string, assignee: string | null) => ({ id, status, assignee, title: id, description: "", issue_type: "task", priority: 2, labels: [], parent: null, dependencies: [], updated_at: null });
const card = (b: ReturnType<typeof bead>) => { noteBeads("p", [b] as never); return taskSession(p as never, b as never); };
const press = (el: HTMLElement) => { expect(el.querySelectorAll("button")).toHaveLength(1); el.querySelector("button")!.click(); return el.textContent; };

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(app.state, { projects: [p, imac], joined: [], status: new Map([["p", { agents: [agent("eng"), agent("ops")] }], ["r", { agents: [agent("eng"), agent("qa")] }]]) });
});

it("opens the session of the agent working on the task now", () => {
  app.state.status.set("p", { agents: [agent("eng"), { ...agent("ops"), task: "yoke-1" }] });
  expect(press(card(bead("yoke-1", "in_progress", "DROdio")))).toBe("Open ops's session");
  expect([app.setView.mock.calls, live.openLive.mock.calls]).toEqual([[["chat"]], [[p, "ops"]]]);
});
it("opens a finished task's agent's session, not another Mac's of that name", () => {
  expect(press(card(bead("yoke-1", "closed", "Eng")))).toBe("Open eng's session");
  expect(live.openLive).toHaveBeenCalledWith(p, "eng");
});
it.each(["in_progress", "closed"])("opens another Mac's agent's session (%s)", (status) => {
  expect(press(card(bead("yoke-1", status, "imac-qa")))).toBe("Open qa's session on Pool House");
  expect(live.openLive).toHaveBeenCalledWith(imac, "qa");
});
it("says why there is no session", () => {
  const why = (who: string | null) => { const el = card(bead("yoke-1", "closed", who)); expect(el.querySelector("button")).toBeNull(); return el.textContent; };
  // A removed agent, a person and nobody: one line that is true of each and names no one.
  for (const who of ["gone", "Dana Lee", null]) expect(why(who)).toBe("No agent that's here now is recorded on this task.");
  app.state.status.delete("r");
  expect(why("gone")).toContain("No agent that's here now");
  expect(why("iMac-qa")).toContain("can't read the agents right now");
  app.state.status.set("p", "loading");
  expect(why("eng")).toContain("can't read the agents right now");
});
it.each([[{}, "Only Dana can open an agent's session."], [{ server: { people: [] } }, "An agent's session opens only on the Mac it runs on."]])("gives an invited person no session, and names no agent", (extra, says) => {
  app.state.joined = [{ room: "p", host: { name: "Dana" }, access: "owner", admitted: true, ...extra }];
  for (const who of ["eng", "gone", null]) expect(card(bead("yoke-1", "in_progress", who)).outerHTML).toBe(`<p class="task-session muted">${says}</p>`);
});
it("shows on a task's card, not an epic's, and follows its agent", async () => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  const list = [bead("yoke-1", "closed", "eng"), { ...bead("yoke-2", "open", null), issue_type: "epic" }];
  app.call.mockImplementation((async (cmd: string, args: { bead: string }) => cmd === "beads_list" ? list : cmd === "bead_show" ? { bead: list.find((b) => b.id === args.bead), comments: [] } : null) as never);
  const draw = () => taskDetailsView(p as never, () => {}, () => {});
  document.body.append(draw());
  const line = () => document.querySelector(".drawer .task-session")?.textContent;
  openBead("yoke-1");
  await vi.waitFor(() => expect(line()).toBe("Open eng's session"));
  // Another idle agent: nothing else on the card changes with it.
  app.state.status.set("p", { agents: [agent("new")] });
  draw();
  expect(line()).toBe("No agent that's here now is recorded on this task.");
  openBead("yoke-2");
  await vi.waitFor(() => expect(document.querySelector('.drawer[data-card="yoke-2"] .task-labels')).not.toBeNull());
  expect(line()).toBeUndefined();
});
