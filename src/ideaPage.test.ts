// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cardBox, cardSend, typeInCard } from "./boardTestFixtures";
import { closeIdeaSketch, dropIdeaPages, ideaPage, pauseIdeaPages } from "./board";
import { forgetCardDrafts } from "./cardDrafts";
import { hearsVoice, takeVoice } from "./voice/holder";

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
const discuss = vi.fn(async (): Promise<string | null> => null);
const presentation = { close: vi.fn(), showLabel: vi.fn(), idea: { openTask: vi.fn() } };
const page = (project_: string, id: string) => {
  const el = ideaPage(id, project(project_) as never, call as never, false, tell, undefined, { mentions: () => [], show: vi.fn(), discuss }, undefined, undefined, presentation);
  document.body.replaceChildren(el);
  return el;
};
const reads = (id: string) => call.mock.calls.filter(([cmd, args]) => cmd === "beads_list" && args.id === id).length;
const box = (el: HTMLElement) => cardBox(el)!;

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
  for (const id of ["p", "q"]) forgetCardDrafts(id);
  document.body.replaceChildren();
  vi.useRealTimers();
});

it("draws an idea's words, sketches and discussion, and no task fields", async () => {
  const el = page("p", "y-1");
  await vi.waitFor(() => expect(el.querySelector(".desc")?.textContent).toBe("Words of y-1"));
  expect([...el.querySelectorAll("h3")].map((x) => x.textContent)).toEqual(["Sketches (1)"]);
  expect([...el.querySelectorAll(".discussion-line .text")].map((x) => x.textContent)).toEqual(["I like it."]);
  expect(el.querySelector("dl, select, .title-edit, .task-people-add, .task-audit")).toBeNull();
  expect(box(el).placeholder).toBe("Message about this idea. @ an agent to ask it");
});

it("polls only while shown, and keeps a half-written message until then", async () => {
  vi.useFakeTimers();
  const el = page("p", "y-1");
  await vi.waitFor(() => expect(box(el)).not.toBeNull());
  typeInCard(el, "Half a thought");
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

it("keeps each idea's half-written message while another one is open", async () => {
  const el = page("p", "y-1");
  await vi.waitFor(() => expect(box(el)).not.toBeNull());
  typeInCard(el, "Half a thought");
  page("p", "y-2");
  await vi.waitFor(() => expect(el.querySelector(".desc")?.textContent).toBe("Words of y-2"));
  expect(box(el).value).toBe("");
  typeInCard(el, "Another");
  page("p", "y-1");
  await vi.waitFor(() => expect(box(el)?.value).toBe("Half a thought"));
  page("p", "y-2");
  await vi.waitFor(() => expect(box(el)?.value).toBe("Another"));
});

it("posts about the idea that is open, and redraws its page in place", async () => {
  const el = page("p", "y-1");
  await vi.waitFor(() => expect(box(el)).not.toBeNull());
  const kept = box(el);
  typeInCard(el, "Small calls first.");
  cardSend(el).click();
  await vi.waitFor(() => expect(discuss).toHaveBeenCalledWith("y-1", "Small calls first.", false, null));
  call.mockImplementation(async (cmd: string) => cmd === "bead_show"
    ? { bead: { id: "y-1", title: "Idea y-1", description: "New words", status: "open", issue_type: "task", assignee: null, labels: ["yoke:idea"], dependencies: [] }, comments: [] }
    : [{ id: "y-1", title: "Idea y-1", status: "open", issue_type: "task", assignee: null, labels: ["yoke:idea"], dependencies: [], updated_at: "2026-12-21T09:00:00Z" }]);
  pauseIdeaPages();
  page("p", "y-1");
  await vi.waitFor(() => expect(el.querySelector(".desc")?.textContent).toBe("New words"));
  expect(box(el)).toBe(kept);
  expect(el.querySelector(".task-panel-resize")).toBeNull();
});

it("leaves the voice with the box in use when the idea is read after its page has gone", async () => {
  localStorage.setItem("yoke.voice.mode", "ptt");
  const resized: { el: Element; tell: () => void }[] = [];
  vi.stubGlobal("ResizeObserver", class {
    constructor(private readonly tell: () => void) {}
    observe(el: Element) { resized.push({ el, tell: this.tell }); }
    disconnect() {}
  });
  const answer = call.getMockImplementation()!;
  let land = () => {};
  const read = new Promise<void>((r) => { land = r; });
  call.mockImplementation(async (cmd: string, args: { bead: string }) => {
    if (cmd === "bead_show") await read;
    return answer(cmd, args);
  });
  const el = page("p", "y-1");
  let height = 0;
  Object.defineProperty(el, "clientHeight", { get: () => height });
  const sized = (to: number) => { height = to; resized.filter((r) => r.el === el).forEach((r) => r.tell()); };
  sized(600);
  pauseIdeaPages();
  const card = document.createElement("div");
  document.body.replaceChildren(card);
  sized(0);
  takeVoice(card);
  land();
  await vi.waitFor(() => expect(box(el)).not.toBeNull());
  await new Promise((r) => setTimeout(r, 0));
  expect(hearsVoice(card, true)).toBe(true);

  // Back on the page, its box hears.
  expect(page("p", "y-1")).toBe(el);
  sized(600);
  expect(hearsVoice(el.querySelector<HTMLElement>(".card-composer")!, true)).toBe(true);
  vi.unstubAllGlobals();
  localStorage.clear();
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

it("puts a post that failed back in its idea's box, opened again while it went", async () => {
  let fail = (_: string) => {};
  discuss.mockImplementationOnce(() => new Promise<string>((r) => { fail = r; }));
  const el = page("p", "y-1");
  await vi.waitFor(() => expect(box(el)).not.toBeNull());
  typeInCard(el, "Small calls first.");
  cardSend(el).click();
  await vi.waitFor(() => expect(discuss).toHaveBeenCalledWith("y-1", "Small calls first.", false, null));
  page("p", "y-2");
  await vi.waitFor(() => expect(el.querySelector(".desc")?.textContent).toBe("Words of y-2"));
  page("p", "y-1");
  await vi.waitFor(() => expect(el.querySelector(".desc")?.textContent).toBe("Words of y-1"));
  expect(box(el).value).toBe("");
  // The page's own reads are over, so only the failure can redraw it.
  await new Promise((r) => setTimeout(r, 50));
  fail("The project is stopped.");
  await vi.waitFor(() => expect(box(el).value).toBe("Small calls first."));
  expect(el.querySelector(".discussion-error")?.textContent).toBe("The project is stopped.");
});

it("keeps a half-written message when its page is dropped, and none once its project is forgotten", async () => {
  const el = page("p", "y-1");
  await vi.waitFor(() => expect(box(el)).not.toBeNull());
  typeInCard(el, "Half a thought");
  dropIdeaPages(new Set());
  const again = page("p", "y-1");
  await vi.waitFor(() => expect(box(again)?.value).toBe("Half a thought"));
  forgetCardDrafts("p");
  dropIdeaPages(new Set());
  const added = page("p", "y-1");
  await vi.waitFor(() => expect(box(added)).not.toBeNull());
  await new Promise((r) => setTimeout(r, 0));
  expect(box(added).value).toBe("");
});

it("scrolls an idea's words and its discussion as one, open at the newest message", async () => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches(".task-scroll") ? 300 : 0; });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches(".task-scroll") ? 900 : 0; });
  try {
    const el = page("p", "y-1");
    await vi.waitFor(() => expect(el.querySelector(".task-scroll .task-chat .discussion-line")).not.toBeNull());
    const scroller = el.querySelector<HTMLElement>(".task-scroll")!;
    expect(scroller.querySelector(".task-meta .desc")?.textContent).toBe("Words of y-1");
    expect(scroller.contains(box(el))).toBe(false);
    await vi.waitFor(() => expect(scroller.scrollTop).toBe(900));
    const places = el.querySelector<HTMLElement>(".task-places")!;
    expect(places.hidden).toBe(false);
    [...places.querySelectorAll("button")].find((b) => b.textContent === "Details")!.click();
    expect(scroller.scrollTop).toBe(0);
  } finally {
    vi.restoreAllMocks();
  }
});

it("doesn't take the Board's place for its scroll", () => {
  // The lanes go back to where they were only when the Board's scope comes onto the page.
  expect(page("p", "y-1").dataset.scrollScope).toBe("idea-page:p");
});
