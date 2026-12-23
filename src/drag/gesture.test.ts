// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withContext } from "../context";
import { registerTextSelection } from "./textSelection";

const project = { id: "p", name: "Demo", folder: "/demo", kitchen: { host: "local", name: "demo" } };
const app = vi.hoisted(() => ({ call: vi.fn(), state: { status: new Map<string, unknown>(), role: "host", joined: null as unknown, selected: "p", mode: { kind: "view" }, view: "chat" } }));
vi.mock("../app", () => ({ selectedProject: () => project.id === app.state.selected ? project : undefined, ...app }));
const ask = vi.fn((..._args: unknown[]) => ({ el: document.createElement("div"), close: async () => {} }));
vi.mock("./popover", () => ({ openPopover: (...args: unknown[]) => ask(...args) }));
const view = vi.fn((..._args: unknown[]) => document.createElement("div"));
vi.mock("../components/attachmentViewer", () => ({ openViewer: (...args: unknown[]) => view(...args) }));
vi.mock("./selection", async (real) => ({ ...await real<typeof import("./selection")>(), pressOnText: (target: Element) => Boolean(target.closest(".plain")) }));

const picture = "data:image/png;base64,cGljdHVyZQ==";
beforeEach(() => {
  ask.mockClear();
  view.mockClear();
  app.call.mockReset().mockResolvedValue(picture);
});
afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren(); });
// Its listeners stay on the window for the whole file: install them once.
let install: Promise<void> | null = null;
const installed = () => (install ??= import("./gesture").then((m) => m.installDragToChat()));

it("a text drag, including Option-drag, copies text and asks only after its popup button is clicked", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  await installed();
  const p = document.createElement("p");
  p.className = "plain";
  p.textContent = "Hello reply text";
  document.body.append(p);
  for (const type of ["pointerdown", "mousedown"]) p.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, altKey: true, clientX: 10, clientY: 20 }));
  const range = document.createRange();
  range.setStart(p.firstChild!, 0);
  range.setEnd(p.firstChild!, 5);
  window.getSelection()!.addRange(range);
  const rect = { left: 10, top: 10, right: 60, bottom: 30, width: 50, height: 20 };
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(rect as DOMRect);
  p.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, buttons: 1, altKey: true, clientX: 60, clientY: 20 }));
  expect(document.querySelector(".yk-box")).toBeNull();
  for (const type of ["pointerup", "mouseup"]) p.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX: 60, clientY: 20 }));
  await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("Hello"));
  expect(window.getSelection()!.toString()).toBe("Hello");
  expect(ask).not.toHaveBeenCalled();
  expect(document.querySelector(".yk-copy")?.textContent).toContain("Copied");
  (document.querySelector(".yk-copy-ask") as HTMLButtonElement).click();
  expect(ask).toHaveBeenCalledTimes(1);
  expect(ask.mock.calls[0]?.[2]).toContain('"text":"Hello"');

  const host = document.createElement("div");
  host.className = "term-host";
  const screen = document.createElement("canvas");
  host.append(screen); document.body.append(host);
  registerTextSelection(host, () => "terminal output");
  for (const type of ["pointerdown", "mousedown"]) screen.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX: 20, clientY: 100 }));
  screen.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, buttons: 1, clientX: 80, clientY: 100 }));
  expect(document.querySelector(".yk-box")).toBeNull();
  for (const type of ["pointerup", "mouseup"]) screen.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX: 80, clientY: 100 }));
  await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("terminal output"));
  expect(ask).toHaveBeenCalledTimes(1);

  const blank = withContext(document.createElement("div"), { kind: "region", text: "non-text target" });
  document.body.append(blank);
  vi.spyOn(blank, "getBoundingClientRect").mockReturnValue({ left: 200, top: 200, right: 300, bottom: 260 } as DOMRect);
  blank.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 205, clientY: 205 }));
  blank.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, buttons: 1, clientX: 280, clientY: 250 }));
  expect(document.querySelector(".yk-box")).not.toBeNull();
  blank.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0, clientX: 280, clientY: 250 }));
  await vi.waitFor(() => expect(view).toHaveBeenCalledTimes(1));
  expect(view.mock.calls[0]?.[0]).toEqual({ name: "Selection", picture });
  expect(ask).toHaveBeenCalledTimes(1);
  expect(app.call).toHaveBeenCalledWith("selection_capture", { rect: { left: 205, top: 205, right: 280, bottom: 250 } });
  expect(document.querySelector(".yk-box")).toBeNull();
  const actions = view.mock.calls[0]?.[2] as { chat: (shown: string) => void; download: (shown: string) => Promise<boolean> };
  app.call.mockResolvedValueOnce(null);
  expect(await actions.download(picture)).toBe(false);
  expect(app.call).toHaveBeenLastCalledWith("canvas_export", { name: "Yoke selection.png", png: "cGljdHVyZQ==" });
  expect(ask).toHaveBeenCalledTimes(1);
  actions.chat(picture);
  expect(ask).toHaveBeenCalledTimes(2);
  expect(ask.mock.calls[1]?.[2]).toContain("non-text target");
  expect(ask.mock.calls[1]?.[4]).toBeUndefined();
  const edited = "data:image/png;base64,ZWRpdGVk";
  actions.chat(edited);
  const prepare = ask.mock.calls[2]?.[4] as ((text: string) => Promise<string>) | undefined;
  app.call.mockResolvedValueOnce("/tmp/drawing.png").mockResolvedValueOnce({ path: "/tmp/drawing.png", image: edited });
  expect(await prepare?.("Tell me about this.")).toContain(`![Yoke selection.png](${edited})`);
  expect(app.call).toHaveBeenCalledWith("drawing_save", { png: "ZWRpdGVk" });
  // Video records the same area the selection was taken from.
  app.call.mockResolvedValueOnce(180);
  (actions as unknown as { video: () => void }).video();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("screen_video_start", { rect: { left: 205, top: 205, right: 280, bottom: 250 } }));
  document.querySelector(".screen-video-bar")?.remove();
});

it("a box drawn in someone else's project says nothing of this Mac's own: not their folders, nor their swarms", async () => {
  const { collect } = await import("./gesture");
  const main = document.createElement("main");
  main.dataset.askProject = "p";
  document.body.append(main);
  vi.spyOn(main, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 100, bottom: 40 } as DOMRect);
  const row = (id: string, name: string, folder: string, parent: HTMLElement) => {
    const el = withContext(document.createElement("div"), { kind: "project", id, name, host: "local", kitchen: name, folder, selected: id === "p" });
    parent.append(el);
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 100, bottom: 40 } as DOMRect);
  };
  row("p", "Demo", "", main);
  row("own", "Harbor", "/Users/me/harbor", document.body);
  const drawn = () => collect({ left: 10, top: 10, right: 90, bottom: 30 }).map((c) => (c as { name: string }).name);
  expect(drawn()).toEqual(["Demo", "Harbor"]);
  app.state.joined = { room: "p" };
  try {
    expect(drawn()).toEqual(["Demo"]);
    app.state.mode = { kind: "settings" };
    expect(drawn()).toEqual([]);
  } finally {
    app.state.mode = { kind: "view" };
    app.state.joined = null;
  }
});

it("offers Help while a Concierge can answer and Bug once something files it, each about what was boxed", async () => {
  const { provideBugReport } = await import("../help");
  await installed();
  const blank = withContext(document.createElement("div"), { kind: "region", text: "Save is greyed out" });
  document.body.append(blank);
  vi.spyOn(blank, "getBoundingClientRect").mockReturnValue({ left: 200, top: 200, right: 300, bottom: 260 } as DOMRect);
  type Actions = { chat: (p: string) => void; help?: (p: string) => void; bug?: (p: string) => void };
  const box = async (): Promise<Actions> => {
    view.mockClear();
    for (const [type, x, y] of [["pointerdown", 205, 205], ["pointermove", 280, 250], ["pointerup", 280, 250]] as const) {
      blank.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y }));
    }
    await vi.waitFor(() => expect(view).toHaveBeenCalledTimes(1));
    return view.mock.calls[0][2] as Actions;
  };
  const bug = vi.fn();
  try {
    const none = await box();
    expect([none.help, none.bug]).toEqual([undefined, undefined]);
    app.state.status.set("p", { agents: [{ role: "sous" }] });
    provideBugReport(bug);
    const actions = await box();
    actions.help!(picture);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0][2]).toContain("Save is greyed out");
    expect(ask.mock.calls[0].at(-1)).toBe("help");
    actions.chat(picture);
    expect(ask.mock.calls[1].at(-1)).toBe("concierge");
    actions.bug!(picture);
    expect(bug).toHaveBeenCalledExactlyOnceWith(project, { context: expect.stringContaining("Save is greyed out"), picture });
    // Another project came on screen since: nothing is filed for it.
    app.state.selected = "other";
    actions.bug!(picture);
    expect(bug).toHaveBeenCalledTimes(1);
  } finally {
    provideBugReport(null);
    app.state.selected = "p";
    app.state.status.clear();
  }
});

it("Esc cancels a box drag at any point, from the press on: the box goes and nothing is asked or clicked", async () => {
  await installed();
  ask.mockClear();
  const blank = withContext(document.createElement("div"), { kind: "region", text: "under the box" });
  document.body.append(blank);
  vi.spyOn(blank, "getBoundingClientRect").mockReturnValue({ left: 200, top: 200, right: 300, bottom: 260 } as DOMRect);
  const clicked = vi.fn();
  blank.addEventListener("click", clicked);
  const esc = () => { const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }); window.dispatchEvent(e); return e; };
  const release = () => {
    blank.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0, clientX: 280, clientY: 250 }));
    blank.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, clientX: 280, clientY: 250 }));
  };
  // Mid-drag, with the box drawn.
  blank.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 205, clientY: 205 }));
  blank.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, buttons: 1, clientX: 280, clientY: 250 }));
  expect(document.querySelector(".yk-box")).not.toBeNull();
  expect(esc().defaultPrevented).toBe(true);
  expect(document.querySelector(".yk-box")).toBeNull();
  release();
  // Pressed, before the pointer has moved far enough to draw a box: moving on draws none.
  blank.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 205, clientY: 205 }));
  esc();
  blank.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, buttons: 1, clientX: 280, clientY: 250 }));
  expect(document.querySelector(".yk-box")).toBeNull();
  release();
  expect([ask.mock.calls.length, clicked.mock.calls.length]).toEqual([0, 0]);
  // The next drag still opens the selection viewer.
  blank.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 205, clientY: 205 }));
  blank.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, buttons: 1, clientX: 280, clientY: 250 }));
  blank.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0, clientX: 280, clientY: 250 }));
  await vi.waitFor(() => expect(view).toHaveBeenCalledTimes(1));
  expect(ask).not.toHaveBeenCalled();
});

it("discards a pending screenshot when Escape ends the selection", async () => {
  await installed();
  let reply!: (data: string) => void;
  app.call.mockImplementationOnce(() => new Promise((resolve) => { reply = resolve; }));
  const blank = document.createElement("div");
  document.body.append(blank);
  blank.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 205, clientY: 205 }));
  blank.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, buttons: 1, clientX: 280, clientY: 250 }));
  blank.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0, clientX: 280, clientY: 250 }));
  expect(app.call).toHaveBeenCalledTimes(1);
  const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  window.dispatchEvent(escape);
  expect(escape.defaultPrevented).toBe(true);
  reply(picture);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(view).not.toHaveBeenCalled();
  expect(ask).not.toHaveBeenCalled();
});

it("over an open dialog, draws the box and shows the viewer inside it, and asks only about what the dialog shows", async () => {
  await installed();
  const at = (el: HTMLElement) => vi.spyOn(el, "getBoundingClientRect").mockReturnValue({ left: 200, top: 200, right: 300, bottom: 260 } as DOMRect);
  const behind = withContext(document.createElement("div"), { kind: "region", text: "behind the dialog" });
  const dialog = document.createElement("dialog");
  const inside = withContext(document.createElement("div"), { kind: "region", text: "in the dialog" });
  dialog.append(inside);
  document.body.append(behind, dialog);
  for (const el of [behind, dialog, inside]) at(el);
  dialog.showModal();
  inside.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 205, clientY: 205 }));
  inside.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, buttons: 1, clientX: 280, clientY: 250 }));
  expect(document.querySelector(".yk-box")?.parentElement).toBe(dialog);
  inside.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0, clientX: 280, clientY: 250 }));
  await vi.waitFor(() => expect(view).toHaveBeenCalledTimes(1));
  (view.mock.calls[0]?.[2] as { chat: (shown: string) => void }).chat(picture);
  expect(document.querySelector(".yk-box")?.parentElement, "the spotlight behind the Ask window").toBe(dialog);
  expect(ask.mock.calls[0]?.[2]).toContain("in the dialog");
  expect(ask.mock.calls[0]?.[2]).not.toContain("behind the dialog");
  dialog.close();
});
