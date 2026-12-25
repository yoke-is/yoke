// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";

const project = { id: "p", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
const task = { id: "demo-1", title: "A task", status: "open", issue_type: "task", assignee: null, labels: [], dependencies: [] };
afterEach(() => { stopBoard(); document.body.replaceChildren(); });

async function setup(over = {}, working = false) {
  let bead = { ...task, ...over };
  let why: string | null = "All agents are busy right now. The Concierge can queue the start request.";
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "beads_list") return [bead];
    if (cmd === "bead_show") return { bead, comments: [] };
    if (cmd === "bead_write") {
      const write = args!.write as { kind: string; status: string };
      if (write.kind === "status") bead = { ...bead, status: write.status };
      return "me";
    }
    return null;
  });
  const tell = vi.fn(async () => true);
  const reason = () => why;
  const draw = () => boardView(project as never, call as never, false, tell, undefined, undefined, () => working ? new Map([["demo-1", [{ agent: "worker", owner: null }]]]) : new Map(), reason);
  const el = draw();
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card, .epic")).not.toBeNull());
  await openBead("demo-1");
  await vi.waitFor(() => expect(el.querySelector(".drawer .arci-rows")).not.toBeNull());
  return { el, draw, tell, setReason: (value: string | null) => { why = value; } };
}

it("explains current agent availability beside an unassigned task's start control", async () => {
  const { el } = await setup();
  const assignee = el.querySelector(".task-assignee")!;
  expect(assignee.querySelector(".start-availability")?.textContent).toContain("All agents are busy");
});

it("updates when only agent availability changes and clears the explanation when someone becomes free", async () => {
  const { el, draw, setReason } = await setup();
  setReason("All agents are blocked right now.");
  draw();
  expect(el.querySelector(".start-availability")?.textContent).toContain("All agents are blocked");
  setReason(null);
  draw();
  expect(el.querySelector(".start-availability")).toBeNull();
});

it.each([{ assignee: "cook" }, { issue_type: "epic" }, { status: "closed" }])("does not show a scheduling explanation where no start is needed: %j", async (over) => {
  const { el } = await setup(over);
  expect(el.querySelector(".start-availability")).toBeNull();
});

it.each(["open", "in_progress"])("does not imply an agent is missing when a worker is already on the unassigned %s task", async (status) => {
  const { el } = await setup({ status }, true);
  expect(el.querySelector(".drawer .task-agent")?.textContent).toContain("worker");
  expect(el.querySelector(".start-availability")).toBeNull();
  expect(el.querySelector(".drawer")?.textContent).not.toContain("Waiting for an agent assignment");
  expect(el.querySelector(".start-task")).toBeNull();
});

it("keeps the availability note beside the greyed Start now of a task nobody holds", async () => {
  const { el, tell } = await setup();
  const start = el.querySelector<HTMLButtonElement>(".start-task")!;
  expect(start.textContent).toBe("Start now");
  expect(start.disabled).toBe(true);
  expect(el.querySelector(".start-availability")?.textContent).toContain("All agents are busy");
  expect(tell).not.toHaveBeenCalled();
});

it("still says why the task can't start while ARCI is folded, and says nothing once someone has it", async () => {
  const { el } = await setup();
  el.querySelector<HTMLElement>(".arci-toggle")!.click();
  expect(el.querySelector(".arci-row")).toBeNull();
  expect(el.querySelector(".start-availability")?.textContent).toBe("Pick who is Responsible to start it. All agents are busy right now. The Concierge can queue the start request.");
  stopBoard();
  document.body.replaceChildren();
  const held = await setup({ assignee: "cook" });
  held.el.querySelector<HTMLElement>(".arci-toggle")!.click();
  expect(held.el.querySelector(".start-availability")).toBeNull();
});
