// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";

// The people read waits for this module; answer at once so only the held read decides timing.
vi.mock("./app", () => ({ state: { relayUp: false } }));

const project = { id: "p", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
const task = { id: "demo-1", title: "A task", status: "open", issue_type: "task", assignee: null, labels: [], dependencies: [] };
afterEach(() => { stopBoard(); document.body.replaceChildren(); });

function later<T>() {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { settle = resolve; });
  return { promise, settle };
}

// A macrotask: every pending microtask, the mocked import included, has run by then.
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

// A board torn down while a card's reads are in flight must not draw when they answer: after a
// test's environment is gone, that draw throws 'HTMLElement is not defined'.
it.each([
  ["host_name", "Late Host", "Late Host"],
  ["bead_show", { bead: { ...task, description: "Described late" }, comments: [] }, "Described late"],
] as const)("does not draw after it stops when %s answers late", async (slow, answer, shown) => {
  const held = later<unknown>();
  const call = vi.fn(async (cmd: string) => {
    if (cmd === slow) return held.promise;
    if (cmd === "beads_list") return [task];
    if (cmd === "bead_show") return { bead: task, comments: [] };
    if (cmd === "host_name") return "Host";
    return null;
  });
  const el = boardView(project as never, call as never, false, vi.fn(async () => true));
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  openBead("demo-1");
  await vi.waitFor(() => expect(call.mock.calls.some(([cmd]) => cmd === slow)).toBe(true));
  await settled();
  stopBoard();
  held.settle(answer);
  await settled();
  // A draw would show the late answer.
  expect(el.textContent).not.toContain(shown);
});
