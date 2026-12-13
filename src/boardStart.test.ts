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

it("starts an unassigned task using the same status, comment and Concierge ticket as a drag", async () => {
  const { start, call, tell, el } = await setup();
  expect(start()?.textContent).toBe("Start now");
  start().click();
  await vi.waitFor(() => expect(tell).toHaveBeenCalledWith(expect.stringContaining("Start it, or have the agent that holds it resume.")));
  expect(call).toHaveBeenCalledWith("bead_write", { id: "p", bead: "demo-1", write: { kind: "status", status: "in_progress" } });
  expect(call).toHaveBeenCalledWith("bead_write", { id: "p", bead: "demo-1", write: { kind: "comment", text: "Moved to In progress by me" } });
  await vi.waitFor(() => expect(el.textContent).toContain("Waiting for an agent assignment"));
});

it("keeps Start now disabled until the move's refreshed status arrives", async () => {
  const { start, call, tell } = await setup();
  const original = call.getMockImplementation()!;
  let release: (v: unknown) => void = () => {};
  const poll = new Promise((r) => { release = r; });
  call.mockImplementation(((cmd: string, args?: Record<string, unknown>) => cmd === "beads_list" ? poll : original(cmd, args)) as never);
  start().click();
  await vi.waitFor(() => expect(tell).toHaveBeenCalledTimes(1));
  await new Promise((r) => setTimeout(r, 0));
  expect(start().disabled).toBe(true);
  start().click();
  expect(tell).toHaveBeenCalledTimes(1);
  release([{ ...task, status: "in_progress" }]);
  await vi.waitFor(() => expect(start()).toBeNull());
});

it("does not re-enable a confirmed start when a refresh still reports the old status", async () => {
  const { start, call, tell } = await setup();
  const original = call.getMockImplementation()!;
  call.mockImplementation(((cmd: string, args?: Record<string, unknown>) => cmd === "beads_list" ? Promise.resolve([task]) : original(cmd, args)) as never);
  start().click();
  await vi.waitFor(() => expect(tell).toHaveBeenCalledTimes(1));
  await new Promise((r) => setTimeout(r, 0));
  expect(start().disabled).toBe(true);
  start().click();
  expect(tell).toHaveBeenCalledTimes(1);
});

it("says why a blocked task cannot start, without writing or sending a ticket", async () => {
  const { start, call, tell, el } = await setup({ labels: ["stalled"] });
  start().click();
  await vi.waitFor(() => expect(el.querySelector(".board-toast")?.textContent).toContain("Stalled"));
  expect(call.mock.calls.some(([cmd]) => cmd === "bead_write")).toBe(false);
  expect(tell).not.toHaveBeenCalled();
});

it("shows a refused write's explanation and allows retry", async () => {
  const { start, el } = await setup({}, true);
  start().click();
  await vi.waitFor(() => expect(el.querySelector(".board-toast")?.textContent).toContain("Agent limit reached"));
  await vi.waitFor(() => expect(start().disabled).toBe(false));
});

it.each([{ assignee: "cook" }, { issue_type: "epic" }, { status: "closed" }])("does not offer to start an assigned, epic or closed bead: %j", async (over) => {
  const { start } = await setup(over);
  expect(start()).toBeNull();
});

it("explains that only the host can start a shared task", async () => {
  const { start, el } = await setup({}, false, true);
  expect(start().disabled).toBe(true);
  expect(el.textContent).toContain("Only the host can start this task");
});
