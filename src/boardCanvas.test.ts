// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanvasScene } from "./canvas/adapter";

// A stand-in editor: records mounts and lets a test draw.
const editor = vi.hoisted(() => ({
  mounts: [] as { initial: string | null; onChange: (s: CanvasScene) => void; destroyed: boolean }[],
}));
vi.mock("./canvas/adapter", () => ({
  loadAdapter: async () => ({
    mount: (host: HTMLElement, initial: string | null, onChange: (s: CanvasScene) => void) => {
      const m = { initial, onChange, destroyed: false };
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
const call = vi.fn(async (cmd: string, a: Record<string, unknown> = {}) => {
  if (cmd === "beads_list") return beads;
  if (cmd === "bead_show") return { bead: beads.find((b) => b.id === a.bead), comments: [] };
  if (cmd === "canvas_load") {
    const s = scenes[a.bead as string];
    if (s instanceof Error) throw { kind: "failed", message: s.message };
    return s ?? null;
  }
  if (cmd === "canvas_save") {
    await gate;
    scenes[a.bead as string] = a.scene as string;
    return "created";
  }
  throw new Error(`unexpected ${cmd}`);
});

beforeEach(() => {
  editor.mounts = [];
  scenes = {};
  gate = Promise.resolve();
  beads = [bead("t-1", "task"), bead("e-1", "epic"), bead("b-1", "bug")];
  call.mockClear();
});
afterEach(() => stopBoard());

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
  it("is on the host's epics and tasks, not on other kinds or a guest's cards", async () => {
    expect(tabs(await openCard("t-1"))).toEqual(["Details", "Canvas"]);
    stopBoard();
    expect(tabs(await openCard("e-1"))).toEqual(["Details", "Canvas"]);
    stopBoard();
    expect(tabs(await openCard("b-1"))).toEqual([]);
    stopBoard();
    expect(tabs(await openCard("t-1", true))).toEqual([]);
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
    expect(call).toHaveBeenCalledWith("canvas_save", { id: "p1", bead: "t-1", scene: '{"type":"excalidraw","elements":[{}]}', empty: false });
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

  it("reopens only after the last close's save has landed, and hides at once", async () => {
    let land = () => {};
    gate = new Promise<void>((r) => (land = r));
    const el = await openCard("t-1");
    tab(el, "Canvas").click();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(1));
    editor.mounts[0].onChange({ text: "drawn", empty: false });
    tab(el, "Details").click();
    expect(el.querySelector(".canvas-panel")).toBeNull();
    tab(el, "Canvas").click();
    await new Promise((r) => setTimeout(r, 20));
    expect(editor.mounts).toHaveLength(1);
    land();
    await vi.waitFor(() => expect(editor.mounts).toHaveLength(2));
    expect(editor.mounts[1].initial).toBe("drawn");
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
