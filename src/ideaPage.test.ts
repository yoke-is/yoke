// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeIdeaSketch, dropIdeaPages, ideaPage, pauseIdeaPages } from "./board";

vi.mock("./components/dialogs", () => ({ openDialog: vi.fn() }));
vi.mock("./app", () => ({ state: { relayUp: true } }));
const panels = vi.hoisted(() => ({ made: [] as { bead: string; opts: Record<string, unknown>; kept: boolean }[] }));
vi.mock("./canvas/panel", () => ({
  CanvasPanel: class {
    el = document.createElement("aside");
    canvas: string;
    kept = false;
    constructor(public bead: string, _project: string, _call: unknown, _head: HTMLElement, public opts: { canvas: string }) {
      this.canvas = opts.canvas;
      panels.made.push(this as never);
    }
    async start() {}
    async close(force = false) {
      if (!this.kept && !force) return false;
      this.el.remove();
      return true;
    }
  },
}));

const project = (id: string) => ({ id, name: id, folder: `/${id}`, kitchen: { host: "local", name: id } });
const call = vi.fn();
const tell = vi.fn(async () => true);
const presentation = { close: vi.fn(), showLabel: vi.fn(), idea: { openTask: vi.fn() } };
const page = (project_: string, id: string) => {
  const el = ideaPage(id, project(project_) as never, call as never, false, tell, undefined, { mentions: () => [], show: vi.fn(), discuss: async () => null }, undefined, undefined, presentation);
  document.body.replaceChildren(el);
  return el;
};
const reads = (id: string) => call.mock.calls.filter(([cmd, args]) => cmd === "beads_list" && args.id === id).length;
const box = (el: HTMLElement) => el.querySelector<HTMLTextAreaElement>("[name=discussion]")!;

beforeEach(() => {
  panels.made.length = 0;
  call.mockReset().mockImplementation(async (cmd: string, args: { bead: string }) => {
    if (cmd === "beads_list") return [];
    if (cmd === "bead_show") return {
      bead: { id: args.bead, title: `Idea ${args.bead}`, description: `Words of ${args.bead}`, status: "open", issue_type: "task", assignee: null, labels: ["yoke:idea"], dependencies: [] },
      comments: [
        { author: "Ana", text: "I like it.", created_at: "2026-12-20T09:00:00Z" },
        { author: "Ana", text: `Canvas: .yoke/canvas/${args.bead}/${panels.made[0]?.opts.canvas ?? "c1"}.excalidraw (drawn in Yoke).`, created_at: "2026-12-20T10:00:00Z" },
      ],
    };
    return null;
  });
});
afterEach(() => {
  dropIdeaPages(new Set());
  document.body.replaceChildren();
  vi.useRealTimers();
});

it("draws an idea's words, sketches and discussion, and no task fields", async () => {
  const el = page("p", "y-1");
  await vi.waitFor(() => expect(el.querySelector(".desc")?.textContent).toBe("Words of y-1"));
  expect([...el.querySelectorAll("h3")].map((x) => x.textContent)).toEqual(["Sketches (1)", "Discussion (1)"]);
  expect([...el.querySelectorAll(".discussion-line .text")].map((x) => x.textContent)).toEqual(["I like it."]);
  expect(el.querySelector("dl, select, .title-edit, .task-people-add, .task-audit")).toBeNull();
  expect(box(el).placeholder).toBe("Message about this idea…");
});

it("polls only while shown, and keeps a half-written message until then", async () => {
  vi.useFakeTimers();
  const el = page("p", "y-1");
  await vi.waitFor(() => expect(box(el)).not.toBeNull());
  box(el).value = "Half a thought";
  box(el).dispatchEvent(new Event("input"));
  const shown = reads("p");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(reads("p")).toBeGreaterThan(shown);
  pauseIdeaPages();
  const hidden = reads("p");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(reads("p")).toBe(hidden);
  // Another project's page leaves this one paused, and has a draft of its own.
  const other = page("q", "y-1");
  await vi.waitFor(() => expect(box(other)?.value).toBe(""));
  await vi.advanceTimersByTimeAsync(20_000);
  expect(reads("p")).toBe(hidden);
  expect(page("p", "y-1")).toBe(el);
  expect(box(el).value).toBe("Half a thought");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(reads("p")).toBeGreaterThan(hidden + 1);
});

it("opens a sketch with no Share or Send to agents, and keeps one not added yet", async () => {
  const el = page("p", "y-1");
  await vi.waitFor(() => expect(el.querySelector(".idea-sketch-add")).not.toBeNull());
  expect(await closeIdeaSketch("p"), "none open").toBe(true);
  el.querySelector<HTMLButtonElement>(".idea-sketch-add")!.click();
  await vi.waitFor(() => expect(panels.made).toHaveLength(1));
  const { opts } = panels.made[0];
  expect([opts.kind, opts.attached, opts.onShare, opts.onSent]).toEqual(["idea", false, undefined, undefined]);
  expect(await closeIdeaSketch("p")).toBe(false);
  pauseIdeaPages();
  expect(page("p", "y-1").contains((panels.made[0] as unknown as { el: HTMLElement }).el)).toBe(true);
  // Adding it tells no agent: none works on an idea.
  call.mockClear();
  (opts.onAttached as () => void)();
  await vi.waitFor(() => expect(call.mock.calls.some(([cmd]) => cmd === "bead_show")).toBe(true));
  await new Promise((r) => setTimeout(r, 20));
  expect(tell).not.toHaveBeenCalled();
  panels.made[0].kept = true;
  expect(await closeIdeaSketch("p")).toBe(true);
});

it("drops the page of a project taken out of Yoke", async () => {
  const el = page("p", "y-1");
  await vi.waitFor(() => expect(box(el)).not.toBeNull());
  dropIdeaPages(new Set(["p"]));
  expect(page("p", "y-1")).toBe(el);
  dropIdeaPages(new Set());
  expect(page("p", "y-1")).not.toBe(el);
});
