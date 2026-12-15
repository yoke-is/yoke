// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import { keepingScroll } from "./scroll";

// Counts renders: a board draws through keepingScroll.
vi.mock("./scroll", async (original) => {
  const real = await original<typeof import("./scroll")>();
  return { ...real, keepingScroll: vi.fn(real.keepingScroll) };
});

const project = { id: "p", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
const task = { id: "demo-1", title: "A task", status: "open", issue_type: "task", assignee: null, labels: [], dependencies: [] };
afterEach(() => { stopBoard(); document.body.replaceChildren(); });

function later<T>() {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { settle = resolve; });
  return { promise, settle };
}

// A board torn down while a card's reads are in flight must not draw when they answer: after a
// test's environment is gone, that draw throws 'HTMLElement is not defined'.
it.each(["host_name", "bead_show"])("does not draw after it stops when %s answers late", async (slow) => {
  const held = later<unknown>();
  const call = vi.fn(async (cmd: string) => {
    if (cmd === slow) return held.promise;
    if (cmd === "beads_list") return [task];
    if (cmd === "bead_show") return { bead: task, comments: [] };
    return null;
  });
  const el = boardView(project as never, call as never, false, vi.fn(async () => true));
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  openBead("demo-1");
  await vi.waitFor(() => expect(call.mock.calls.some(([cmd]) => cmd === slow)).toBe(true));
  stopBoard();
  const drawn = vi.mocked(keepingScroll).mock.calls.length;
  held.settle(slow === "host_name" ? "Host" : { bead: task, comments: [] });
  // The card also waits for the app module to load before it draws the people it found.
  await import("./app").catch(() => null);
  await new Promise((r) => setTimeout(r, 50));
  expect(vi.mocked(keepingScroll).mock.calls.length).toBe(drawn);
});
