// @vitest-environment happy-dom
import { onUsed } from "./called";
import { afterEach, expect, it, vi } from "vitest";
import { boardFilters, boardView, openBead, POLL_MS, stopBoard } from "./board";
import { room, beads } from "./boardTestFixtures";
import type { TaskLease } from "./serverProjectLogic";
import { ProjectApi, ServerProject } from "./web/project";
afterEach(() => stopBoard());

/** The Board of a project on the server, with its first task open. */
async function board(write: boolean) {
  const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? beads : cmd === "bead_show" ? { bead: beads[0], comments: [{ author: "Hana", text: "Soon", created_at: null }] } : "Vera");
  const links = { mentions: () => [], show: () => {}, server: () => ({ write, people: ["Hana", "Vera", "drodio"] }), discuss: async () => null, mayDiscuss: () => write };
  const el = boardView(room, call as never, true, async () => true, undefined, links as never);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead(beads[0].id);
  await vi.waitFor(() => expect(el.querySelector(".drawer .card-comment .text")?.textContent).toBe("Soon"));
  return { el, call };
}

it("says who has a task now as they spell their name, and hands it to the name the project has", async () => {
  const { el, call } = await board(true);
  const holder = el.querySelector<HTMLSelectElement>(".drawer .server-task-holder")!;
  holder.value = "drodio";
  holder.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(el.textContent).toMatch(/DROdio has task-/));
  expect(call).toHaveBeenCalledWith("bead_write", { id: room.id, bead: beads[0].id, write: { kind: "assignee", assignee: "drodio" } });
});

it("lets someone who may work add a task, hand it over and write about it", async () => {
  const { el, call } = await board(true);
  const holder = el.querySelector<HTMLSelectElement>(".drawer .server-task-holder")!;
  expect([...holder.options].map((o) => o.value)).toEqual(expect.arrayContaining(["", "Hana", "Vera"]));
  const counted: string[] = [];
  onUsed((f) => counted.push(f));
  holder.value = "Vera";
  holder.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(counted).toEqual(["task_changed"]));
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_write", { id: room.id, bead: beads[0].id, write: { kind: "assignee", assignee: "Vera" } }));
  const bar = boardFilters(room.id)!;
  bar.querySelector<HTMLButtonElement>('[aria-label="New task"].add-item')!.click();
  const title = bar.querySelector<HTMLInputElement>(".new-item-title")!;
  title.value = "Water";
  title.dispatchEvent(new Event("input"));
  bar.querySelector<HTMLFormElement>(".new-item")!.requestSubmit();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_create", { id: room.id, title: "Water", kind: "task" }));
  await vi.waitFor(() => expect(bar.querySelector(".new-item")).toBeNull());
  // The mock answers every write "Vera", so that is the new task's id; go back to the first one.
  await openBead(beads[0].id);
  await vi.waitFor(() => expect(el.querySelector(".drawer .server-task-status")).not.toBeNull());
  const status = el.querySelector<HTMLSelectElement>(".drawer .server-task-status")!;
  status.value = "done";
  status.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_write", { id: room.id, bead: beads[0].id, write: { kind: "status", status: "closed" } }));
  expect(el.querySelector(".drawer .task-compose .vc-text")).not.toBeNull();
  expect(el.textContent).not.toMatch(/Concierge|project owner/);
});

it("gives a viewer the comments and nothing that changes a task or writes about it", async () => {
  const { el } = await board(false);
  expect(boardFilters(room.id)!.querySelector(".filter-btn")).not.toBeNull();
  expect(boardFilters(room.id)!.querySelector(".add-item")).toBeNull();
  expect(el.querySelector(".task-compose, .server-task-status, .server-task-holder, [data-drag], input.task-title")).toBeNull();
});

/** The Board with its first task taken by a Mac, and what each Stop or Allow again answers. */
async function takenBoard(lease: object, answer: (cmd: string) => unknown = () => null) {
  let now: TaskLease | undefined = { agent: "web", owner: "Vera", mine: false, state: "leased", outcome: null, stop: true, allow: false, allowers: ["Vera"], ...lease };
  const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? beads : cmd === "bead_show" ? { bead: beads[0], comments: [] } : answer(cmd));
  const links = { mentions: () => [], show: () => {}, server: () => ({ write: true, people: [], leases: now ? { [beads[0].id]: now } : {} }), discuss: async () => null, mayDiscuss: () => true };
  const draw = () => boardView(room, call as never, true, async () => true, undefined, links as never);
  const el = draw();
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead(beads[0].id);
  await vi.waitFor(() => expect(el.querySelector(".drawer .task-lease")).not.toBeNull());
  const button = () => el.querySelector<HTMLButtonElement>(".drawer .task-lease button");
  return { el, call, button, card: () => el.querySelector(".card .card-lease")?.textContent, set: (over: object | null) => { now = over ? { ...now!, ...over } : undefined; draw(); }, later: (over: object) => { now = { ...now!, ...over }; } };
}
const asked = (call: ReturnType<typeof vi.fn>) => call.mock.calls.filter(([cmd]) => String(cmd).startsWith("server_"));

it.each([[true, ["closed", "open"]], [false, []]])("a drag to Done, and its Undo, for someone who may change a task (%s)", async (write, statuses) => {
  let status = "open";
  const call = vi.fn(async (cmd: string, args?: { write: { status?: string } }) => cmd === "beads_list" ? [{ ...beads[0], status }] : ((status = args!.write.status ?? status), "Vera"));
  const el = boardView(room, call as never, true, async () => true, undefined, { mentions: () => [], show: () => {}, server: () => ({ write, people: [] }) } as never);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  document.body.append(el);
  const ptr = (type: string, x: number) => new PointerEvent(type, { bubbles: true, button: 0, clientX: x });
  el.querySelector(".card")!.dispatchEvent(ptr("pointerdown", 0));
  for (const type of ["pointermove", "pointerup"]) el.querySelector('[data-column="done"]')!.dispatchEvent(ptr(type, 40));
  if (write) {
    await vi.waitFor(() => expect(el.querySelector(".board-toast button")).not.toBeNull());
    el.querySelector<HTMLElement>(".board-toast button")!.click();
    await vi.waitFor(() => expect(el.querySelector(".board-toast")!.textContent).toContain("back to Backlog"));
  }
  expect(call.mock.calls.flatMap(([, a]) => a?.write?.status ?? [])).toEqual(statuses);
  el.remove();
});

it("stops a Mac's work and allows it again, on the card and in the task, as each answer comes", async () => {
  const f = await takenBoard({ takeover: { at: Date.now() - 300_000, from: { agent: "app", owner: "Hana", mine: false } } });
  expect(f.card()).toBe("web on Vera's Mac took this over from app on Hana's Mac 5 min ago.");
  expect(f.button()!.textContent).toBe("Stop");
  f.button()!.focus();
  f.button()!.click(); f.button()!.click();
  expect(asked(f.call)).toEqual([["server_stop_task", { id: room.id, bead: beads[0].id }]]);
  const reads = f.call.mock.calls.filter(([cmd]) => cmd === "bead_show").length, lists = f.call.mock.calls.filter(([cmd]) => cmd === "beads_list").length;
  const mark = () => f.el.querySelector<HTMLElement>(".card .task-id-pill .dot")!.style.background;
  const running = mark();
  f.set({ state: "stopping", stop: false });
  // Who has it is read again at once, not at the next poll, on the open task and the cards.
  expect(f.call.mock.calls.filter(([cmd]) => cmd === "beads_list").length).toBe(lists + 1);
  expect(f.call.mock.calls.filter(([cmd]) => cmd === "bead_show").length).toBe(reads + 1);
  expect(f.card()).toBe("Not stopped yet");
  expect(mark()).not.toBe(running);
  expect(f.el.querySelector(".card .task-id-pill")!.getAttribute("title")).toContain("Not stopped yet");
  expect(f.button()).toBeNull();
  // The keyboard goes to what the press led to, not back to the top of the page.
  expect(document.activeElement).toBe(f.el.querySelector(".drawer .task-lease-lines"));
  expect(document.activeElement!.textContent).toMatch(/Not stopped yet: Vera's Mac hasn't answered/);
  f.set({ state: "stopped", outcome: "cancelled", allow: true });
  expect(f.card()).toBe("Stopped");
  // Not on to Allow again: an Enter still held from Stop would undo it.
  expect(document.activeElement).toBe(f.el.querySelector(".drawer .task-lease-lines"));
  f.button()!.focus();
  await vi.waitFor(() => { f.button()!.click(); expect(asked(f.call).at(-1)![0]).toBe("server_allow_task"); });
  f.set({ state: "board", outcome: "cancelled", allow: false });
  expect(f.el.querySelector(".task-lease, .card-lease")).toBeNull();
  expect(document.activeElement).toBe(f.el.querySelector(".drawer-head .pill-open"));
  f.el.remove();
});

it("says why a Stop didn't go, and that a task had already finished", async () => {
  const f = await takenBoard({}, () => { throw { kind: "project", message: "Yoke couldn't reach the server. Try again." }; });
  f.button()!.click();
  await vi.waitFor(() => expect(f.el.textContent).toMatch(/Couldn't stop .+: Yoke couldn't reach the server\. Try again\./));
  expect(f.button()!.textContent).toBe("Stop");
  f.el.remove(); stopBoard();
  const g = await takenBoard({}, () => { g.set(null); return "already_finished"; });
  g.button()!.click();
  await vi.waitFor(() => expect(g.el.textContent).toMatch(/had already finished\./));
  g.el.remove();
});

it("shows how a Stop stands to someone who may not press anything", async () => {
  const f = await takenBoard({ state: "stopped", outcome: "unconfirmed", stop: false, allowers: ["Hana", "Vera"] });
  expect(f.button()).toBeNull();
  expect(f.el.querySelector(".drawer .task-lease")!.textContent).toBe("Stop unconfirmed: nobody can say whether web's work on this ended.No agent can take it until Hana or Vera allows it again.");
  f.el.remove();
});

it("shows a change in a Mac's work at the next poll when nothing else redrew the Board", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const f = await takenBoard({});
    f.later({ state: "stopping", stop: false });
    expect(f.card()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(POLL_MS + 100);
    expect(f.card()).toBe("Not stopped yet");
    f.el.remove();
  } finally { vi.useRealTimers(); }
});

it("says on an epic's card that its Stop hasn't been answered", async () => {
  const epic = { ...beads[0], id: "demo-epic", issue_type: "epic", status: "in_progress" };
  const lease: TaskLease = { agent: "web", owner: "Vera", mine: false, state: "stopping", outcome: null, stop: false, allow: false, allowers: ["Vera"] };
  const el = boardView(room, (async () => [epic]) as never, true, async () => true, undefined, { mentions: () => [], show: () => {}, server: () => ({ write: true, people: [], leases: { "demo-epic": lease } }) } as never);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".epic-card .card-lease")?.textContent).toBe("Not stopped yet"));
  el.remove();
});

it("doesn't count a stopped task among those an agent may claim", async () => {
  // Its lease ran out before the Stop, so it is back in Backlog, open.
  const f = await takenBoard({ state: "board" });
  const claimable = () => f.el.querySelector(".lane-claimable")!.textContent;
  expect(claimable()).toBe("1 claimable now");
  for (const state of ["stopping", "stopped"]) {
    f.set({ state, outcome: state === "stopped" ? "cancelled" : null });
    expect(claimable()).toBe("0 claimable now");
  }
  f.el.remove();
});

it.each([
  ["Stop, straight to stopped", { stop: true }, "button", { state: "stopped", outcome: "cancelled", stop: false, allow: true }, ".task-lease-lines"],
  ["Stop, when the agent finishes", { stop: true }, "button", null, ".drawer-head .pill-open"],
  ["the words, when they go", { state: "stopping", stop: false }, ".task-lease-lines", null, ".drawer-head .pill-open"],
  ["Allow again, when another agent has it", { state: "stopped", outcome: "cancelled", stop: false, allow: true }, "button", { state: "leased", outcome: null, stop: true, allow: false }, ".task-lease-lines"],
])("keeps the keyboard in the task and off the opposite button: from %s", async (_from, lease, on, next, to) => {
  const f = await takenBoard(lease);
  const at = f.el.querySelector<HTMLElement>(`.drawer .task-lease ${on}`)!;
  expect(at.matches("button, [tabindex]")).toBe(true);
  at.focus();
  f.set(next);
  expect(document.activeElement).toBe(f.el.querySelector(`.drawer ${to}`) ?? f.el.querySelector(to));
  expect(document.activeElement).not.toBe(document.body);
  f.el.remove();
});

it("keeps the keyboard in the task through the redraws that follow", async () => {
  const f = await takenBoard({ stop: true });
  f.button()!.focus();
  // The agent finished: the reads this calls for find the task closed, and draw it again.
  const closed = { ...beads[0], status: "closed" };
  f.call.mockImplementation(async (cmd: string) => cmd === "beads_list" ? [closed] : { bead: closed, comments: [] });
  f.set(null);
  await vi.waitFor(() => expect(f.el.querySelector(".card")!.getAttribute("data-status")).toBe("done"));
  await vi.waitFor(() => expect(f.el.querySelector<HTMLSelectElement>(".drawer .task-status select")!.value).toBe("done"));
  expect(document.activeElement).toBe(f.el.querySelector(".drawer-head .pill-open"));
  f.el.remove();
});

it("keeps server task lease controls working after adding from the filter row", async () => {
  const f = await takenBoard({}, (cmd) => cmd === "bead_create" ? beads[0].id : null);
  const bar = boardFilters(room.id)!;
  bar.querySelector<HTMLButtonElement>('[aria-label="New task"].add-item')!.click();
  const title = bar.querySelector<HTMLInputElement>(".new-item-title")!;
  title.value = "Follow up";
  title.dispatchEvent(new Event("input"));
  bar.querySelector<HTMLFormElement>(".new-item")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => expect(f.call).toHaveBeenCalledWith("bead_create", { id: room.id, title: "Follow up", kind: "task" }));
  await vi.waitFor(() => expect(bar.querySelector(".new-item")).toBeNull());
  await vi.waitFor(() => expect(f.button()?.textContent).toBe("Stop"));
  f.button()!.click();
  await vi.waitFor(() => expect(f.call).toHaveBeenCalledWith("server_stop_task", { id: room.id, bead: beads[0].id }));
});

// Over a stand-in server that, as the real one, refuses a change made from an older copy.
it.each([["in_progress", "in_progress"], ["backlog", "open"], ["done", "closed"]])("the web app takes needs-you off a card moved from Blocked to %s, and Undo of Done puts it back", async (to, status) => {
  const task = { ...beads[0], assignee: "Vera", labels: ["garden", "needs-you"], seq: 2 };
  const fetch = async (_url: string, init: RequestInit) => {
    const { if_seq = task.seq, id: _, ...change } = JSON.parse(String(init.body ?? "{}"));
    if (if_seq !== task.seq) return Response.json({ error: "changed" }, { status: 409 });
    if (init.method === "PATCH") Object.assign(task, change, { seq: task.seq + 1 });
    return Response.json({ seq: task.seq, task, tasks: [{ ...task }], channels: [], members: [], requests: [], leases: [] });
  };
  const env = { token: async () => "t", fetch, socket: () => ({ close: () => {} }), now: () => 0, changed: () => {} } as never;
  const p = new ServerProject(new ProjectApi(env, "https://yoke.is"), { id: "user_v", name: "Vera" }, { project: "p1", name: "Garden", role: "owner", admitted: true, host: "Vera" }, env);
  await p.open();
  // Someone else's label, whose event hasn't come yet.
  Object.assign(task, { labels: [...task.labels, "roses"], seq: 3 });
  const el = document.body.appendChild(boardView(room, (async (cmd: string, a: { bead: string; write: never }) => cmd === "bead_write" ? p.change(a.bead, a.write) : p.beads()) as never, true, async () => true, undefined, { mentions: () => [], show: () => {}, server: () => ({ write: true, people: [] }) } as never));
  await vi.waitFor(() => expect(el.querySelector('[data-column="blocked"] .card')).not.toBeNull());
  const ptr = (type: string, x: number) => new PointerEvent(type, { bubbles: true, button: 0, clientX: x });
  el.querySelector(".card")!.dispatchEvent(ptr("pointerdown", 0));
  for (const type of ["pointermove", "pointerup"]) el.querySelector(`[data-column="${to}"]`)!.dispatchEvent(ptr(type, 40));
  await vi.waitFor(() => expect(el.querySelector(`[data-column="${to}"] .card`)).not.toBeNull());
  expect(task).toMatchObject({ status, labels: ["garden", "roses"] });
  if (to === "done") el.querySelector<HTMLElement>(".board-toast button")!.click();
  if (to === "done") await vi.waitFor(() => expect(task.labels).toEqual(["garden", "roses", "needs-you"]));
  p.stop();
  el.remove();
});
