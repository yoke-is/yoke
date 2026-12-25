// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import { room, beads } from "./boardTestFixtures";
import type { TaskLease } from "./serverProjectLogic";
afterEach(() => stopBoard());

/** The Board of a project on the server, with its first task open. */
async function board(write: boolean) {
  const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? beads : cmd === "bead_show" ? { bead: beads[0], comments: [{ author: "Hana", text: "Soon", created_at: null }] } : "Vera");
  const links = { mentions: () => [], show: () => {}, server: () => ({ write, people: ["Hana", "Vera"] }), discuss: async () => null, mayDiscuss: () => write };
  const el = boardView(room, call as never, true, async () => true, undefined, links as never);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead(beads[0].id);
  await vi.waitFor(() => expect(el.querySelector(".drawer .card-comment .text")?.textContent).toBe("Soon"));
  return { el, call };
}

it("lets someone who may work add a task, hand it over and write about it", async () => {
  const { el, call } = await board(true);
  const holder = el.querySelector<HTMLSelectElement>(".drawer .server-task-holder")!;
  expect([...holder.options].map((o) => o.value)).toEqual(expect.arrayContaining(["", "Hana", "Vera"]));
  holder.value = "Vera";
  holder.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_write", { id: room.id, bead: beads[0].id, write: { kind: "assignee", assignee: "Vera" } }));
  const title = el.querySelector<HTMLInputElement>(".new-task-title")!;
  title.value = "Water";
  title.dispatchEvent(new Event("input"));
  el.querySelector<HTMLFormElement>(".new-task")!.requestSubmit();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_create", { id: room.id, title: "Water" }));
  // The box on screen afterwards, not the one pressed, is empty and ready for the next.
  await vi.waitFor(() => expect(el.querySelector<HTMLButtonElement>(".new-task-add")!.disabled).toBe(false));
  expect(el.querySelector<HTMLInputElement>(".new-task-title")!.value).toBe("");
  const status = el.querySelector<HTMLSelectElement>(".drawer .server-task-status")!;
  status.value = "done";
  status.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_write", { id: room.id, bead: beads[0].id, write: { kind: "status", status: "closed" } }));
  expect(el.querySelector(".drawer .task-compose .vc-text")).not.toBeNull();
  expect(el.textContent).not.toMatch(/Concierge|project owner/);
});

it("gives a viewer the comments and nothing that changes a task or writes about it", async () => {
  const { el } = await board(false);
  expect(el.querySelector(".new-task, .task-compose, .server-task-status, .server-task-holder, [data-drag], input.task-title")).toBeNull();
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
  return { el, call, button, card: () => el.querySelector(".card .card-lease")?.textContent, set: (over: object | null) => { now = over ? { ...now!, ...over } : undefined; draw(); } };
}
const asked = (call: ReturnType<typeof vi.fn>) => call.mock.calls.filter(([cmd]) => String(cmd).startsWith("server_"));

it("stops a Mac's work and allows it again, on the card and in the task, as each answer comes", async () => {
  const f = await takenBoard({ takeover: { at: Date.now() - 300_000, from: { agent: "app", owner: "Hana", mine: false } } });
  expect(f.card()).toBe("web on Vera's Mac took this over from app on Hana's Mac 5 min ago.");
  expect(f.button()!.textContent).toBe("Stop");
  f.button()!.focus();
  f.button()!.click(); f.button()!.click();
  expect(asked(f.call)).toEqual([["server_stop_task", { id: room.id, bead: beads[0].id }]]);
  const reads = f.call.mock.calls.filter(([cmd]) => cmd === "bead_show").length;
  const mark = () => f.el.querySelector<HTMLElement>(".card .task-id-pill .dot")!.style.background;
  const running = mark();
  f.set({ state: "stopping", stop: false });
  // Who has it is read again at once, not at the next poll.
  expect(f.call.mock.calls.filter(([cmd]) => cmd === "bead_show").length).toBe(reads + 1);
  expect(f.card()).toBe("Not stopped yet");
  expect(mark()).not.toBe(running);
  expect(f.el.querySelector(".card .task-id-pill")!.getAttribute("title")).toContain("Not stopped yet");
  expect(f.button()).toBeNull();
  // The keyboard goes to what the press led to, not back to the top of the page.
  expect(document.activeElement?.textContent).toMatch(/Not stopped yet: Vera's Mac hasn't answered/);
  f.set({ state: "stopped", outcome: "cancelled", allow: true });
  expect(f.card()).toBe("Stopped");
  expect(document.activeElement).toBe(f.button());
  await vi.waitFor(() => { f.button()!.click(); expect(asked(f.call).at(-1)![0]).toBe("server_allow_task"); });
  f.set({ state: "board", outcome: "cancelled", allow: false });
  expect(f.el.querySelector(".task-lease, .card-lease")).toBeNull();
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
