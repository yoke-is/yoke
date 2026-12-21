// @vitest-environment happy-dom
// A task's card shows what it takes from its epic: the epic, its Discussion and its canvases.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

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

import { boardView, openBead, stopBoard, type ChatLinks } from "./board";
import { hostProject as proj } from "./boardTestFixtures";
import type { DiscussionLine } from "./epicDiscussionLogic";

const bead = (id: string, issue_type: string, parent: string | null = null) => ({
  id, title: `Bead ${id}`, description: "", status: "open", issue_type, priority: 2, assignee: null,
  labels: [] as string[], parent, dependencies: [], created_at: null, updated_at: null, closed_at: null,
});
const beads = [bead("e-1", "epic"), bead("t-1", "task", "e-1"), bead("t-2", "task"), bead("t-3", "task", "t-2")];
let comments: Record<string, { author: string; text: string; created_at: null }[]> = {};
const scenes: Record<string, string> = {};
const call = vi.fn(async (cmd: string, a: Record<string, unknown> = {}) => {
  if (cmd === "room_view") return null;
  if (cmd === "beads_list") return beads;
  if (cmd === "bead_show") return { bead: beads.find((b) => b.id === a.bead), comments: comments[a.bead as string] ?? [] };
  if (cmd === "canvas_load") return scenes[`${a.bead}/${a.canvas}`] ?? null;
  return null;
});

/** A canvas already added to `id`, as the backend has it. */
function added(id: string, canvas: string) {
  scenes[`${id}/${canvas}`] = `{"type":"excalidraw","elements":[],"of":"${id}/${canvas}"}`;
  (comments[id] ??= []).push({ author: "Pat", text: `Canvas: .yoke/canvas/${id}/${canvas}.excalidraw (drawn in Yoke; opens in Excalidraw).`, created_at: null });
}

const line = (key: string): DiscussionLine => ({ key, turn: key, who: "Owner", at: 1, text: "Plan it", reply: false });

beforeEach(() => {
  comments = {};
  editor.mounts = [];
  call.mockClear();
  URL.createObjectURL ??= () => "blob:x";
  URL.revokeObjectURL ??= () => {};
});
afterEach(() => stopBoard());

async function openCard(id: string, links: Partial<ChatLinks> = {}) {
  const el = boardView(proj, call as never, false, async () => true, undefined, { mentions: () => [], show: () => {}, ...links });
  await vi.waitFor(() => expect(el.querySelector(".lanes")).not.toBeNull());
  await openBead(id);
  await vi.waitFor(() => expect(el.querySelector(".drawer h2, .drawer .title-edit")).not.toBeNull());
  return el;
}
const fromEpic = (el: HTMLElement) => el.querySelector<HTMLElement>(".drawer .from-epic");

it("shows a task its epic, the epic's Discussion and the epic's canvases", async () => {
  added("e-1", "plan");
  added("t-1", "own");
  const el = await openCard("t-1", { discussion: (id) => (id === "e-1" ? [line("m1"), line("m1#0")] : []) });
  await vi.waitFor(() => expect(fromEpic(el)?.querySelector('.canvas-thumb[data-canvas="plan"]')).not.toBeNull());
  const section = fromEpic(el)!;
  expect(section.querySelector("h3")?.textContent).toBe("From its epic");
  expect(section.textContent).toContain("Bead e-1");
  expect(section.querySelector(".epic-discussion-open")?.textContent).toBe("Its Discussion (2)");
  expect(section.querySelector(".from-epic-canvases")?.textContent).toBe("Its canvases (1)");
  // The task's own canvas stays in its own section, not under the epic's.
  expect([...section.querySelectorAll<HTMLElement>(".canvas-thumb")].map((b) => b.dataset.canvas)).toEqual(["plan"]);
  expect(el.querySelector('.drawer .canvases .canvas-thumb[data-canvas="own"]')).not.toBeNull();
});

it("opens the epic's card from its Discussion, and the epic's canvas as the epic's", async () => {
  added("e-1", "plan");
  const el = await openCard("t-1", { discussion: () => [] });
  await vi.waitFor(() => expect(fromEpic(el)?.querySelector('.canvas-thumb[data-canvas="plan"]')).not.toBeNull());
  expect(fromEpic(el)!.querySelector(".epic-discussion-open")?.textContent).toBe("Its Discussion");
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
