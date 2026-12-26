// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, dropMessageTask, stopBoard } from "./board";
import { hostProject, hostTask } from "./boardTestFixtures";
import type { Column } from "./boardLogic";
afterEach(() => { stopBoard(); document.body.replaceChildren(); });

const task = { title: "Water", words: "> Water", message: "m1#0" };

/** A message dropped on column `to` of the Board, and what the Board asked for. */
async function drop(to: Column, make: () => unknown = () => "p-9") {
  const beads: Record<string, unknown>[] = [];
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "beads_list") return [...beads];
    if (cmd === "task_from_message") {
      const id = make();
      beads.push({ ...hostTask, id, title: args!.title });
      return id;
    }
    return cmd === "bead_write" ? "Me" : null;
  });
  const el = boardView(hostProject, call as never, false, async () => true);
  document.body.append(el);
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("beads_list", expect.anything()));
  dropMessageTask(hostProject.id, task, to);
  return { el, call, writes: () => call.mock.calls.filter(([c]) => c === "bead_write").map(([, a]) => a!.write) };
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

it("leaves another project's Board alone", async () => {
  const { call } = await drop("backlog");
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("task_from_message", expect.anything()));
  call.mockClear();
  dropMessageTask("other", task, "backlog");
  expect(call).not.toHaveBeenCalledWith("task_from_message", expect.anything());
});
