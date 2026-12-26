// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";

const project = { id: "p", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
const task = { id: "demo-1", title: "A task", status: "open", issue_type: "task", assignee: null, labels: [], dependencies: [] };
const app = vi.hoisted(() => ({ state: { joined: { access: "viewer" } } }));
vi.mock("./app", () => app);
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
  await vi.waitFor(() => expect(el.querySelector(".drawer .arci-rows")).not.toBeNull());
  return { el, call, tell, setTask: (over: Record<string, unknown>) => { bead = { ...bead, ...over }; }, start: () => el.querySelector<HTMLButtonElement>("button.start-task")! };
}

it("Start now is greyed while nobody is Responsible, and says to pick someone", async () => {
  const { start, call, tell, el } = await setup();
  expect(start().textContent).toBe("Start now");
  expect(start().disabled).toBe(true);
  expect(start().title).toBe("Pick who is Responsible to start it.");
  expect(el.querySelector(".drawer .start-why")?.textContent).toBe(" Pick who is Responsible to start it.");
  start().click();
  await new Promise((r) => setTimeout(r, 0));
  expect(call.mock.calls.some(([cmd]) => cmd === "bead_write")).toBe(false);
  expect(tell).not.toHaveBeenCalled();
});

it("Start now turns on once someone is Responsible, and moves the task to In progress", async () => {
  const { start, call, tell, el } = await setup({ assignee: "eng1" });
  expect(start().disabled).toBe(false);
  expect(el.querySelector(".drawer .start-why")).toBeNull();
  start().click();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_write", { id: "p", bead: "demo-1", write: { kind: "status", status: "in_progress" } }));
  await vi.waitFor(() => expect(tell).toHaveBeenCalledWith("Moved demo-1 “A task” to In progress on the board. Start it, or have the agent that holds it resume."));
  await vi.waitFor(() => expect(el.querySelector('[data-column="in_progress"] [data-bead="demo-1"]')).not.toBeNull());
  // Started: there is nothing left to start.
  await vi.waitFor(() => expect(start()).toBeNull());
});

it("says why when moving the task fails, and offers Start now again", async () => {
  const { start, el } = await setup({ assignee: "eng1" }, true);
  start().click();
  await vi.waitFor(() => expect(el.querySelector(".board-toast")?.textContent).toBe("Couldn't change task-1: Agent limit reached. Free a slot before starting."));
  await vi.waitFor(() => expect(start().disabled).toBe(false));
  expect(el.querySelector('[data-column="backlog"] [data-bead="demo-1"]')).not.toBeNull();
});

it("greys Start now, then turns it on, as a Responsible is picked on the board", async () => {
  const { start, call, el } = await setup();
  expect(start().disabled).toBe(true);
  const original = call.getMockImplementation()!;
  call.mockImplementation(((cmd: string, args?: Record<string, unknown>) => cmd === "beads_list" ? Promise.resolve([{ ...task, assignee: "eng1" }]) : original(cmd, args)) as never);
  // A poll (every 4 s) brings the new Responsible.
  await vi.waitFor(() => expect(start().disabled).toBe(false), { timeout: 6000 });
  expect(el.querySelector(".drawer .start-why")).toBeNull();
}, 10_000);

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
  const { start, call, tell, el } = await setup({ labels: ["stalled"], assignee: "eng1" });
  start().click();
  await vi.waitFor(() => expect(el.querySelector(".board-toast")?.textContent).toContain("Stalled"));
  expect(el.querySelector(".board-toast")!.textContent).toContain("Can't start task-1:");
  expect(call.mock.calls.some(([cmd]) => cmd === "bead_write")).toBe(false);
  expect(tell).not.toHaveBeenCalled();
});

it.each([{ assignee: "cook", status: "in_progress" }, { assignee: "cook", status: "blocked" }, { assignee: "cook", status: "deferred" }, { issue_type: "epic" }, { status: "closed" }])("does not offer to start a started, held, epic or closed bead: %j", async (over) => {
  const { start } = await setup(over);
  expect(start()).toBeNull();
});

it("explains that only the host can start a shared task", async () => {
  app.state.joined.access = "viewer";
  const { start, el } = await setup({}, false, true);
  expect(start().disabled).toBe(true);
  expect(el.textContent).toContain("Only an Admin can start this task");
});

it.each([null, "eng1"])("an invited Owner starts a shared task through the host (Responsible: %s)", async (assignee) => {
  app.state.joined.access = "owner";
  const { start, call, tell, el } = await setup({ assignee }, false, true);
  await vi.waitFor(() => expect(start()?.disabled).toBe(false));
  start().click();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("guest_start_task", { id: "p", bead: "demo-1" }));
  expect(call.mock.calls.some(([cmd]) => cmd === "bead_write")).toBe(false);
  expect(tell).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(el.textContent).toContain("Asked the Concierge to start task-1"));
  expect(el.querySelector('[data-column="backlog"] [data-bead="demo-1"]')).not.toBeNull();
});

it("keeps an Owner's Start disabled through the reply and until the task starts", async () => {
  app.state.joined.access = "owner";
  const { start, call, el, setTask } = await setup({}, false, true);
  const original = call.getMockImplementation()!;
  let accept!: () => void;
  call.mockImplementation(((cmd: string, args?: Record<string, unknown>) => cmd === "guest_start_task"
    ? new Promise<void>((resolve) => { accept = resolve; }) : original(cmd, args)) as never);
  await vi.waitFor(() => expect(start().disabled).toBe(false));
  start().click();
  await vi.waitFor(() => expect(call.mock.calls.filter(([cmd]) => cmd === "guest_start_task")).toHaveLength(1));
  expect(start().disabled).toBe(true);
  start().click();
  expect(call.mock.calls.filter(([cmd]) => cmd === "guest_start_task")).toHaveLength(1);
  accept();
  await vi.waitFor(() => expect(el.textContent).toContain("Asked the Concierge"));
  expect(start().disabled).toBe(true);
  expect(start().textContent).toBe("Start requested");
  start().click();
  expect(call.mock.calls.filter(([cmd]) => cmd === "guest_start_task")).toHaveLength(1);
  setTask({ status: "in_progress", assignee: "eng1" });
  await vi.waitFor(() => expect(start()).toBeNull(), { timeout: 6000 });
  setTask({ status: "open" });
  await vi.waitFor(() => expect(start()?.disabled).toBe(false), { timeout: 6000 });
}, 20_000);

it.each(["viewer", "collaborator", "lead"])("%s cannot start a shared task", async (access) => {
  app.state.joined.access = access;
  const { start, call } = await setup({}, false, true);
  expect(start().disabled).toBe(true);
  start().click();
  expect(call.mock.calls.some(([cmd]) => cmd === "guest_start_task")).toBe(false);
});
