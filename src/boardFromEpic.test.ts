// @vitest-environment happy-dom
// A task's card shows what it takes from its epic: the epic, its Discussion and its canvases.
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

const editor = vi.hoisted(() => ({ mounts: [] as { initial: string | null }[] }));
vi.mock("./canvas/adapter", () => ({
  loadAdapter: async () => ({
    mount: (host: HTMLElement, initial: string | null) => {
      editor.mounts.push({ initial });
      host.append(Object.assign(document.createElement("div"), { className: "fake-editor" }));
      return { destroy: () => {}, toPng: async () => new Blob(["png"]), toScene: () => '{"type":"excalidraw","elements":[]}' };
    },
    preview: async (scene: string) => new Blob([scene], { type: "image/png" }),
  }),
}));
vi.mock("./components/dialogs", () => ({ openDialog: vi.fn() }));

import { forgetDetail } from "./beadLists";
import { boardView, openBead, stopBoard, type ChatLinks } from "./board";
import { hostProject as proj } from "./boardTestFixtures";
import type { DiscussionLine } from "./epicDiscussionLogic";

const bead = (id: string, issue_type: string, parent: string | null = null) => ({
  id, title: `Bead ${id}`, description: "", status: "open", issue_type, priority: 2, assignee: null,
  labels: [] as string[], parent, dependencies: [], created_at: null, updated_at: null, closed_at: null,
});
const beads = [bead("e-1", "epic"), bead("t-1", "task", "e-1"), bead("t-2", "task"), bead("t-3", "task", "t-2"), bead("t-4", "task", "e-1")];
let comments: Record<string, { author: string; text: string; created_at: null }[]> = {};
const scenes: Record<string, string> = {};
const answer = async (cmd: string, a: Record<string, unknown> = {}) => {
  if (cmd === "room_view") return null;
  if (cmd === "beads_list") return beads;
  if (cmd === "bead_show") return { bead: beads.find((b) => b.id === a.bead), comments: [...(comments[a.bead as string] ?? [])] };
  if (cmd === "canvas_load") return scenes[`${a.bead}/${a.canvas}`] ?? null;
  return null;
};
const call = vi.fn(answer);

/** A canvas already added to `id`, as the backend has it. */
function added(id: string, canvas: string) {
  scenes[`${id}/${canvas}`] = `{"type":"excalidraw","elements":[],"of":"${id}/${canvas}"}`;
  (comments[id] ??= []).push({ author: "Pat", text: `Canvas: .yoke/canvas/${id}/${canvas}.excalidraw (drawn in Yoke; opens in Excalidraw).`, created_at: null });
}

const line = (key: string): DiscussionLine => ({ key, turn: key, who: "Owner", at: 1, text: "Plan it", reply: false });

// A card's people load imports these on first use; warmed here, that load's redraw comes before
// a test releases a held read, so it can't stand in for the redraw the test is about.
beforeAll(async () => {
  await import("./app");
  await import("./signin");
  await import("./profile");
}, 30_000);

beforeEach(() => {
  // The Board keeps bead details for the whole window: each test starts with none.
  for (const id of ["e-1", "t-1", "t-2", "t-3", "t-4"]) forgetDetail(proj, id);
  comments = {};
  editor.mounts = [];
  // A test's own answers end with it, even when it fails part way.
  call.mockReset().mockImplementation(answer);
  URL.createObjectURL ??= () => "blob:x";
  URL.revokeObjectURL ??= () => {};
});
afterEach(() => stopBoard());

/** Each call of `boardView` while this changes redraws the open card. */
let reason = 0;
const view = (links: Partial<ChatLinks> = {}) =>
  boardView(proj, call as never, false, async () => true, undefined, { mentions: () => [], show: () => {}, ...links }, undefined, () => String(reason));
async function openCard(id: string, links: Partial<ChatLinks> = {}) {
  const el = view(links);
  await vi.waitFor(() => expect(el.querySelector(".lanes")).not.toBeNull());
  await openBead(id);
  await vi.waitFor(() => expect(el.querySelector(".drawer h2, .drawer .title-edit")).not.toBeNull());
  return el;
}
const fromEpic = (el: HTMLElement) => el.querySelector<HTMLElement>(".drawer .from-epic");

it("shows a task its epic, the epic's Discussion and the epic's canvases", async () => {
  added("e-1", "plan");
  added("t-1", "own");
  const el = await openCard("t-1", { discussion: () => [line("m1")] });
  await vi.waitFor(() => expect(fromEpic(el)?.querySelector('.canvas-thumb[data-canvas="plan"]')).not.toBeNull());
  const section = fromEpic(el)!;
  expect(section.querySelector("h3")?.textContent).toBe("From its epic");
  expect(section.textContent).toContain("Bead e-1");
  expect(section.querySelector(".epic-discussion-open")?.textContent).toBe("Its Discussion");
  expect(section.querySelector(".from-epic-canvases")?.textContent).toBe("Its canvases (1)");
  // The task's own canvas stays in its own section, not under the epic's.
  expect([...section.querySelectorAll<HTMLElement>(".canvas-thumb")].map((b) => b.dataset.canvas)).toEqual(["plan"]);
  expect(el.querySelector('.drawer .canvases .canvas-thumb[data-canvas="own"]')).not.toBeNull();
});

it("lists the epic's files with the epic, apart from the task's own, and shows one added while the card is open", async () => {
  const files: Record<string, string[]> = { "e-1": ["plan.png", "brief.pdf"], "t-1": ["own.png"] };
  const tile = (title: string) => Object.assign(document.createElement("button"), { className: "lib-tile", textContent: title });
  const section = () => Object.assign(document.createElement("section"), { className: "card-files", textContent: "own files" });
  const links: Partial<ChatLinks> = {
    discussion: () => [],
    cardFiles: section,
    cardFilesKey: (id) => (files[id] ?? []).join(),
    cardTiles: (id) => (files[id] ?? []).map(tile),
  };
  const el = await openCard("t-1", links);
  const names = () => [...fromEpic(el)!.querySelectorAll(".lib-tile")].map((t) => t.textContent);
  expect(fromEpic(el)!.querySelector(".from-epic-files")?.textContent).toBe("Its files (2)");
  expect(names()).toEqual(["plan.png", "brief.pdf"]);
  // The epic's read and the people load are done, so only the new file can redraw the card.
  await new Promise((r) => setTimeout(r, 50));
  files["e-1"].unshift("later.png");
  expect(names()).toEqual(["plan.png", "brief.pdf"]);
  view(links);
  expect(fromEpic(el)!.querySelector(".from-epic-files")?.textContent).toBe("Its files (3)");
  expect(names()).toEqual(["later.png", "plan.png", "brief.pdf"]);
});

it("says nothing of files under an epic with none", async () => {
  const el = await openCard("t-1", { discussion: () => [], cardFiles: () => null, cardFilesKey: () => "", cardTiles: () => [] });
  expect(fromEpic(el)!.querySelector("h3")?.textContent).toBe("From its epic");
  expect(fromEpic(el)!.querySelector(".from-epic-files, .card-files-tiles")).toBeNull();
});

it("opens the epic's card from its Discussion, and the epic's canvas as the epic's", async () => {
  added("e-1", "plan");
  const el = await openCard("t-1", { discussion: () => [] });
  await vi.waitFor(() => expect(fromEpic(el)?.querySelector('.canvas-thumb[data-canvas="plan"]')).not.toBeNull());
  fromEpic(el)!.querySelector<HTMLElement>('.canvas-thumb[data-canvas="plan"]')!.click();
  await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
  expect(editor.mounts[0].initial).toBe('{"type":"excalidraw","elements":[],"of":"e-1/plan"}');
  expect(el.querySelector(".canvas-panel .task-title")?.textContent).toBe("Bead e-1");
});

it("opens the epic's card from its Discussion button", async () => {
  const el = await openCard("t-1", { discussion: () => [line("m1")] });
  fromEpic(el)!.querySelector<HTMLElement>(".epic-discussion-open")!.click();
  const title = () => { const t = el.querySelector<HTMLInputElement | HTMLElement>(".drawer .title-edit, .drawer h2"); return t && "value" in t ? t.value : t?.textContent; };
  await vi.waitFor(() => expect(title()).toBe("Bead e-1"));
  // The epic's own card has its Discussion, and nothing taken from an epic.
  expect(fromEpic(el)).toBeNull();
});

it("isn't on a task with no epic, a task under a task, nor an epic with no epic above it", async () => {
  expect(fromEpic(await openCard("t-2"))).toBeNull();
  stopBoard();
  expect(fromEpic(await openCard("t-3"))).toBeNull();
  stopBoard();
  expect(fromEpic(await openCard("e-1"))).toBeNull();
});

it("shows a canvas added to the epic while the task's card is open, at the next poll", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    added("e-1", "plan");
    const el = await openCard("t-1");
    await vi.waitFor(() => expect(fromEpic(el)?.querySelectorAll(".canvas-thumb")).toHaveLength(1));
    added("e-1", "later");
    await vi.advanceTimersByTimeAsync(4_500);
    await vi.waitFor(() => expect([...fromEpic(el)!.querySelectorAll<HTMLElement>(".canvas-thumb")].map((b) => b.dataset.canvas)).toEqual(["plan", "later"]));
    expect(fromEpic(el)!.querySelector(".from-epic-canvases")?.textContent).toBe("Its canvases (2)");
  } finally {
    vi.useRealTimers();
  }
});

it("reads the epic with the card, not at each redraw, even when the read fails", async () => {
  const reads = () => call.mock.calls.filter((c) => c[0] === "bead_show" && (c[1] as { bead: string }).bead === "e-1").length;
  call.mockImplementation(async (cmd: string, a: Record<string, unknown> = {}) => {
    if (cmd === "bead_show" && a.bead === "e-1") throw { kind: "unreachable", message: "bd is slow" };
    return answer(cmd, a);
  });
  const el = await openCard("t-1", { discussion: () => [] });
  await vi.waitFor(() => expect(reads()).toBe(1));
  // Five redraws of the open card; none reads the epic again.
  const drawn = fromEpic(el);
  expect(drawn).not.toBeNull();
  for (let i = 0; i < 5; i++) {
    reason += 1;
    view({ discussion: () => [] });
  }
  await new Promise((r) => setTimeout(r, 50));
  expect(fromEpic(el)).not.toBe(drawn);
  expect(reads()).toBe(1);
});

it("draws the epic's canvases when the epic's read comes after the card is drawn", async () => {
  added("e-1", "plan");
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  call.mockImplementation(async (cmd: string, a: Record<string, unknown> = {}) => {
    if (cmd === "bead_show" && a.bead === "e-1") await held;
    return answer(cmd, a);
  });
  const el = await openCard("t-1", { discussion: () => [] });
  await vi.waitFor(() => expect(fromEpic(el)?.querySelector("h3")?.textContent).toBe("From its epic"));
  expect(fromEpic(el)!.querySelector(".canvas-thumb")).toBeNull();
  release();
  await vi.waitFor(() => expect([...fromEpic(el)!.querySelectorAll<HTMLElement>(".canvas-thumb")].map((b) => b.dataset.canvas)).toEqual(["plan"]));
});

it("lets a slow read of the epic land, however many polls pass while it runs", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    added("e-1", "plan");
    const reads = () => call.mock.calls.filter((c) => c[0] === "bead_show" && (c[1] as { bead: string }).bead === "e-1").length;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    call.mockImplementation(async (cmd: string, a: Record<string, unknown> = {}) => {
      if (cmd === "bead_show" && a.bead === "e-1") await held;
      return answer(cmd, a);
    });
    const el = await openCard("t-1");
    await vi.waitFor(() => expect(reads()).toBe(1));
    // Two polls while the epic's read is held: neither starts another.
    await vi.advanceTimersByTimeAsync(4_500);
    await vi.advanceTimersByTimeAsync(4_500);
    expect(reads()).toBe(1);
    release();
    await vi.waitFor(() => expect([...fromEpic(el)!.querySelectorAll<HTMLElement>(".canvas-thumb")].map((b) => b.dataset.canvas)).toEqual(["plan"]));
  } finally {
    vi.useRealTimers();
  }
});

it("leaves an epic's own card to fill from its read when one of its tasks is opened meanwhile", async () => {
  added("e-1", "plan");
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  call.mockImplementation(async (cmd: string, a: Record<string, unknown> = {}) => {
    if (cmd === "bead_show" && a.bead === "e-1") await held;
    return answer(cmd, a);
  });
  const el = await openCard("e-1");
  // The epic's card is still reading; open its task, then come back before the read ends.
  await openBead("t-1");
  const title = () => { const t = el.querySelector<HTMLInputElement | HTMLElement>(".drawer .title-edit, .drawer h2"); return t && "value" in t ? t.value : t?.textContent; };
  await vi.waitFor(() => expect(title()).toBe("Bead t-1"));
  await openBead("e-1");
  release();
  await vi.waitFor(() => expect(title()).toBe("Bead e-1"));
  await vi.waitFor(() => expect(el.querySelector('.drawer .canvases .canvas-thumb[data-canvas="plan"]')).not.toBeNull());
});

it("shows the epic's canvases on a sibling task opened while the first task's read of it runs", async () => {
  added("e-1", "plan");
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  call.mockImplementation(async (cmd: string, a: Record<string, unknown> = {}) => {
    if (cmd === "bead_show" && a.bead === "e-1") await held;
    return answer(cmd, a);
  });
  const el = await openCard("t-1");
  await openBead("t-4");
  const title = () => { const t = el.querySelector<HTMLInputElement | HTMLElement>(".drawer .title-edit, .drawer h2"); return t && "value" in t ? t.value : t?.textContent; };
  await vi.waitFor(() => expect(title()).toBe("Bead t-4"));
  await new Promise((r) => setTimeout(r, 50));
  expect(fromEpic(el)?.querySelector(".canvas-thumb")).toBeNull();
  release();
  await vi.waitFor(() => expect([...fromEpic(el)!.querySelectorAll<HTMLElement>(".canvas-thumb")].map((b) => b.dataset.canvas)).toEqual(["plan"]));
});

it("shows what the epic's own reload found on a task opened while that reload runs", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    added("e-1", "plan");
    const el = await openCard("e-1");
    await vi.waitFor(() => expect(el.querySelector('.drawer .canvases .canvas-thumb[data-canvas="plan"]')).not.toBeNull());
    // The next reads of the epic are held: the epic card's poll starts one.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const reads = () => call.mock.calls.filter((c) => c[0] === "bead_show" && (c[1] as { bead: string }).bead === "e-1").length;
    call.mockImplementation(async (cmd: string, a: Record<string, unknown> = {}) => {
      if (cmd === "bead_show" && a.bead === "e-1") await held;
      return answer(cmd, a);
    });
    added("e-1", "later");
    const before = reads();
    await vi.advanceTimersByTimeAsync(4_500);
    await vi.waitFor(() => expect(reads()).toBe(before + 1));
    await openBead("t-1");
    const title = () => { const t = el.querySelector<HTMLInputElement | HTMLElement>(".drawer .title-edit, .drawer h2"); return t && "value" in t ? t.value : t?.textContent; };
    await vi.waitFor(() => expect(title()).toBe("Bead t-1"));
    // The task's own read and people load finish, so only the epic's read is left to redraw it.
    await vi.advanceTimersByTimeAsync(100);
    await vi.waitFor(() => expect(el.querySelector(".task-updating")).toBeNull());
    expect(fromEpic(el)?.querySelectorAll(".canvas-thumb")).toHaveLength(1);
    // The task's card leaves the epic to the reload already reading it.
    expect(reads()).toBe(before + 1);
    release();
    await vi.waitFor(() => expect([...fromEpic(el)!.querySelectorAll<HTMLElement>(".canvas-thumb")].map((b) => b.dataset.canvas)).toEqual(["plan", "later"]));
  } finally {
    vi.useRealTimers();
  }
});
