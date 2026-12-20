// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";

const project = { id: "p", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
const task = { id: "demo-1", title: "A task", status: "open", issue_type: "task", assignee: null, labels: [], dependencies: [] };
afterEach(() => { stopBoard(); document.body.replaceChildren(); });
async function setup(over = {}, fail = false, guest = false) {
  let bead = { ...task, ...over };
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "beads_list") return [bead];
    if (cmd === "bead_show") return { bead, comments: [] };
    if (cmd === "bead_write") {
      if (fail) throw { kind: "limit", message: "Agent limit reached. Free a slot before starting." };
      const write = args!.write as { kind: string; status: string };
      if (write.kind === "status") bead = { ...bead, status: write.status };
      return "me";
    }
    return null;
  });
  const tell = vi.fn(async () => true);
  const el = boardView(project as never, call as never, guest, tell);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card, .epic")).not.toBeNull());
  await openBead("demo-1");
  await vi.waitFor(() => expect(el.querySelector(".drawer dl")).not.toBeNull());
  return { el, call, tell, start: () => el.querySelector<HTMLButtonElement>("button.start-task")! };
}

it("Start now asks the Concierge to assign an agent and leaves the task in Backlog", async () => {
  const { start, call, tell, el } = await setup();
  expect(start()?.textContent).toBe("Start now");
  start().click();
  await vi.waitFor(() => expect(tell).toHaveBeenCalledWith(expect.stringContaining("assign an agent to it")));
  expect(call.mock.calls.some(([cmd]) => cmd === "bead_write")).toBe(false);
  await vi.waitFor(() => expect(el.textContent).toContain("Asked the Concierge to assign an agent"));
  expect(start()).toBeNull();
  expect(el.querySelector('[data-column="backlog"] [data-bead="demo-1"]')).not.toBeNull();
});

it("asks once, and the task moves to In progress when someone has it", async () => {
  const { start, call, tell, el } = await setup();
  const original = call.getMockImplementation()!;
  let held = false;
  call.mockImplementation(((cmd: string, args?: Record<string, unknown>) => cmd === "beads_list" ? Promise.resolve([{ ...task, ...(held ? { assignee: "eng1", status: "in_progress" } : {}) }]) : original(cmd, args)) as never);
  start().click();
  await vi.waitFor(() => expect(tell).toHaveBeenCalledTimes(1));
  expect(start()).toBeNull();
  held = true;
  await vi.waitFor(() => expect(el.querySelector('[data-column="in_progress"] [data-bead="demo-1"]')).not.toBeNull(), { timeout: 6000 });
  expect(tell).toHaveBeenCalledTimes(1);
});

it("refuses a drag to In progress while nobody is Responsible, without writing or telling", async () => {
  const { el, call, tell } = await setup();
  const card = el.querySelector<HTMLElement>('[data-bead="demo-1"]')!;
  const lane = el.querySelector<HTMLElement>('[data-column="in_progress"]')!;
  const pointer = (type: string, x: number) => new PointerEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 10 });
  card.dispatchEvent(pointer("pointerdown", 0)); lane.dispatchEvent(pointer("pointermove", 40)); lane.dispatchEvent(pointer("pointerup", 40));
  await vi.waitFor(() => expect(el.querySelector(".board-toast")?.textContent).toContain("Nobody is Responsible"));
  // Named by kind, as the card is, never by its raw bd id.
  expect(el.querySelector(".board-toast")!.textContent).toContain("Can't move task-1 to In progress");
  expect(call.mock.calls.some(([cmd]) => cmd === "bead_write")).toBe(false);
  expect(tell).not.toHaveBeenCalled();
  expect(el.querySelector('[data-column="in_progress"] [data-bead="demo-1"]')).toBeNull();
  // The drag swallows the click it ends in until the next tick; let that pass before the next test.
  await new Promise((r) => setTimeout(r, 0));
});

it("says why a blocked task cannot start, without writing or sending a ticket", async () => {
  const { start, call, tell, el } = await setup({ labels: ["stalled"] });
  start().click();
  await vi.waitFor(() => expect(el.querySelector(".board-toast")?.textContent).toContain("Stalled"));
  expect(el.querySelector(".board-toast")!.textContent).toContain("Can't start task-1:");
  expect(call.mock.calls.some(([cmd]) => cmd === "bead_write")).toBe(false);
  expect(tell).not.toHaveBeenCalled();
});

it("says so and offers Start now again when the Concierge can't be told", async () => {
  const { start, tell, el } = await setup();
  tell.mockResolvedValue(false as never);
  start().click();
  await vi.waitFor(() => expect(el.querySelector(".board-toast")?.textContent).toContain("Couldn't ask the Concierge"));
  await vi.waitFor(() => expect(start().disabled).toBe(false));
});

it.each([{ assignee: "cook" }, { issue_type: "epic" }, { status: "closed" }])("does not offer to start an assigned, epic or closed bead: %j", async (over) => {
  const { start } = await setup(over);
  expect(start()).toBeNull();
});

it("explains that only the host can start a shared task", async () => {
  const { start, el } = await setup({}, false, true);
  expect(start().disabled).toBe(true);
  expect(el.textContent).toContain("Only the project owner can start this task");
});

it("stays asked when bd marks the task in progress with still nobody on it", async () => {
  const { start, call, tell, el } = await setup();
  const original = call.getMockImplementation()!;
  let marked = false;
  call.mockImplementation(((cmd: string, args?: Record<string, unknown>) => cmd === "beads_list" ? Promise.resolve([{ ...task, ...(marked ? { status: "in_progress" } : {}) }]) : original(cmd, args)) as never);
  start().click();
  await vi.waitFor(() => expect(tell).toHaveBeenCalledTimes(1));
  const polls = () => call.mock.calls.filter(([cmd]) => cmd === "beads_list").length;
  const before = polls();
  marked = true;
  // A poll (every 4 s) brings the in-progress status with nobody assigned.
  await vi.waitFor(() => expect(polls()).toBeGreaterThan(before), { timeout: 6000 });
  await new Promise((r) => setTimeout(r, 0));
  expect(el.textContent).toContain("Asked the Concierge to assign an agent");
  expect(start()).toBeNull();
  // Asking again stays one press away.
  el.querySelector<HTMLButtonElement>(".drawer button.ask-again")!.click();
  await vi.waitFor(() => expect(tell).toHaveBeenCalledTimes(2));
}, 10_000);
