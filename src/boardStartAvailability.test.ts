// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";

const project = { id: "p", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
const task = { id: "demo-1", title: "A task", status: "open", issue_type: "task", assignee: null, labels: [], dependencies: [] };
afterEach(() => { stopBoard(); document.body.replaceChildren(); });

async function setup(over = {}, working = false) {
  const bead = { ...task, ...over };
  let why: string | null = "All agents are busy right now. The Concierge can queue the start request.";
  const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? [bead] : cmd === "bead_show" ? { bead, comments: [] } : null);
  const reason = () => why;
  const draw = () => boardView(project as never, call as never, false, undefined, undefined, undefined, () => working ? new Map([["demo-1", [{ agent: "worker", owner: null }]]]) : new Map(), reason);
  const el = draw();
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card, .epic")).not.toBeNull());
  await openBead("demo-1");
  await vi.waitFor(() => expect(el.querySelector(".drawer dl")).not.toBeNull());
  return { el, draw, setReason: (value: string | null) => { why = value; } };
}

it("explains current agent availability beside an unassigned task's start control", async () => {
  const { el } = await setup();
  const assignee = [...el.querySelectorAll("dt")].find((dt) => dt.textContent === "Assignee")!.nextElementSibling!;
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

it("does not imply an agent is missing when a worker is already on the unassigned task", async () => {
  const { el } = await setup({ status: "in_progress" }, true);
  expect(el.querySelector(".drawer .worker")?.textContent).toContain("worker");
  expect(el.querySelector(".start-availability")).toBeNull();
});
