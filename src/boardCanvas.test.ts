// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanvasScene } from "./canvas/adapter";

// A stand-in editor: records mounts and lets a test draw.
const editor = vi.hoisted(() => ({
  mounts: [] as { initial: string | null; onChange: (s: CanvasScene) => void; destroyed: boolean }[],
  previews: [] as string[],
  /** Pictures wait for this before they're drawn. */
  drawn: Promise.resolve() as Promise<void>,
  /** Thumbnails of scenes whose text starts with this fail. */
  breaks: "",
}));
vi.mock("./canvas/adapter", () => ({
  loadAdapter: async () => ({
    mount: (host: HTMLElement, initial: string | null, onChange: (s: CanvasScene) => void) => {
      const m = { initial, onChange, destroyed: false };
      editor.mounts.push(m);
      host.append(Object.assign(document.createElement("div"), { className: "fake-editor" }));
      return { destroy: () => (m.destroyed = true) };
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

import { boardView, openBead, stopBoard } from "./board";
import type { Project } from "./logic";

const proj: Project = { id: "p1", name: "Yoke", folder: "/work/yoke", kitchen: { host: "local", name: "kitchen" } };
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
const call = vi.fn(async (cmd: string, a: Record<string, unknown> = {}) => {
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
    if (failSave) throw { kind: "failed", message: failSave };
    scenes[key] = a.scene as string;
    if (a.linked) return "updated";
    (comments[a.bead as string] ??= []).push({ author: "Pat", text: `Canvas: .yoke/canvas/${key}.excalidraw (drawn in Yoke; opens in Excalidraw).`, created_at: null });
    return "linked";
  }
  if (cmd === "canvas_picture") return null;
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

async function openCard(id: string, room = false) {
  const el = boardView(room ? { ...proj, id: "r1", folder: "" } : proj, call as never, room, tell);
  await vi.waitFor(() => expect(el.querySelector(".lanes")).not.toBeNull());
  await openBead(id);
  await vi.waitFor(() => expect(el.querySelector(".drawer h2, .drawer .title-edit")).not.toBeNull());
  return el;
}

const tabs = (el: HTMLElement) => [...el.querySelectorAll(".drawer .bead-tabs [role=tab]")].map((t) => t.textContent);
const tab = (el: HTMLElement, name: string) =>
  [...el.querySelectorAll<HTMLElement>(".bead-tabs [role=tab]")].filter((t) => t.textContent === name).at(-1)!;
const saves = () => call.mock.calls.filter((c) => c[0] === "canvas_save").map((c) => c[1] as Record<string, unknown>);
const pictures = () => call.mock.calls.filter((c) => c[0] === "canvas_picture").map((c) => (c[1] as { png: string | null }).png);
const addButton = (el: HTMLElement) => el.querySelector<HTMLButtonElement>(".canvas-panel .add-canvas")!;

/** Open `canvas`, already added to `id`, from its picture above the comments. */
async function openAdded(el: HTMLElement, canvas: string) {
  await vi.waitFor(() => expect(el.querySelector(`.canvas-thumb[data-canvas="${canvas}"]`)).not.toBeNull());
  const before = editor.mounts.length;
  el.querySelector<HTMLElement>(`.canvas-thumb[data-canvas="${canvas}"]`)!.click();
  await vi.waitFor(() => expect(editor.mounts).toHaveLength(before + 1));
}

describe("a card's Canvas tab", () => {
  it("is on the host's epics and tasks, not on other kinds or a guest's cards", async () => {
    expect(tabs(await openCard("t-1"))).toEqual(["Details", "Canvas"]);
    stopBoard();
    expect(tabs(await openCard("e-1"))).toEqual(["Details", "Canvas"]);
    stopBoard();
    expect(tabs(await openCard("b-1"))).toEqual([]);
    stopBoard();
    expect(tabs(await openCard("t-1", true))).toEqual([]);
  });

  it("opens a new, blank canvas each time, though the card has one already", async () => {
    added("t-1", "old", '{"type":"excalidraw","elements":[{"id":"x"}]}');
    const el = await openCard("t-1");
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    expect(editor.mounts[0].initial).toBeNull();
    expect(call.mock.calls.some((c) => c[0] === "canvas_load" && (c[1] as { canvas: string }).canvas !== "old")).toBe(false);
    expect(el.querySelector(".canvas-panel [aria-selected=true]")?.textContent).toBe("Canvas");
    tab(el, "Details").click();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(2));
    expect(editor.mounts[1].initial).toBeNull();
  });

  it("saves nothing until it's added; Add to task is ready once something is drawn", async () => {
    const el = await openCard("t-1");
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    expect(addButton(el).textContent).toBe("Add to task");
    expect(addButton(el).disabled).toBe(true);
    editor.mounts[0].onChange({ text: "drawn", empty: false });
    expect(addButton(el).disabled).toBe(false);
    editor.mounts[0].onChange({ text: "erased", empty: true });
    expect(addButton(el).disabled).toBe(true);
    await new Promise((r) => setTimeout(r, 1200));
    expect(saves()).toEqual([]);
  });

  it("says Add to epic on an epic", async () => {
    const el = await openCard("e-1");
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    expect(addButton(el).textContent).toBe("Add to epic");
  });

  it("adds it with a picture, names it in a comment the Concierge hears about, and saves later edits", async () => {
    const el = await openCard("t-1");
    tab(el, "Canvas").click();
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
    tab(el, "Canvas").click();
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
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    tab(el, "Details").click();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
    expect(saves()).toEqual([]);
  });
});

describe("a card's added canvases", () => {
  it("show as pictures above its comments, one per canvas, and none on a card without any", async () => {
    added("t-1", "c1", "scene one");
    added("t-1", "c2", "scene two");
    const el = await openCard("t-1");
    await vi.waitFor(() => expect(el.querySelectorAll(".canvas-thumb img")).toHaveLength(2));
    expect(el.querySelector(".drawer .canvases h3")?.textContent).toBe("Canvases (2)");
    expect(editor.previews.sort()).toEqual(["scene one", "scene two"]);
    const order = [...el.querySelectorAll(".drawer .canvases, .drawer h3")].map((n) => n.textContent);
    expect(order.indexOf("Canvases (2)")).toBeLessThan(order.findIndex((t) => t?.startsWith("Comments")));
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
    tab(el, "Details").click();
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
      tab(el, "Canvas").click();
      await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
      editor.drawn = new Promise<void>(() => {});
      editor.mounts[0].onChange({ text: "drawn", empty: false });
      addButton(el).click();
      await vi.waitFor(() => expect(saves()).toHaveLength(1));
      await vi.waitFor(() => expect(addButton(el).hidden).toBe(true));
      // Closing waits for the picture only until drawing it gives up.
      tab(el, "Details").click();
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
    tab(el, "Details").click();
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
    tab(el, "Details").click();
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
    expect(el.querySelector(".drawer")).toBeNull();
  });

  it("never draws a scene it couldn't read, so it can't save over it", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    await vi.waitFor(() => expect(el.querySelector(".canvas-thumb img")).not.toBeNull());
    scenes["t-1/c1"] = new Error("permission denied");
    el.querySelector<HTMLElement>(".canvas-thumb")!.click();
    await vi.waitFor(() => expect(el.querySelector(".canvas-panel")?.textContent).toContain("Couldn't open this canvas: permission denied"));
    expect(editor.mounts).toHaveLength(0);
  });

  it("stays open until its last save lands, so a reopen reads what was saved", async () => {
    added("t-1", "c1");
    const el = await openCard("t-1");
    await openAdded(el, "c1");
    let land = () => {};
    gate = new Promise<void>((r) => (land = r));
    editor.mounts[0].onChange({ text: "drawn", empty: false });
    tab(el, "Details").click();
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
    await vi.waitFor(() => expect(el.querySelector(".canvas-status")?.textContent).toContain("Couldn't save: disk full"));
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
    tab(el, "Details").click();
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
