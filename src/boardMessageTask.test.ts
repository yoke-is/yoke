// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { addMessageTask, boardView, dropMessageTask, stopBoard } from "./board";
import { hostProject, hostTask } from "./boardTestFixtures";
import type { Column } from "./boardLogic";
afterEach(() => { stopBoard(); document.body.replaceChildren(); });

const task = { title: "Water", words: "> Water", message: "m1#0" };

/** A message dropped on column `to` of the Board, and what the Board asked for. */
async function drop(to: Column, make: () => unknown = () => "p-9", write: () => unknown = () => "Me") {
  const beads: Record<string, unknown>[] = [];
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "beads_list") return [...beads];
    if (cmd === "task_from_message") {
      const id = await make();
      beads.push({ ...hostTask, id, title: args!.title });
      return id;
    }
    if (cmd === "bead_show") return { bead: beads.find((b) => b.id === args!.bead), comments: [] };
    return cmd === "bead_write" ? write() : null;
  });
  const el = boardView(hostProject, call as never, false, async () => true);
  document.body.append(el);
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("beads_list", expect.anything()));
  dropMessageTask(hostProject.id, task, to);
  return { el, call, beads, adds: () => call.mock.calls.filter(([c]) => c === "task_from_message").length, writes: () => call.mock.calls.filter(([c]) => c === "bead_write").map(([, a]) => a!.write) };
}

it("adds the task to Backlog", async () => {
  const { el, call, writes } = await drop("backlog");
  await vi.waitFor(() => expect(el.textContent).toContain("Added task-9 to Backlog."));
  expect(call).toHaveBeenCalledWith("task_from_message", { id: hostProject.id, ...task });
  expect(el.querySelector(".lane-backlog .card")!.textContent).toContain("Water");
  expect(writes()).toEqual([]);
});

it("keeps it in Backlog when dropped on In progress, and says what it needs first", async () => {
  const { el, writes } = await drop("in_progress");
  await vi.waitFor(() => expect(el.textContent).toMatch(/Added task-9 to Backlog\. .*Responsible/));
  expect(writes()).toEqual([]);
});

it("asks why when dropped on Blocked", async () => {
  const { el, writes } = await drop("blocked");
  await vi.waitFor(() => expect(el.querySelector(".board-prompt input")).not.toBeNull());
  expect(writes()).toEqual([]);
});

it("moves it on when dropped on Done", async () => {
  const { writes } = await drop("done");
  await vi.waitFor(() => expect(writes()).toContainEqual({ kind: "status", status: "closed" }));
});

it("says why no task was added", async () => {
  const { el } = await drop("backlog", () => { throw { kind: "refused", message: "Only you see this message." }; });
  await vi.waitFor(() => expect(el.textContent).toContain("Couldn't add the task: Only you see this message."));
});

it("doesn't call a task that may have been added a failure, and reads the tasks again", async () => {
  const { el, call } = await drop("backlog", () => { throw { kind: "unconfirmed", message: "not confirmed: timed out" }; });
  await vi.waitFor(() => expect(el.textContent).toContain("Yoke can't tell whether the task was added. Look in Backlog before you try again."));
  expect(call.mock.calls.filter(([c]) => c === "beads_list").length).toBeGreaterThan(1);
});

const undo = () => document.querySelector<HTMLButtonElement>(".board-toast button, .toast button")!.click();
const closed = { kind: "status", status: "closed" };

it("closes the new task on Undo, and the question a drop on Blocked asked", async () => {
  const { el, writes } = await drop("blocked");
  await vi.waitFor(() => expect(el.querySelector(".board-prompt")).not.toBeNull());
  undo();
  await vi.waitFor(() => expect(el.textContent).toContain("Closed task-9."));
  expect(writes()).toEqual([closed]);
  expect(el.querySelector(".board-prompt")).toBeNull();
});

it.each([
  ["someone has taken it", { assignee: "Ana" }, "Didn't close task-9: Ana has taken it."],
  ["it is closed already", { assignee: "Ana", status: "closed" }, "task-9 was already closed."],
])("changes nothing on Undo once %s, and says so", async (_, since, says) => {
  const { el, beads, writes } = await drop("backlog");
  await vi.waitFor(() => expect(el.textContent).toContain("Added task-9"));
  Object.assign(beads[0], since);
  undo();
  await vi.waitFor(() => expect(el.querySelector(".board-toast")?.textContent).toBe(says));
  expect(writes()).toEqual([]);
});

it.each([["fails", "on"], ["never answers", "off"]] as const)("leaves the task open when the read before an Undo %s, %s the Board, and offers Undo again", async (how, where) => {
  const { call, beads, writes } = await drop("backlog");
  if (where === "off") stopBoard();
  const says = (words: string) => vi.waitFor(() => expect(document.querySelector(".board-toast, .toast")?.textContent).toBe(words));
  await says("Added task-9 to Backlog.Undo");
  beads[0].assignee = "Ana";
  const answer = call.getMockImplementation()!;
  call.mockImplementation(async (cmd, args) => (cmd !== "bead_show" ? answer(cmd, args) : how === "fails" ? Promise.reject(new Error("bd is busy")) : new Promise(() => {})));
  vi.useFakeTimers();
  try {
    undo();
    await vi.advanceTimersByTimeAsync(how === "fails" ? 0 : 20_000);
  } finally {
    vi.useRealTimers();
  }
  await says("Couldn't check whether someone has taken task-9, so it was left open.Undo");
  call.mockImplementation(answer);
  undo();
  await says("Didn't close task-9: Ana has taken it.");
  expect(writes()).toEqual([]);
});

it("says the task stayed in Backlog when it couldn't go on to Done, and why Undo couldn't close it", async () => {
  const { el } = await drop("done", undefined, () => { throw { kind: "refused", message: "Viewers can't change this project's tasks." }; });
  const why = "Couldn't change task-9: Viewers can't change this project's tasks.";
  await vi.waitFor(() => expect(el.querySelector(".board-toast")?.textContent).toBe(`Added task-9 to Backlog. ${why}Undo`));
  undo();
  await vi.waitFor(() => expect(el.querySelector(".board-toast")?.textContent).toBe(why));
});

it.each([["done", " It wasn't moved to Done."], ["blocked", " It wasn't moved to Blocked."], ["backlog", ""]] as const)("tells someone who left the Board before a drop on %s was added, with Undo", async (to, rest) => {
  let made!: (id: string) => void;
  const { writes } = await drop(to, () => new Promise((yes) => (made = yes)));
  stopBoard();
  made("p-9");
  await vi.waitFor(() => expect(document.querySelector(".toast")?.textContent).toBe(`Added task-9 to Backlog.${rest}Undo`));
  undo();
  await vi.waitFor(() => expect(document.querySelector(".toast")?.textContent).toBe("Closed task-9."));
  expect(writes()).toEqual([closed]);
});

it("adds one task while asked again, from the Board or the message's menu, and a retry after a failure adds it, with Undo", async () => {
  let fail!: (e: unknown) => void;
  let make: () => unknown = () => new Promise((_, no) => (fail = no));
  const { call, adds, writes } = await drop("backlog", () => make());
  dropMessageTask(hostProject.id, task, "done");
  await addMessageTask(hostProject, call as never, task);
  expect(adds()).toBe(1);
  stopBoard();
  fail({ kind: "refused", message: "No." });
  await vi.waitFor(() => expect(document.querySelector(".toast")?.textContent).toBe("Couldn't add the task: No."));
  make = () => "p-9";
  await addMessageTask(hostProject, call as never, task);
  expect(document.querySelector(".toast")?.textContent).toBe("Added task-9 to Backlog.Undo");
  undo();
  await vi.waitFor(() => expect(writes()).toEqual([closed]));
});

it("leaves another project's Board alone", async () => {
  const { call } = await drop("backlog");
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("task_from_message", expect.anything()));
  call.mockClear();
  dropMessageTask("other", task, "backlog");
  expect(call).not.toHaveBeenCalledWith("task_from_message", expect.anything());
});
