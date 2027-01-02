// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanvasLink, CanvasScene } from "./canvas/adapter";
import type { Part } from "./canvas/canvasSync";

// A stand-in editor: records mounts and lets a test draw.
const editor = vi.hoisted(() => ({
  mounts: [] as { initial: string | null; onChange: (s: CanvasScene) => void; link?: CanvasLink; destroyed: boolean }[],
  previews: [] as string[],
  /** Pictures wait for this before they're drawn. */
  drawn: Promise.resolve() as Promise<void>,
  /** Thumbnails of scenes whose text starts with this fail. */
  breaks: "",
}));
vi.mock("./canvas/adapter", () => ({
  loadAdapter: async () => ({
    mount: (host: HTMLElement, initial: string | null, onChange: (s: CanvasScene) => void, link?: CanvasLink) => {
      const m = { initial, onChange, link, destroyed: false };
      editor.mounts.push(m);
      host.append(Object.assign(document.createElement("div"), { className: "fake-editor" }));
      return { destroy: () => (m.destroyed = true), toPng: async () => new Blob(["png"]), toScene: () => '{"type":"excalidraw","elements":[]}' };
    },
    preview: async (scene: string, size?: number) => {
      await editor.drawn;
      if (editor.breaks && scene.startsWith(editor.breaks)) throw new Error("can't draw");
      // Thumbnails are small; a picture for agents is drawn at up to 2400 px.
      if (size && size < 1000) editor.previews.push(scene);
      return new Blob([scene], { type: "image/png" });
    },
  }),
}));

const dialogs = vi.hoisted(() => ({ openDialog: vi.fn() }));
vi.mock("./components/dialogs", () => dialogs);
/** Where the backend's save panel says to export; null is Cancel. */
const picked = vi.hoisted(() => ({ next: [] as (string | null)[] }));

import { boardView, landOn, openBead, stopBoard, type ChatLinks } from "./board";
import { hostProject as proj } from "./boardTestFixtures";

const bead = (id: string, issue_type: string) => ({
  id, title: `Bead ${id}`, description: "", status: "open", issue_type, priority: 2, assignee: null,
  labels: [] as string[], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null,
});

let beads = [bead("t-1", "task"), bead("e-1", "epic"), bead("b-1", "bug")];
/** Saved scenes by `bead/canvas`. */
let scenes: Record<string, string | Error> = {};
let comments: Record<string, { author: string; text: string; created_at: null }[]> = {};
/** A save waits for this before it lands. */
let gate: Promise<void> = Promise.resolve();
/** Every save fails with this, when set. */
let failSave = "";
/** The kind of error `failSave` is. */
let failKind = "failed";
/** This project has a room open on the host's Mac. */
let hosting = false;
/** On a guest's Mac: answers the guest's canvas parts as the host would. */
let hostAnswers: ((parts: Part[]) => Promise<void>) | null = null;
const call = vi.fn(async (cmd: string, a: Record<string, unknown> = {}) => {
  if (cmd === "room_view") return hosting ? { online: true, members: [], held: [] } : null;
  if (cmd === "room_canvas_send") return null;
  if (cmd === "guest_canvas_send") return hostAnswers?.(a.parts as Part[]);
  if (cmd === "guest_canvas_ask") return null;
  if (cmd === "beads_list") return beads;
  if (cmd === "bead_show") return { bead: beads.find((b) => b.id === a.bead), comments: comments[a.bead as string] ?? [] };
  const key = `${a.bead}/${a.canvas}`;
  if (cmd === "canvas_load") {
    const s = scenes[key];
    if (s instanceof Error) throw { kind: "failed", message: s.message };
    return s ?? null;
  }
  if (cmd === "canvas_save") {
    await gate;
    if (failSave) throw { kind: failKind, message: failSave };
    scenes[key] = a.scene as string;
    if (a.linked) return "updated";
    (comments[a.bead as string] ??= []).push({ author: "Pat", text: `Canvas: .yoke/canvas/${key}.excalidraw (drawn in Yoke; opens in Excalidraw).`, created_at: null });
    return "linked";
  }
  if (cmd === "canvas_picture") return null;
  if (cmd === "canvas_export") return picked.next.shift() ?? null;
  if (cmd === "canvas_send") {
    if (failSave) throw { kind: "failed", message: failSave };
    return `.yoke/canvas/${a.bead}/sends/20261213T090000Z-${a.canvas}`;
  }
  throw new Error(`unexpected ${cmd}`);
});
const tell = vi.fn(async (_text: string) => true);

/** A canvas already added to `id`, as the backend has it. */
function added(id: string, canvas: string, scene = '{"type":"excalidraw","elements":[]}') {
  scenes[`${id}/${canvas}`] = scene;
  (comments[id] ??= []).push({ author: "Pat", text: `Canvas: .yoke/canvas/${id}/${canvas}.excalidraw (drawn in Yoke; opens in Excalidraw).`, created_at: null });
}

beforeEach(() => {
  editor.mounts = [];
  editor.previews = [];
  editor.drawn = Promise.resolve();
  editor.breaks = "";
  scenes = {};
  comments = {};
  gate = Promise.resolve();
  failSave = "";
  failKind = "failed";
  hosting = false;
  hostAnswers = null;
  beads = [bead("t-1", "task"), bead("e-1", "epic"), bead("b-1", "bug")];
  call.mockClear();
  tell.mockClear();
  URL.createObjectURL ??= () => "blob:x";
  URL.revokeObjectURL ??= () => {};
});
afterEach(() => {
  stopBoard();
  vi.restoreAllMocks();
});

async function openCard(id: string, room = false, links?: ChatLinks) {
  const el = boardView(room ? { ...proj, id: "r1", folder: "" } : proj, call as never, room, tell, undefined, links);
  await vi.waitFor(() => expect(el.querySelector(".lanes")).not.toBeNull());
  await openBead(id);
  await vi.waitFor(() => expect(el.querySelector(".drawer h2, .drawer .title-edit")).not.toBeNull());
  return el;
}

const canvasToggle = (el: HTMLElement, pressed = false) =>
  el.querySelector<HTMLButtonElement>(`.drawer-head button.task-canvas-toggle[aria-pressed="${pressed}"]`)!;
const saves = () => call.mock.calls.filter((c) => c[0] === "canvas_save").map((c) => c[1] as Record<string, unknown>);
const pictures = () => call.mock.calls.filter((c) => c[0] === "canvas_picture").map((c) => (c[1] as { png: string | null }).png);
const addButton = (el: HTMLElement) => el.querySelector<HTMLButtonElement>(".canvas-panel .add-canvas")!;
const sendButton = (el: HTMLElement) => el.querySelector<HTMLButtonElement>(".canvas-panel .send-canvas")!;
const sends = () => call.mock.calls.filter((c) => c[0] === "canvas_send").map((c) => c[1] as Record<string, unknown>);

/** Open `canvas`, already added to `id`, from its picture above the comments. */
async function openAdded(el: HTMLElement, canvas: string) {
  await vi.waitFor(() => expect(el.querySelector(`.canvas-thumb[data-canvas="${canvas}"]`)).not.toBeNull());
  const before = editor.mounts.length;
  el.querySelector<HTMLElement>(`.canvas-thumb[data-canvas="${canvas}"]`)!.click();
  await vi.waitFor(() => expect(editor.mounts).toHaveLength(before + 1));
}

describe("a card's Sketch button", () => {
  it("is on the host's epics and tasks, not on other kinds or a guest's cards", async () => {
    const task = await openCard("t-1");
    expect(canvasToggle(task)).not.toBeNull();
    expect(task.querySelector(".drawer-head [role=tab]")).toBeNull();
    stopBoard();
    expect(canvasToggle(await openCard("e-1"))).not.toBeNull();
    stopBoard();
    expect(canvasToggle(await openCard("b-1"))).toBeNull();
    stopBoard();
    expect(canvasToggle(await openCard("t-1", true))).toBeNull();
  });

  it("opens a new, blank canvas each time, though the card has one already", async () => {
    added("t-1", "old", '{"type":"excalidraw","elements":[{"id":"x"}]}');
    const el = await openCard("t-1");
    canvasToggle(el).click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    expect(editor.mounts[0].initial).toBeNull();
    expect(call.mock.calls.some((c) => c[0] === "canvas_load" && (c[1] as { canvas: string }).canvas !== "old")).toBe(false);
    expect(el.querySelector(".canvas-panel button[aria-pressed=true]")?.textContent).toBe("Sketch");
    expect(el.querySelector(".canvas-panel .task-title")?.textContent).toBe("Bead t-1");
    expect(el.querySelector(".drawer")?.hasAttribute("hidden")).toBe(true);
    canvasToggle(el, true).click();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
    canvasToggle(el).click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(2));
    expect(editor.mounts[1].initial).toBeNull();
  });

  it("saves nothing until it's added; Add to task is ready once something is drawn", async () => {
    const el = await openCard("t-1");
    canvasToggle(el).click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    expect(addButton(el).textContent).toBe("Add to task");
    expect(el.querySelector(".canvas-status")?.textContent).toBe("");
    expect(addButton(el).disabled).toBe(true);
    editor.mounts[0].onChange({ text: "drawn", empty: false });
    expect(addButton(el).disabled).toBe(false);
    editor.mounts[0].onChange({ text: "erased", empty: true });
    expect(addButton(el).disabled).toBe(true);
    await new Promise((r) => setTimeout(r, 1200));
    expect(saves()).toEqual([]);
  });

  it("says it was saved when nobody can tell whether the task links to it, and Add finishes it", async () => {
    const el = await openCard("t-1");
    canvasToggle(el).click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    editor.mounts[0].onChange({ text: "drawn", empty: false });
    failKind = "unconfirmed";
    failSave = "not confirmed: Yoke couldn't read the project server's answer.";
    addButton(el).click();
    const status = () => el.querySelector(".canvas-status")?.textContent;
    await vi.waitFor(() => expect(status()).toBe("It was saved, but Yoke can't tell whether the task links to it yet. Press Add to task again to finish."));
    expect(addButton(el).hidden).toBe(false);
    expect(addButton(el).disabled).toBe(false);
    failSave = "";
    addButton(el).click();
    await vi.waitFor(() => expect(addButton(el).hidden).toBe(true));
    expect(status()).toBe("Saved in the project folder.");
    // Still unlinked as far as the panel knows, so the link is looked for and finished.
    expect(saves().map((s) => s.linked)).toEqual([false, false]);
  });

  it.each([
    { more: "", says: "It was saved, but the task may not link to it. Press Add to task to finish, or close it.", leave: "Close" },
    { more: "drawn more", says: "What you drew since it was saved isn't kept yet. Press Add to task to keep it, or close without it.", leave: "Close without saving" },
  ])("doesn't say a canvas that was saved isn't kept when it is closed with its link in doubt (drawn since: $more)", async ({ more, says, leave }) => {
    const el = await openCard("t-1");
    canvasToggle(el).click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    editor.mounts[0].onChange({ text: "drawn", empty: false });
    failKind = "unconfirmed";
    failSave = "not confirmed: unread";
    addButton(el).click();
    const status = () => el.querySelector(".canvas-status")?.textContent;
    await vi.waitFor(() => expect(status()).toContain("It was saved, but"));
    if (more) editor.mounts[0].onChange({ text: more, empty: false });
    canvasToggle(el, true).click();
    await vi.waitFor(() => expect(status()).toBe(says));
    const discard = [...el.querySelectorAll<HTMLButtonElement>(".canvas-panel button")].find((b) => b.textContent === leave)!;
    await vi.waitFor(() => expect(discard.hidden).toBe(false));
    discard.click();
    await vi.waitFor(() => expect(el.querySelector(".canvas-panel")).toBeNull());
  });

  /** A canvas drawn on t-1 whose Add gets no readable answer, with what the panel says and offers. */
  async function inDoubt() {
    const el = await openCard("t-1");
    canvasToggle(el).click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    const draw = (text: string) => editor.mounts[0].onChange({ text, empty: !text });
    failKind = "unconfirmed";
    failSave = "not confirmed: unread";
    const status = () => el.querySelector(".canvas-status")?.textContent;
    const leave = () => [...el.querySelectorAll<HTMLButtonElement>(".canvas-panel button")].find((b) => b.textContent!.startsWith("Close") && !b.hidden)?.textContent;
    const add = async () => {
      addButton(el).click();
      await vi.waitFor(() => expect(addButton(el).disabled).toBe(false));
    };
    return { el, draw, status, leave, add, close: () => canvasToggle(el, true).click() };
  }

  it("doesn't offer to close as saved once more is drawn after a try to close", async () => {
    const { draw, status, leave, add, close } = await inDoubt();
    draw("drawn");
    await add();
    close();
    await vi.waitFor(() => expect(leave()).toBe("Close"));
    draw("drawn more");
    expect(leave()).toBeUndefined();
    expect(status()).toContain("What you drew since it was saved isn't kept yet.");
    close();
    await vi.waitFor(() => expect(leave()).toBe("Close without saving"));
    draw("");
    expect(leave()).toBeUndefined();
    expect(status()).toBe("It was saved before you erased it, and the task may link to it.");
  });

  it("doesn't keep offering to close without adding after an Add that may have worked", async () => {
    const { draw, status, leave, add, close } = await inDoubt();
    draw("drawn");
    close();
    await vi.waitFor(() => expect(leave()).toBe("Close without adding"));
    await add();
    expect(status()).toContain("It was saved, but Yoke can't tell");
    expect(leave()).toBeUndefined();
    // Nor when the try to close came while it was being added.
    draw("drawn again");
    let land!: () => void;
    gate = new Promise((r) => { land = r; });
    const adding = add();
    close();
    await vi.waitFor(() => expect(leave()).toBe("Close without saving"));
    land();
    await adding;
    await vi.waitFor(() => expect(status()).toContain("It was saved, but Yoke can't tell"));
    expect(leave()).toBeUndefined();
  });

  it("doesn't say it was all saved when more was drawn before or after the answer", async () => {
    const { el, draw, status, add } = await inDoubt();
    draw("drawn");
    let land!: () => void;
    gate = new Promise((r) => { land = r; });
    addButton(el).click();
    draw("drawn during");
    expect(status()).toBe("Adding…");
    land();
    await vi.waitFor(() => expect(status()).toContain("What you drew since it was saved isn't kept yet."));
    await add();
    expect(status()).toContain("It was saved, but Yoke can't tell");
    draw("drawn after");
    expect(status()).toContain("What you drew since it was saved isn't kept yet.");
  });

  it("says Add to epic on an epic", async () => {
    const el = await openCard("e-1");
    canvasToggle(el).click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    expect(addButton(el).textContent).toBe("Add to epic");
  });

  it("adds it with a picture, names it in a comment the Concierge hears about, and saves later edits", async () => {
    const el = await openCard("t-1");
    canvasToggle(el).click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    editor.mounts[0].onChange({ text: "drawn", empty: false });
    addButton(el).click();
    await vi.waitFor(() => expect(addButton(el).hidden).toBe(true));
    const [first] = saves();
    const canvas = first.canvas as string;
    expect(canvas).toMatch(/^[a-z0-9][a-z0-9-]*$/);
    expect(first).toEqual({ id: "p1", bead: "t-1", canvas, scene: "drawn", empty: false, linked: false });
    await vi.waitFor(() => expect(pictures()).toEqual([btoa("drawn")]));
    // The picture names the scene it shows, hashed as the backend hashes a saved scene.
    expect(call.mock.calls.find((c) => c[0] === "canvas_picture")![1]).toMatchObject({ of: "8b6df8c11847ada8266bad5b8737f94c208c411a3ebe18e27aad31bfb7eb8767" });
    expect(el.querySelector(".canvas-status")?.textContent).toBe("Saved in the project folder.");
    await vi.waitFor(() => expect(tell).toHaveBeenCalledTimes(1));
    expect(tell.mock.calls[0][0]).toContain(`Pat commented on`);
    expect(tell.mock.calls[0][0]).toContain(`.yoke/canvas/t-1/${canvas}.excalidraw`);
    editor.mounts[0].onChange({ text: "more", empty: false });
    await vi.waitFor(() => expect(saves()).toHaveLength(2), { timeout: 3000 });
    expect(saves()[1]).toEqual({ id: "p1", bead: "t-1", canvas, scene: "more", empty: false, linked: true });
    await vi.waitFor(() => expect(pictures()).toEqual([btoa("drawn"), btoa("more")]));
  });

  it("keeps a drawing that isn't added from closing unasked; Close without adding drops it", async () => {
    const el = await openCard("t-1");
    canvasToggle(el).click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    editor.mounts[0].onChange({ text: "drawn", empty: false });
    el.querySelector<HTMLElement>(".canvas-panel button.close")!.click();
    await vi.waitFor(() => expect(el.querySelector(".canvas-status")?.textContent).toBe("Not added yet. Add it to the task to keep it, or close without adding."));
    expect(editor.mounts[0].destroyed).toBe(false);
    const discard = el.querySelector<HTMLButtonElement>(".canvas-panel button.discard")!;
    expect(discard.hidden).toBe(false);
    expect(discard.textContent).toBe("Close without adding");
    discard.click();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
    expect(saves()).toEqual([]);
  });

  it("closes a blank one without asking", async () => {
    const el = await openCard("t-1");
    canvasToggle(el).click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    canvasToggle(el, true).click();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
    expect(saves()).toEqual([]);
  });
});

describe("a card's added canvases", () => {
  it("show as pictures above its chat, one per canvas, and none on a card without any", async () => {
    added("t-1", "c1", "scene one");
    added("t-1", "c2", "scene two");
    const el = await openCard("t-1");
    await vi.waitFor(() => expect(el.querySelectorAll(".canvas-thumb img")).toHaveLength(2));
    expect(el.querySelector(".drawer .canvases h3")?.textContent).toBe("Sketches (2)");
    expect(editor.previews.sort()).toEqual(["scene one", "scene two"]);
    const canvases = el.querySelector(".drawer .canvases")!;
    const discussion = el.querySelector('.drawer [data-task-section="discussion"]')!;
    expect(discussion).not.toBeNull();
    expect(canvases.compareDocumentPosition(discussion) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    stopBoard();
    const plain = await openCard("e-1");
    expect(plain.querySelector(".drawer .canvases")).toBeNull();
  });

  it("open for editing from their picture, and save each edit", async () => {
    added("t-1", "c1", "scene one");
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    expect(editor.mounts[0].initial).toBe("scene one");
    expect(call).toHaveBeenCalledWith("canvas_load", { id: "p1", bead: "t-1", canvas: "c1" });
    expect(addButton(el).hidden).toBe(true);
    editor.mounts[0].onChange({ text: "edited", empty: false });
    canvasToggle(el, true).click();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
    expect(saves()).toEqual([{ id: "p1", bead: "t-1", canvas: "c1", scene: "edited", empty: false, linked: true }]);
    await vi.waitFor(() => expect(pictures()).toEqual([btoa("edited")]));
    await vi.waitFor(() => expect(editor.previews).toContain("edited"));
  });

  it("saves the scene at once when the page goes away, though its picture is slow to draw", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    let draw = () => {};
    editor.drawn = new Promise<void>((r) => (draw = r));
    editor.mounts[0].onChange({ text: "drawn", empty: false });
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(saves()).toHaveLength(1));
    expect(pictures()).toEqual([]);
    draw();
    await vi.waitFor(() => expect(pictures()).toEqual([btoa("drawn")]));
  });

  it("adds a canvas at once and goes without a picture when drawing one takes too long", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const el = await openCard("t-1");
      canvasToggle(el).click();
      await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
      editor.drawn = new Promise<void>(() => {});
      editor.mounts[0].onChange({ text: "drawn", empty: false });
      addButton(el).click();
      await vi.waitFor(() => expect(saves()).toHaveLength(1));
      await vi.waitFor(() => expect(addButton(el).hidden).toBe(true));
      // Closing waits for the picture only until drawing it gives up.
      canvasToggle(el, true).click();
      await vi.advanceTimersByTimeAsync(9_000);
      expect(editor.mounts[0].destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(1_500);
      await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
      expect(pictures()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes a picture after the last of its saves, and none for a scene saved since", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    let draw = () => {};
    editor.drawn = new Promise<void>((r) => (draw = r));
    editor.mounts[0].onChange({ text: "one", empty: false });
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(saves()).toHaveLength(1));
    editor.mounts[0].onChange({ text: "two", empty: false });
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(saves()).toHaveLength(2));
    expect(pictures()).toEqual([]);
    draw();
    await vi.waitFor(() => expect(pictures()).toEqual([btoa("two")]));
    // A canvas closes only once its last picture is written, so a reopened one's can't be overwritten.
    editor.drawn = new Promise<void>((r) => (draw = r));
    editor.mounts[0].onChange({ text: "three", empty: false });
    canvasToggle(el, true).click();
    await vi.waitFor(() => expect(saves()).toHaveLength(3));
    await new Promise((r) => setTimeout(r, 0));
    expect(editor.mounts[0].destroyed).toBe(false);
    draw();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
    expect(pictures()).toEqual([btoa("two"), btoa("three")]);
  });

  it("keeps sending pictures after one whose scene couldn't be hashed", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    const digest = vi.spyOn(crypto.subtle, "digest").mockRejectedValueOnce(new Error("no digest"));
    editor.mounts[0].onChange({ text: "one", empty: false });
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(digest).toHaveBeenCalledTimes(1));
    editor.mounts[0].onChange({ text: "two", empty: false });
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(pictures()).toEqual([btoa("two")]));
    digest.mockRestore();
  });

  it("sends no picture for a canvas that is erased or can't be drawn (saving it took the old one away)", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    editor.mounts[0].onChange({ text: "{}", empty: true });
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(saves()).toHaveLength(1));
    editor.breaks = "bad";
    editor.mounts[0].onChange({ text: "bad scene", empty: false });
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(saves()).toHaveLength(2));
    canvasToggle(el, true).click();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
    expect(pictures()).toEqual([]);
  });

  it("tries a thumbnail that couldn't be drawn again when the card opens again", async () => {
    added("t-1", "c1", "bad one");
    editor.breaks = "bad";
    const el = await openCard("t-1");
    await vi.waitFor(() => expect(el.querySelector(".canvas-thumb")?.textContent).toBe("No picture"));
    editor.breaks = "";
    await openBead("e-1");
    await openBead("t-1");
    await vi.waitFor(() => expect(el.querySelector(".canvas-thumb img")).not.toBeNull());
  });

  it("keeps the same editor across board refreshes", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    const node = el.querySelector(".fake-editor");
    beads = [...beads, bead("t-2", "task")];
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(el.querySelector('[data-bead-id="t-2"]')).not.toBeNull());
    expect(editor.mounts).toHaveLength(1);
    expect(el.querySelector(".fake-editor")).toBe(node);
    expect(el.contains(node)).toBe(true);
  });

  it("saves an unsaved edit when the canvas closes, and takes the editor down", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    editor.mounts[0].onChange({ text: "drawn", empty: false });
    el.querySelector<HTMLElement>(".canvas-panel button.close")!.click();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
    expect(saves()).toHaveLength(1);
    expect(el.querySelector(".canvas-panel")).toBeNull();
    expect(el.querySelector(".drawer")?.hasAttribute("hidden")).toBe(false);
  });

  it("never draws a scene it couldn't read, so it can't save over it", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    await vi.waitFor(() => expect(el.querySelector(".canvas-thumb img")).not.toBeNull());
    scenes["t-1/c1"] = new Error("permission denied");
    el.querySelector<HTMLElement>(".canvas-thumb")!.click();
    await vi.waitFor(() => expect(el.querySelector(".canvas-panel")?.textContent).toContain("Couldn't open this sketch: something went wrong. Try again"));
    expect(editor.mounts).toHaveLength(0);
  });

  it("stays open until its last save lands, so a reopen reads what was saved", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    let land = () => {};
    gate = new Promise<void>((r) => (land = r));
    editor.mounts[0].onChange({ text: "drawn", empty: false });
    canvasToggle(el, true).click();
    await vi.waitFor(() => expect(el.querySelector(".canvas-status")?.textContent).toBe("Saving…"));
    expect(editor.mounts[0].destroyed).toBe(false);
    land();
    await vi.waitFor(() => expect(el.querySelector(".canvas-panel")).toBeNull());
    await openAdded(el, "c1");
    expect(editor.mounts[1].initial).toBe("drawn");
  });

  it("keeps the canvas open, saying why, when its last save fails; Close without saving drops it", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    failSave = "disk full";
    editor.mounts[0].onChange({ text: "drawn", empty: false });
    el.querySelector<HTMLElement>(".canvas-panel button.close")!.click();
    await vi.waitFor(() => expect(el.querySelector(".canvas-status")?.textContent).toContain("Couldn't save: something went wrong. Try again"));
    expect(editor.mounts[0].destroyed).toBe(false);
    expect(el.querySelector(".drawer")).not.toBeNull();
    const discard = el.querySelector<HTMLElement>(".canvas-panel button.discard")!;
    expect(discard.textContent).toBe("Close without saving");
    const before = saves().length;
    discard.click();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
    expect(el.querySelector(".canvas-panel")).toBeNull();
    expect(saves().length).toBe(before);
  });

  it("lets a board that is going away close a canvas whose save failed", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    failSave = "host offline";
    editor.mounts[0].onChange({ text: "drawn", empty: false });
    el.querySelector<HTMLElement>(".canvas-panel button.close")!.click();
    await vi.waitFor(() => expect(el.querySelector(".canvas-panel button.discard")?.hasAttribute("hidden")).toBe(false));
    stopBoard();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
  });

  it("saves an unsaved edit when the page goes away, though it still reads as visible", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    editor.mounts[0].onChange({ text: "drawn", empty: false });
    expect(document.visibilityState).toBe("visible");
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(saves()).toHaveLength(1));
  });

  it("saves when the page is hidden, not when it becomes visible, and a closed canvas stops listening", async () => {
    added("t-1", "c1");
    const visibility = vi.spyOn(document, "visibilityState", "get");
    const added_ = { win: vi.spyOn(window, "addEventListener"), doc: vi.spyOn(document, "addEventListener") };
    const removed = { win: vi.spyOn(window, "removeEventListener"), doc: vi.spyOn(document, "removeEventListener") };
    const handler = (spy: typeof added_.win | typeof added_.doc, type: string) => spy.mock.calls.find((c) => c[0] === type)?.[1];
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    editor.mounts[0].onChange({ text: "a", empty: false });
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    // A visible page saves on the edit's own one-second debounce, not at once.
    await new Promise((r) => setTimeout(r, 0));
    expect(saves()).toHaveLength(0);
    await vi.waitFor(() => expect(saves()).toHaveLength(1), { timeout: 2000 });
    const debounced = Date.now();
    editor.mounts[0].onChange({ text: "b", empty: false });
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(saves()).toHaveLength(2));
    expect(Date.now() - debounced).toBeLessThan(500);
    canvasToggle(el, true).click();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
    const onHide = handler(added_.doc, "visibilitychange");
    const onLeave = handler(added_.win, "pagehide");
    expect(onHide).toBeDefined();
    expect(onLeave).toBeDefined();
    expect(removed.doc).toHaveBeenCalledWith("visibilitychange", onHide);
    expect(removed.win).toHaveBeenCalledWith("pagehide", onLeave);
  });

  it("closes the canvas when another card opens", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    await openBead("e-1");
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
    expect(el.querySelector(".canvas-panel")).toBeNull();
  });
});

describe("Send to agents", () => {
  const drawing = JSON.stringify({ type: "excalidraw", elements: [{ id: "t", type: "text", text: "Ship it" }] });

  it("saves the latest drawing, freezes it with a picture and a brief, and tells the Concierge once", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    expect(sendButton(el).hidden).toBe(false);
    editor.mounts[0].onChange({ text: drawing, empty: false });
    sendButton(el).click();
    await vi.waitFor(() => expect(el.querySelector(".canvas-status")?.textContent).toBe("Sent to agents: .yoke/canvas/t-1/sends/20261213T090000Z-c1/"));
    // Saved before it was sent, so the snapshot is what the file holds.
    expect(saves().at(-1)).toMatchObject({ bead: "t-1", canvas: "c1", scene: drawing });
    expect(sends()).toHaveLength(1);
    expect(sends()[0]).toMatchObject({ id: "p1", bead: "t-1", canvas: "c1", scene: drawing, png: btoa(drawing) });
    expect(sends()[0].brief).toContain("- Ship it");
    expect(tell).toHaveBeenCalledTimes(1);
    expect(tell.mock.calls[0][0]).toBe(
      "t-1: work from the canvas at .yoke/canvas/t-1/sends/20261213T090000Z-c1/ (brief.md first, canvas.png for layout). It's a snapshot: read it, not the live canvas.",
    );
  });

  it("isn't offered in a project without agents, even one found to have none only after the canvas opened", async () => {
    added("t-1", "c1", drawing);
    let none = true;
    const links = { mentions: () => [], noAgents: () => none } as unknown as ChatLinks;
    let el = await openCard("t-1", false, links);
    await openAdded(el, "c1");
    expect(sendButton(el).hidden).toBe(true);
    stopBoard();
    none = false;
    el = await openCard("t-1", false, links);
    await openAdded(el, "c1");
    expect(sendButton(el).hidden).toBe(false);
    none = true;
    sendButton(el).click();
    expect(sendButton(el).hidden).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(sends()).toHaveLength(0);
    expect(el.querySelector(".canvas-status")?.textContent).not.toContain("Concierge");
  });

  it("sends a drawing opened and not changed, and says when the Concierge wasn't told", async () => {
    added("t-1", "c1", drawing);
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    tell.mockResolvedValueOnce(false);
    sendButton(el).click();
    await vi.waitFor(() => expect(el.querySelector(".canvas-status")?.textContent).toContain("but couldn't tell the Concierge"));
    expect(sends()[0]).toMatchObject({ scene: drawing });
  });

  it("sends nothing when the drawing can't be saved, and says why", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    failSave = "disk full";
    editor.mounts[0].onChange({ text: drawing, empty: false });
    sendButton(el).click();
    await vi.waitFor(() => expect(el.querySelector(".canvas-status")?.textContent).toMatch(/^Couldn't send it/));
    expect(sends()).toHaveLength(0);
    expect(tell).not.toHaveBeenCalled();
  });

  it("sends nothing from a blank canvas, and says to draw first", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    sendButton(el).click();
    await vi.waitFor(() => expect(el.querySelector(".canvas-status")?.textContent).toBe("Couldn't send it: there's nothing on it. Draw something first."));
    expect(sends()).toHaveLength(0);
    expect(tell).not.toHaveBeenCalled();
  });

  it("closing during a Send waits for it, and stays open once to show a failure", async () => {
    added("t-1", "c1", drawing);
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    let deliver = (_: boolean) => {};
    tell.mockImplementationOnce(() => new Promise<boolean>((r) => (deliver = r)));
    sendButton(el).click();
    await vi.waitFor(() => expect(tell).toHaveBeenCalledTimes(1));
    canvasToggle(el, true).click();
    await new Promise((r) => setTimeout(r, 0));
    expect(editor.mounts[0].destroyed).toBe(false);
    deliver(false);
    await vi.waitFor(() => expect(el.querySelector(".canvas-status")?.textContent).toContain("but couldn't tell the Concierge"));
    expect(editor.mounts[0].destroyed).toBe(false);
    canvasToggle(el, true).click();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
  });

  it("closes over a Send that failed earlier, once its failure was shown", async () => {
    added("t-1", "c1", drawing);
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    tell.mockResolvedValueOnce(false);
    sendButton(el).click();
    await vi.waitFor(() => expect(el.querySelector(".canvas-status")?.textContent).toContain("but couldn't tell the Concierge"));
    canvasToggle(el, true).click();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
  });

  it("isn't offered on a canvas not added yet", async () => {
    const el = await openCard("t-1");
    canvasToggle(el).click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    expect(sendButton(el).hidden).toBe(true);
  });
});

describe("a card's canvases in a room", () => {
  const box = { id: "box", version: 1, versionNonce: 1, type: "rectangle", x: 0, y: 0, width: 10, height: 10 };

  it("on the host's Mac, an added canvas is shared live and still saved by its editor; a new one isn't shared", async () => {
    hosting = true;
    added("t-1", "c1", JSON.stringify({ type: "excalidraw", elements: [box], files: {} }));
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    expect(JSON.parse(editor.mounts[0].initial!).elements.map((e: { id: string }) => e.id)).toEqual(["box"]);
    expect(editor.mounts[0].link).toBeDefined();
    editor.mounts[0].link!.edit([{ ...box, version: 2 }], {});
    editor.mounts[0].onChange({ text: "edited", empty: false });
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("room_canvas_send", { id: "p1", parts: [expect.objectContaining({ doc: "t-1/c1", op: "update" })] }));
    canvasToggle(el, true).click();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
    expect(saves()).toEqual([{ id: "p1", bead: "t-1", canvas: "c1", scene: "edited", empty: false, linked: true }]);
    canvasToggle(el).click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(2));
    expect(editor.mounts[1].link).toBeUndefined();
  });

  it("on the host's Mac, a canvas added while a room is open opens again shared live", async () => {
    hosting = true;
    // A guest asked which canvases the task has just before: none then.
    const { CanvasRoom } = await import("./canvas/canvasSync");
    const { hostTake } = await import("./canvas/live");
    const asked = new Promise<Part[]>((r) => void new CanvasRoom({ send: async (parts) => r(parts) }, "guest").canvases("t-1", 50));
    const parts = (await asked).map((p) => ({ ...p, from: "m1" }));
    await hostTake("p1", (async (cmd: string, a: Record<string, unknown>) => (cmd === "room_canvas_take" ? { parts, cursors: [] } : call(cmd, a))) as never);
    const el = await openCard("t-1");
    canvasToggle(el).click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    expect(editor.mounts[0].link).toBeUndefined();
    editor.mounts[0].onChange({ text: JSON.stringify({ type: "excalidraw", elements: [box], files: {} }), empty: false });
    addButton(el).click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(2), { timeout: 5000 });
    expect(editor.mounts[0].destroyed).toBe(true);
    expect(editor.mounts[1].link).toBeDefined();
    expect(JSON.parse(editor.mounts[1].initial!).elements.map((e: { id: string }) => e.id)).toEqual(["box"]);
  });

  it("on a guest's Mac, lists the host's canvases, opens one shared live, and never reads or writes a file", async () => {
    const { CanvasRoom } = await import("./canvas/canvasSync");
    const { guestTake } = await import("./canvas/live");
    const toGuest: Part[] = [];
    const host = new CanvasRoom(
      { send: async (parts) => void toGuest.push(...parts) },
      "host",
      async () => JSON.stringify({ type: "excalidraw", elements: [box], files: {} }),
      undefined,
      undefined,
      true,
      async (b) => (b === "t-1" ? ["c1", "c2"] : []),
    );
    hostAnswers = async (parts) => {
      await host.receive(parts.map((p) => ({ ...p, from: "m1" })));
      await new Promise((r) => setTimeout(r, 0));
      await guestTake("r1", (async () => ({ parts: toGuest.splice(0), resync: false, cursors: [] })) as never);
    };
    const el = await openCard("t-1", true);
    expect(canvasToggle(el)).toBeNull();
    await vi.waitFor(() => expect(el.querySelector(".drawer .canvases h3")?.textContent).toBe("Sketches (2)"));
    el.querySelector<HTMLElement>('.canvas-thumb[data-canvas="c2"]')!.click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    expect(el.querySelector(".canvas-status")?.textContent).toBe("Shared live with the project. The project owner's Mac keeps the file.");
    expect(addButton(el).hidden).toBe(true);
    const drawn: unknown[] = [];
    editor.mounts[0].link!.onRemote((els) => drawn.push(...els));
    await vi.waitFor(() => expect(drawn).toEqual([box]));
    editor.mounts[0].onChange({ text: "guest edit", empty: false });
    document.body.append(el);
    try {
      el.querySelector<HTMLButtonElement>(".canvas-panel button.close")!.click();
      await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
      expect(document.activeElement).toBe(el.querySelector(".drawer button.close"));
    } finally { el.remove(); }
    const cmds = call.mock.calls.map((c) => c[0]);
    expect(cmds).not.toContain("canvas_load");
    expect(cmds).not.toContain("canvas_save");
    expect(call).toHaveBeenCalledWith("guest_canvas_send", { id: "r1", parts: [expect.objectContaining({ doc: "t-1/c2", op: "sync1" })] });
  });

  it("on a guest's Mac, Send to agents asks the host, which snapshots its own copy", async () => {
    const { CanvasRoom } = await import("./canvas/canvasSync");
    const { guestTake } = await import("./canvas/live");
    const toGuest: Part[] = [];
    const host = new CanvasRoom(
      { send: async (parts) => void toGuest.push(...parts) },
      "host",
      async () => JSON.stringify({ type: "excalidraw", elements: [box], files: {} }),
      undefined,
      undefined,
      true,
      async (b) => (b === "t-1" ? ["c1"] : []),
    );
    hostAnswers = async (parts) => {
      await host.receive(parts.map((p) => ({ ...p, from: "m1" })));
      await new Promise((r) => setTimeout(r, 0));
      await guestTake("r1", (async () => ({ parts: toGuest.splice(0), resync: false, cursors: [] })) as never);
    };
    const el = await openCard("t-1", true);
    await vi.waitFor(() => expect(el.querySelector('.canvas-thumb[data-canvas="c1"]')).not.toBeNull());
    el.querySelector<HTMLElement>('.canvas-thumb[data-canvas="c1"]')!.click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    expect(sendButton(el).hidden).toBe(false);
    // Drawn just before Send: it reaches the host ahead of the ask, not a batch later.
    const late = { ...box, id: "late", version: 1 };
    editor.mounts[0].link!.edit([late], {});
    sendButton(el).click();
    await vi.waitFor(() => expect(el.querySelector(".canvas-status")?.textContent).toContain("Asked the project owner to send it to agents"));
    expect(call).toHaveBeenCalledWith("guest_canvas_ask", { id: "r1", bead: "t-1", canvas: "c1", drew: expect.stringMatching(/^\d+:[1-9]\d*$/) });
    const order = call.mock.calls.map((c) => (c[0] === "guest_canvas_send" ? (c[1] as { parts: Part[] }).parts[0].op : c[0]));
    expect(order.lastIndexOf("update")).toBeGreaterThan(-1);
    expect(order.lastIndexOf("update")).toBeLessThan(order.indexOf("guest_canvas_ask"));
    expect((await host.open("t-1/c1")).elements.has("late")).toBe(true);
    // It says how far this window's own edits go: the host has them, and not one more.
    const { drew } = call.mock.calls.find((c) => c[0] === "guest_canvas_ask")![1] as { drew: string };
    const [client, clock] = drew.split(":").map(Number);
    const copy = await host.open("t-1/c1");
    expect([copy.has(drew), copy.has(`${client}:${clock + 1}`)]).toEqual([true, false]);
    const whole = host.caughtUp("t-1/c1", "m1", drew);
    await hostAnswers([]);
    expect(await Promise.race([whole, new Promise((r) => setTimeout(() => r("no answer"), 1_000))])).toBe(true);
    const cmds = call.mock.calls.map((c) => c[0]);
    expect(cmds).not.toContain("canvas_send");
  });
});

describe("Share and Export on a canvas", () => {
  const shareButton = (el: HTMLElement) => el.querySelector<HTMLButtonElement>(".canvas-panel .share-canvas")!;
  const exportItem = (el: HTMLElement, label: string) => {
    el.querySelector<HTMLButtonElement>(".canvas-panel .export-canvas")!.click();
    [...el.querySelectorAll<HTMLButtonElement>(".export-menu button")].find((b) => b.textContent === label)!.click();
  };
  const exports = () => call.mock.calls.filter((c) => c[0] === "canvas_export").map((c) => c[1] as Record<string, unknown>);

  it("Share is on the host's added canvas and opens Invite people for that card; not on a new one or a guest's", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    canvasToggle(el).click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    expect(shareButton(el).hidden).toBe(true);
    canvasToggle(el, true).click();
    await openAdded(el, "c1");
    expect(shareButton(el).hidden).toBe(false);
    shareButton(el).click();
    await vi.waitFor(() => expect(dialogs.openDialog).toHaveBeenCalledWith("invite", "p1", "t-1", "c1"));
  });

  it("Export hands what's drawn to the backend's save panel as a picture or an .excalidraw file, and says where it went", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    const status = () => el.querySelector(".canvas-status")!.textContent;
    const exportButton = el.querySelector(".export-canvas")!;
    expect(exportButton.getAttribute("aria-label")).toBe("Export");
    expect(exportButton.getAttribute("title")).toBe("Export");
    expect(exportButton.textContent?.trim()).toBe("");
    expect(exportButton.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    picked.next = ["/Users/a/t-1-c1.png", "/Users/a/t-1-c1.excalidraw", null];
    exportItem(el, "Picture (.png)");
    await vi.waitFor(() => expect(status()).toBe("Exported to /Users/a/t-1-c1.png"));
    expect(exports()[0]).toEqual({ name: "t-1-c1.png", png: btoa("png") });
    exportItem(el, "Excalidraw file (.excalidraw)");
    await vi.waitFor(() => expect(status()).toBe("Exported to /Users/a/t-1-c1.excalidraw"));
    expect(exports()[1]).toEqual({ name: "t-1-c1.excalidraw", scene: '{"type":"excalidraw","elements":[]}' });
    // Cancelled in the panel: nothing more is said.
    exportItem(el, "Picture (.png)");
    await vi.waitFor(() => expect(exports()).toHaveLength(3));
    await new Promise((r) => setTimeout(r, 10));
    expect(status()).toBe("Exported to /Users/a/t-1-c1.excalidraw");
  });

  it("the Export menu closes on a click elsewhere or Escape", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    const menu = () => el.querySelector<HTMLElement>(".export-menu")!;
    el.querySelector<HTMLButtonElement>(".export-canvas")!.click();
    expect(menu().hidden).toBe(false);
    // A press inside the menu leaves it open; one anywhere else on the page closes it.
    menu().dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(menu().hidden).toBe(false);
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(menu().hidden).toBe(true);
    el.querySelector<HTMLButtonElement>(".export-canvas")!.click();
    // Escape with nothing focused in the panel.
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(menu().hidden).toBe(true);
  });

  it("the Export menu takes focus as it opens, and Escape gives it back to the button", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    if (!el.isConnected) document.body.append(el);
    const opens = el.querySelector<HTMLButtonElement>(".export-canvas")!;
    opens.click();
    expect(opens.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement?.textContent).toBe("Picture (.png)");
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.activeElement).toBe(opens);
    expect(opens.getAttribute("aria-expanded")).toBe("false");
  });

  it("a guest invited from a card's second canvas lands on that canvas; one the host doesn't list opens the first", async () => {
    const { guestTake } = await import("./canvas/live");
    const { CanvasRoom } = await import("./canvas/canvasSync");
    const toGuest: Part[] = [];
    const host = new CanvasRoom({ send: async (parts) => void toGuest.push(...parts) }, "host", async () => null, undefined, undefined, true, async (b) => (b === "t-1" ? ["k1", "k2"] : []));
    hostAnswers = async (parts) => {
      await host.receive(parts.map((p) => ({ ...p, from: "m1" })));
      await new Promise((r) => setTimeout(r, 0));
      await guestTake("r1", (async () => ({ parts: toGuest.splice(0), resync: false, cursors: [] })) as never);
    };
    // Ids no other test opens: a guest's live canvas stays joined across boards.
    const opened = () => call.mock.calls.filter((c) => c[0] === "guest_canvas_send").flatMap((c) => (c[1] as { parts: { doc: string; op: string }[] }).parts).filter((p) => p.op === "sync1").map((p) => p.doc);
    for (const [canvas, doc] of [["k2", "t-1/k2"], ["k9", "t-1/k1"]]) {
      call.mockClear();
      landOn("t-1", true, canvas);
      boardView({ ...proj, id: "r1", folder: "" }, call as never, true, tell);
      await vi.waitFor(() => expect(opened()).toEqual([doc]));
      stopBoard();
    }
  });

  it("a guest invited to a card lands on it with its canvas open; an unknown card leaves them on the board", async () => {
    const { guestTake } = await import("./canvas/live");
    const { CanvasRoom } = await import("./canvas/canvasSync");
    const toGuest: Part[] = [];
    const host = new CanvasRoom({ send: async (parts) => void toGuest.push(...parts) }, "host", async () => null, undefined, undefined, true, async (b) => (b === "t-1" ? ["c1"] : []));
    hostAnswers = async (parts) => {
      await host.receive(parts.map((p) => ({ ...p, from: "m1" })));
      await new Promise((r) => setTimeout(r, 0));
      await guestTake("r1", (async () => ({ parts: toGuest.splice(0), resync: false, cursors: [] })) as never);
    };
    landOn("t-1");
    let el = boardView({ ...proj, id: "r1", folder: "" }, call as never, true, tell);
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    expect(el.querySelector(".drawer .chip")?.querySelector(".pill-id")?.textContent).toBe("task-1");
    // The room is the host's to invite to.
    expect(el.querySelector<HTMLElement>(".share-canvas")!.hidden).toBe(true);
    stopBoard();
    // The guest's first list can be empty, before the host's snapshot: the landing waits for it.
    const all = beads;
    beads = [];
    landOn("t-1");
    el = boardView({ ...proj, id: "r1", folder: "" }, call as never, true, tell);
    await vi.waitFor(() => expect(el.querySelector(".lanes")).not.toBeNull());
    beads = all;
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(2));
    stopBoard();
    landOn("nope-9");
    el = boardView({ ...proj, id: "r1", folder: "" }, call as never, true, tell);
    await vi.waitFor(() => expect(el.querySelector(".lanes")).not.toBeNull());
    await new Promise((r) => setTimeout(r, 10));
    expect(el.querySelector(".drawer")).toBeNull();
    expect(editor.mounts).toHaveLength(2);
    // Going back to a card (⌘←) opens it, not the canvas an invite would.
    stopBoard();
    landOn("t-1", false);
    el = boardView({ ...proj, id: "r1", folder: "" }, call as never, true, tell);
    await vi.waitFor(() => expect(el.querySelector(".drawer .chip .pill-id")?.textContent).toBe("task-1"));
    await new Promise((r) => setTimeout(r, 10));
    expect(editor.mounts).toHaveLength(2);
  });

  it("says when the card to land on isn't there: at once with no tasks at all, but a guest's empty list waits for the host's", async () => {
    const all = beads;
    beads = [];
    const missed = vi.fn();
    landOn("t-1", false, null, missed);
    boardView(proj, call as never, false, tell);
    await vi.waitFor(() => expect(missed).toHaveBeenCalledTimes(1));
    stopBoard();
    landOn("nope-9", false, null, missed);
    const el = boardView({ ...proj, id: "r1", folder: "" }, call as never, true, tell);
    await vi.waitFor(() => expect(el.querySelector(".lanes")).not.toBeNull());
    await new Promise((r) => setTimeout(r, 10));
    expect(missed).toHaveBeenCalledTimes(1);
    beads = all;
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(missed).toHaveBeenCalledTimes(2));
  });
});


describe("task and epic Sketch workspaces", () => {
  it.each(["t-1", "e-1"])("opens %s in the shared full-window workspace", async (id) => {
    const el = await openCard(id);
    canvasToggle(el).click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    const workspace = el.querySelector('.canvas-panel')!;
    expect(workspace.classList.contains("sketch-workspace")).toBe(true);
    expect(workspace.getAttribute("aria-modal")).toBe("true");
  });

  it.each(["t-1", "e-1"])("opens %s as the full-window Sketch and returns to its card", async (id) => {
    const el = await openCard(id);
    const toggle = el.querySelector<HTMLButtonElement>('.task-canvas-toggle')!;
    expect(toggle.textContent).toBe("Sketch");
    expect(toggle.getAttribute("aria-label")).toBe("Sketch");
    toggle.click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    const workspace = el.querySelector('.canvas-panel')!;
    expect(workspace.getAttribute("aria-label")).toBe(`Sketch for ${id}`);
    canvasToggle(el, true).click();
    await vi.waitFor(() => expect(el.querySelector('.canvas-panel')).toBeNull());
    expect(el.querySelector('.drawer')?.hasAttribute('hidden')).toBe(false);
  });
});


it.each(["Escape", "X"])("%s from the Sketch header returns to the card through its save checks", async (how) => {
  const el = await openCard("t-1");
  document.body.append(el);
  try {
    canvasToggle(el).click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    editor.mounts[0].onChange({ text: "unsaved drawing", empty: false });
    const escape = () => how === "X" ? el.querySelector<HTMLButtonElement>(".canvas-panel button.close")!.click()
      : canvasToggle(el, true).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    escape();
    await vi.waitFor(() => expect(el.querySelector('.canvas-status')?.textContent).toContain("Not added yet"));
    expect(el.querySelector('.canvas-panel')).not.toBeNull();
    editor.mounts[0].onChange({ text: "", empty: true });
    escape();
    await vi.waitFor(() => expect(el.querySelector('.canvas-panel')).toBeNull());
    expect(el.querySelector('.drawer')?.hasAttribute('hidden')).toBe(false);
    expect(document.activeElement).toBe(canvasToggle(el));
  } finally { el.remove(); }
});
