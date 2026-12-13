// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanvasLink, CanvasScene } from "./canvas/adapter";

// A stand-in editor: records mounts and lets a test draw.
const editor = vi.hoisted(() => ({
  mounts: [] as { initial: string | null; onChange: (s: CanvasScene) => void; link?: CanvasLink; destroyed: boolean }[],
}));
vi.mock("./canvas/adapter", () => ({
  loadAdapter: async () => ({
    mount: (host: HTMLElement, initial: string | null, onChange: (s: CanvasScene) => void, link?: CanvasLink) => {
      const m = { initial, onChange, link, destroyed: false };
      editor.mounts.push(m);
      host.append(Object.assign(document.createElement("div"), { className: "fake-editor" }));
      return { destroy: () => (m.destroyed = true) };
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
let scenes: Record<string, string | Error> = {};
/** A save waits for this before it lands. */
let gate: Promise<void> = Promise.resolve();
/** Every save fails with this, when set. */
let failSave = "";
/** The host has a room open for the project. */
let hosting = false;
const call = vi.fn(async (cmd: string, a: Record<string, unknown> = {}) => {
  if (cmd === "beads_list") return beads;
  if (cmd === "bead_show") return { bead: beads.find((b) => b.id === a.bead), comments: [] };
  if (cmd === "canvas_load") {
    const s = scenes[a.bead as string];
    if (s instanceof Error) throw { kind: "failed", message: s.message };
    return s ?? null;
  }
  if (cmd === "room_view") return hosting ? { online: true, hold: false, members: [], held: [] } : null;
  if (cmd === "room_canvas_send" || cmd === "guest_canvas_send") return null;
  if (cmd === "canvas_save") {
    await gate;
    if (failSave) throw { kind: "failed", message: failSave };
    scenes[a.bead as string] = a.scene as string;
    return a.linked ? "updated" : "linked";
  }
  throw new Error(`unexpected ${cmd}`);
});

beforeEach(() => {
  editor.mounts = [];
  scenes = {};
  gate = Promise.resolve();
  failSave = "";
  hosting = false;
  beads = [bead("t-1", "task"), bead("e-1", "epic"), bead("b-1", "bug")];
  call.mockClear();
});
afterEach(() => {
  stopBoard();
  vi.restoreAllMocks();
});

async function openCard(id: string, room = false) {
  const el = boardView(room ? { ...proj, id: "r1", folder: "" } : proj, call as never, room);
  await vi.waitFor(() => expect(el.querySelector(".lanes")).not.toBeNull());
  await openBead(id);
  await vi.waitFor(() => expect(el.querySelector(".drawer h2, .drawer .title-edit")).not.toBeNull());
  return el;
}

const tabs = (el: HTMLElement) => [...el.querySelectorAll(".drawer .bead-tabs [role=tab]")].map((t) => t.textContent);
const tab = (el: HTMLElement, name: string) =>
  [...el.querySelectorAll<HTMLElement>(".bead-tabs [role=tab]")].filter((t) => t.textContent === name).at(-1)!;

describe("a card's Canvas tab", () => {
  it("is on epics and tasks, a guest's included, not on other kinds", async () => {
    expect(tabs(await openCard("t-1"))).toEqual(["Details", "Canvas"]);
    stopBoard();
    expect(tabs(await openCard("e-1"))).toEqual(["Details", "Canvas"]);
    stopBoard();
    expect(tabs(await openCard("b-1"))).toEqual([]);
    stopBoard();
    expect(tabs(await openCard("t-1", true))).toEqual(["Details", "Canvas"]);
  });

  it("on a guest's Mac is shared live, asks the host for the canvas, and never reads or writes a file", async () => {
    const el = await openCard("t-1", true);
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    expect(editor.mounts[0].link).toBeDefined();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("guest_canvas_send", { parts: [expect.objectContaining({ doc: "t-1", op: "sync1" })] }));
    editor.mounts[0].onChange({ text: '{"type":"excalidraw","elements":[{}]}', empty: false });
    expect(el.querySelector(".canvas-status")?.textContent).toBe("Shared live with the room. The host's Mac keeps the file.");
    editor.mounts[0].link!.edit([{ id: "x", version: 1, versionNonce: 1, type: "rectangle", x: 0, y: 0, width: 10, height: 10 }], {});
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("guest_canvas_send", { parts: [expect.objectContaining({ doc: "t-1", op: "update" })] }));
    el.querySelector<HTMLElement>(".canvas-panel button.close")!.click();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
    const used = call.mock.calls.map((c) => c[0]);
    expect(used).not.toContain("canvas_load");
    expect(used).not.toContain("canvas_save");
  });

  it("on the host's Mac with a room open is shared live, and still saved by its tab", async () => {
    hosting = true;
    scenes["t-1"] = '{"type":"excalidraw","elements":[{"id":"a","version":1,"versionNonce":1,"type":"rectangle","x":0,"y":0,"width":10,"height":10}]}';
    const el = await openCard("t-1");
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    expect(editor.mounts[0].link).toBeDefined();
    expect(JSON.parse(editor.mounts[0].initial!).elements.map((e: { id: string }) => e.id)).toEqual(["a"]);
    editor.mounts[0].link!.edit([{ id: "b", version: 1, versionNonce: 1, type: "rectangle", x: 0, y: 0, width: 10, height: 10 }], {});
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("room_canvas_send", { id: "p1", parts: [expect.objectContaining({ doc: "t-1", op: "update" })] }));
    editor.mounts[0].onChange({ text: '{"type":"excalidraw","elements":[{}]}', empty: false });
    el.querySelector<HTMLElement>(".canvas-panel button.close")!.click();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
    expect(call.mock.calls.filter((c) => c[0] === "canvas_save")).toHaveLength(1);
  });

  it("opens the saved scene in the editor", async () => {
    scenes["t-1"] = '{"type":"excalidraw","elements":[]}';
    const el = await openCard("t-1");
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    expect(editor.mounts[0].initial).toBe(scenes["t-1"]);
    expect(call).toHaveBeenCalledWith("canvas_load", { id: "p1", bead: "t-1" });
    expect(el.querySelector(".canvas-panel [aria-selected=true]")?.textContent).toBe("Canvas");
  });

  it("keeps the same editor across board refreshes", async () => {
    const el = await openCard("t-1");
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(el.querySelector(".fake-editor")).not.toBeNull());
    const node = el.querySelector(".fake-editor");
    beads = [...beads, bead("t-2", "task")];
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(el.querySelector('[data-bead-id="t-2"]')).not.toBeNull());
    expect(editor.mounts).toHaveLength(1);
    expect(el.querySelector(".fake-editor")).toBe(node);
    expect(el.contains(node)).toBe(true);
  });

  it("saves an unsaved edit when the canvas closes, and takes the editor down", async () => {
    const el = await openCard("t-1");
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    editor.mounts[0].onChange({ text: '{"type":"excalidraw","elements":[{}]}', empty: false });
    el.querySelector<HTMLElement>(".canvas-panel button.close")!.click();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
    expect(call).toHaveBeenCalledWith("canvas_save", { id: "p1", bead: "t-1", scene: '{"type":"excalidraw","elements":[{}]}', empty: false, linked: false });
    expect(el.querySelector(".canvas-panel")).toBeNull();
    expect(el.querySelector(".drawer")).toBeNull();
  });

  it("goes back to Details on the Details tab, saving first", async () => {
    const el = await openCard("t-1");
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    editor.mounts[0].onChange({ text: "{}", empty: false });
    tab(el, "Details").click();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
    expect(call.mock.calls.filter((c) => c[0] === "canvas_save")).toHaveLength(1);
    expect(el.querySelector(".canvas-panel")).toBeNull();
    expect(el.querySelector(".drawer")).not.toBeNull();
  });

  it("never draws a scene it couldn't read, so it can't save over it", async () => {
    scenes["t-1"] = new Error("permission denied");
    const el = await openCard("t-1");
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(el.querySelector(".canvas-panel")?.textContent).toContain("Couldn't open this canvas: permission denied"));
    expect(editor.mounts).toHaveLength(0);
  });

  it("stays open until its last save lands, so a reopen reads what was saved", async () => {
    let land = () => {};
    gate = new Promise<void>((r) => (land = r));
    const el = await openCard("t-1");
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    editor.mounts[0].onChange({ text: "drawn", empty: false });
    tab(el, "Details").click();
    await vi.waitFor(() => expect(el.querySelector(".canvas-status")?.textContent).toBe("Saving…"));
    expect(editor.mounts[0].destroyed).toBe(false);
    land();
    await vi.waitFor(() => expect(el.querySelector(".canvas-panel")).toBeNull());
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(2));
    expect(editor.mounts[1].initial).toBe("drawn");
  });

  it("keeps the canvas open, saying why, when its last save fails; Close without saving drops it", async () => {
    failSave = "disk full";
    const el = await openCard("t-1");
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    editor.mounts[0].onChange({ text: "drawn", empty: false });
    el.querySelector<HTMLElement>(".canvas-panel button.close")!.click();
    await vi.waitFor(() => expect(el.querySelector(".canvas-status")?.textContent).toContain("Couldn't save: disk full"));
    expect(editor.mounts[0].destroyed).toBe(false);
    expect(el.querySelector(".drawer")).not.toBeNull();
    const before = call.mock.calls.filter((c) => c[0] === "canvas_save").length;
    el.querySelector<HTMLElement>(".canvas-panel button.discard")!.click();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
    expect(el.querySelector(".canvas-panel")).toBeNull();
    expect(call.mock.calls.filter((c) => c[0] === "canvas_save").length).toBe(before);
  });

  it("links a bead without the canvas label once, and never one that has it", async () => {
    beads = [{ ...bead("t-1", "task"), labels: ["canvas"] }, bead("t-2", "task")];
    const saves = () => call.mock.calls.filter((c) => c[0] === "canvas_save").map((c) => [(c[1] as { bead: string }).bead, (c[1] as { linked: boolean }).linked]);
    let el = await openCard("t-1");
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    editor.mounts[0].onChange({ text: "a", empty: false });
    tab(el, "Details").click();
    await vi.waitFor(() => expect(el.querySelector(".canvas-panel")).toBeNull());
    stopBoard();
    el = await openCard("t-2");
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(2));
    editor.mounts[1].onChange({ text: "b", empty: false });
    await vi.waitFor(() => expect(saves()).toHaveLength(2), { timeout: 3000 });
    editor.mounts[1].onChange({ text: "c", empty: false });
    tab(el, "Details").click();
    await vi.waitFor(() => expect(el.querySelector(".canvas-panel")).toBeNull());
    expect(saves()).toEqual([["t-1", true], ["t-2", false], ["t-2", true]]);
  });

  it("lets a board that is going away close a canvas whose save failed", async () => {
    failSave = "host offline";
    const el = await openCard("t-1");
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    editor.mounts[0].onChange({ text: "drawn", empty: false });
    el.querySelector<HTMLElement>(".canvas-panel button.close")!.click();
    await vi.waitFor(() => expect(el.querySelector(".canvas-panel button.discard")?.hasAttribute("hidden")).toBe(false));
    stopBoard();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
  });

  it("saves an unsaved edit when the page goes away, though it still reads as visible", async () => {
    const el = await openCard("t-1");
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    editor.mounts[0].onChange({ text: "drawn", empty: false });
    expect(document.visibilityState).toBe("visible");
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(call.mock.calls.filter((c) => c[0] === "canvas_save")).toHaveLength(1));
  });

  it("saves when the page is hidden, not when it becomes visible, and a closed canvas stops listening", async () => {
    const saves = () => call.mock.calls.filter((c) => c[0] === "canvas_save").length;
    const visibility = vi.spyOn(document, "visibilityState", "get");
    const added = { win: vi.spyOn(window, "addEventListener"), doc: vi.spyOn(document, "addEventListener") };
    const removed = { win: vi.spyOn(window, "removeEventListener"), doc: vi.spyOn(document, "removeEventListener") };
    const handler = (spy: typeof added.win | typeof added.doc, type: string) => spy.mock.calls.find((c) => c[0] === type)?.[1];
    const el = await openCard("t-1");
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    editor.mounts[0].onChange({ text: "a", empty: false });
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    // A visible page saves on the edit's own one-second debounce, not at once.
    await new Promise((r) => setTimeout(r, 0));
    expect(saves()).toBe(0);
    await vi.waitFor(() => expect(saves()).toBe(1), { timeout: 2000 });
    const debounced = Date.now();
    editor.mounts[0].onChange({ text: "b", empty: false });
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(saves()).toBe(2));
    expect(Date.now() - debounced).toBeLessThan(500);
    tab(el, "Details").click();
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
    const onHide = handler(added.doc, "visibilitychange");
    const onLeave = handler(added.win, "pagehide");
    expect(onHide).toBeDefined();
    expect(onLeave).toBeDefined();
    expect(removed.doc).toHaveBeenCalledWith("visibilitychange", onHide);
    expect(removed.win).toHaveBeenCalledWith("pagehide", onLeave);
  });

  it("closes the canvas when another card opens", async () => {
    const el = await openCard("t-1");
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    await openBead("e-1");
    await vi.waitFor(() => expect(editor.mounts[0].destroyed).toBe(true));
    expect(el.querySelector(".canvas-panel")).toBeNull();
  });
});
