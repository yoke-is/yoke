// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withContext } from "../context";
import { captureNote } from "./capturePreference";
import { registerTextSelection } from "./textSelection";

const project = { id: "p", name: "Demo", folder: "/demo", kitchen: { host: "local", name: "demo" } };
const app = vi.hoisted(() => ({ call: vi.fn(), state: { projects: [] as unknown[], status: new Map<string, unknown>(), role: "host", joined: [] as unknown[], selected: "p", mode: { kind: "view" }, view: "chat" } }));
vi.mock("../app", () => ({ selectedProject: () => project.id === app.state.selected ? project : undefined, ...app }));
const ask = vi.fn((..._args: unknown[]) => ({ el: document.createElement("div"), close: async () => {} }));
vi.mock("./popover", () => ({ openPopover: (...args: unknown[]) => ask(...args) }));
const view = vi.fn((..._args: unknown[]) => document.createElement("div"));
vi.mock("../components/attachmentViewer", () => ({ openViewer: (...args: unknown[]) => view(...args) }));
vi.mock("./selection", async (real) => ({ ...await real<typeof import("./selection")>(), pressOnText: (target: Element, _x: number, _y: number, altKey = false) => Boolean(target.closest(altKey ? ".plain" : ".plain, .beside")) }));

const picture = "data:image/png;base64,cGljdHVyZQ==";
const quote = vi.fn((..._args: unknown[]) => {});
vi.mock("../components/composer", () => ({ replyQuoting: (...args: unknown[]) => quote(...args) }));
beforeEach(() => {
  ask.mockClear();
  view.mockClear();
  app.call.mockReset().mockResolvedValue(picture);
  Object.assign(app.state, { role: "host", projects: [] });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); document.body.replaceChildren(); });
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
  expect(view.mock.calls[0]?.[0]).toEqual({ name: "Selection", picture, extra: captureNote });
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
  // Stop ends its one-second poll, which would otherwise outlive this test and call the reset mock.
  const press = (name: string) => vi.waitFor(() => {
    const control = document.querySelector<HTMLButtonElement>(`.screen-video-${name}`);
    expect(control).not.toBeNull();
    control!.click();
  });
  app.call.mockResolvedValue(null);
  await press("stop");
  await press("close");
  expect(app.call).toHaveBeenCalledWith("screen_video_stop");
  expect(document.querySelector(".screen-video-bar")).toBeNull();
});

it("a drag beside words draws no box, and one with Option held does", async () => {
  await installed();
  const space = document.createElement("div");
  space.className = "beside";
  document.body.append(space);
  for (const altKey of [false, true]) {
    space.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, altKey, clientX: 10, clientY: 20 }));
    space.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, buttons: 1, altKey, clientX: 60, clientY: 60 }));
    expect(document.querySelectorAll(".yk-box").length, `Option=${altKey}`).toBe(altKey ? 1 : 0);
    window.dispatchEvent(new Event("pointercancel"));
  }
});

it("turned off, no drag draws the box or takes a picture, Option held or not, and turned on again it does", async () => {
  await installed();
  const { setDragCapture } = await import("./capturePreference");
  const blank = withContext(document.createElement("div"), { kind: "region", text: "blank" });
  document.body.append(blank);
  const drag = async (altKey: boolean) => {
    for (const [type, at] of [["pointerdown", 205], ["pointermove", 280], ["pointerup", 280]] as const) blank.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, buttons: 1, altKey, clientX: at, clientY: at }));
    await new Promise((r) => setTimeout(r, 5));
    expect(document.documentElement.className).toBe("");
    return app.call.mock.calls.filter(([cmd]) => cmd === "selection_capture").length;
  };
  try {
    setDragCapture(false);
    expect(await drag(false)).toBe(0);
    expect(await drag(true)).toBe(0);
    setDragCapture(true);
    expect(await drag(false)).toBe(1);
  } finally {
    localStorage.removeItem("yoke.drag-capture");
  }
});

it("an Option-drag beside words selects them only once drag to capture is off", async () => {
  Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true });
  await installed();
  const { setDragCapture } = await import("./capturePreference");
  const p = document.createElement("p");
  p.className = "beside";
  p.textContent = "Hello reply text";
  document.body.append(p);
  const selects = () => {
    p.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, altKey: true, clientX: 10, clientY: 20 }));
    const range = document.createRange();
    range.selectNodeContents(p.firstChild!);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    p.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, altKey: true, clientX: 90, clientY: 20 }));
    return !!document.querySelector(".yk-copy");
  };
  try {
    expect(selects()).toBe(false);
    setDragCapture(false);
    expect(selects()).toBe(true);
  } finally {
    localStorage.removeItem("yoke.drag-capture");
  }
});

it("turned off, a drag from empty space selects none of the words it passes", async () => {
  await installed();
  const { setDragCapture } = await import("./capturePreference");
  const blank = document.createElement("div");
  const words = document.createElement("p");
  words.textContent = "Words the drag passes";
  document.body.append(blank, words);
  const send = (type: string, at: number) => blank.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, buttons: 1, clientX: at, clientY: at }));
  try {
    setDragCapture(false);
    send("pointerdown", 205);
    // What the browser does by itself as the pointer moves.
    const range = document.createRange();
    range.selectNodeContents(words);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    send("pointermove", 280);
    expect(window.getSelection()!.toString()).toBe("");
    expect(document.querySelector(".yk-box")).toBeNull();
    send("pointerup", 280);
  } finally {
    localStorage.removeItem("yoke.drag-capture");
  }
});

it("turned off, a drag out of a dialog doesn't click its backdrop, and a slip on a button still presses it", async () => {
  await installed();
  const { setDragCapture } = await import("./capturePreference");
  const scrim = document.createElement("div");
  const dialog = document.createElement("div");
  const button = document.createElement("button");
  const [label, mark] = [document.createElement("span"), document.createElement("span")];
  button.append(label, mark);
  dialog.append(button);
  scrim.append(dialog);
  document.body.append(scrim);
  const clicked = vi.fn();
  scrim.addEventListener("click", clicked);
  /** Drags from one element to another; the browser then clicks what holds both. */
  const drag = async (from: Element, to: Element, by: number, click: Element) => {
    clicked.mockClear();
    from.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 205, clientY: 205 }));
    to.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, buttons: 1, clientX: 205 + by, clientY: 205 }));
    to.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0, clientX: 205 + by, clientY: 205 }));
    click.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
    await new Promise((r) => setTimeout(r, 1));
    return clicked.mock.calls.length;
  };
  try {
    setDragCapture(false);
    expect(await drag(dialog, scrim, 75, scrim)).toBe(0);
    expect(await drag(button, scrim, 75, scrim)).toBe(0);
    expect(await drag(label, mark, 12, button)).toBe(1);
    expect(await drag(scrim, scrim, 3, scrim)).toBe(1);
    // A row that shows the hand is pressed as a button is.
    const row = document.createElement("div");
    row.style.cursor = "pointer";
    row.append(label, mark);
    dialog.append(row);
    expect(await drag(label, mark, 12, row)).toBe(1);
    expect(await drag(label, scrim, 75, scrim)).toBe(0);
  } finally {
    localStorage.removeItem("yoke.drag-capture");
  }
});

it("turned off, a Library item can still be dragged, and a picture or link still can't", async () => {
  await installed();
  const { setDragCapture } = await import("./capturePreference");
  const item = document.createElement("div");
  item.setAttribute("draggable", "true");
  const picture = document.createElement("img");
  document.body.append(item, picture);
  const drags = (el: HTMLElement) => {
    el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 205, clientY: 205 }));
    el.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, buttons: 1, clientX: 280, clientY: 280 }));
    const e = new Event("dragstart", { bubbles: true, cancelable: true });
    el.dispatchEvent(e);
    el.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0, clientX: 280, clientY: 280 }));
    return !e.defaultPrevented;
  };
  try {
    setDragCapture(false);
    expect(drags(item)).toBe(true);
    expect(drags(picture)).toBe(false);
  } finally {
    localStorage.removeItem("yoke.drag-capture");
  }
});

it("asks nothing about a box over a row only the host sees, or over its words drawn elsewhere", async () => {
  const { chat } = await import("../chat");
  await installed();
  chat.threads.set("p", [
    { type: "sent", id: "i1", at: 1, to: "p", label: "AD", text: '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nBook the clinic on Baker Street' },
  ]);
  const at = (el: HTMLElement, left: number) => vi.spyOn(el, "getBoundingClientRect").mockReturnValue({ left, top: 200, right: left + 50, bottom: 260 } as DOMRect);
  const row = document.createElement("div");
  row.dataset.hostOnly = "";
  const copy = document.createElement("p");
  copy.textContent = "AD: book the clinic on Baker Street";
  const other = withContext(document.createElement("div"), { kind: "region", text: "An ordinary row" });
  document.body.append(row, copy, other);
  at(row, 200);
  at(copy, 300);
  at(other, 400);
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value(this: Range) { return copy.contains(this.startContainer) ? [copy.getBoundingClientRect()] : []; } });
  const drag = async (left: number) => {
    app.call.mockClear();
    for (const [type, x] of [["pointerdown", left + 5], ["pointermove", left + 40], ["pointerup", left + 40]] as const) other.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, buttons: 1, clientX: x, clientY: type === "pointerdown" ? 205 : 250 }));
    await new Promise((r) => setTimeout(r, 5));
    const said = document.querySelector(".yk-box-note")?.textContent ?? null;
    document.querySelector(".yk-box")?.remove();
    return [app.call.mock.calls.some(([cmd]) => cmd === "selection_capture"), said];
  };
  const refused = "Only you see some of this, so it can't go in a message";
  expect(await drag(200)).toEqual([false, refused]);
  expect(await drag(300)).toEqual([false, refused]);
  expect(await drag(400)).toEqual([true, null]);
  // A box over a pill that cites the message, wherever it is drawn.
  const { messagePill } = await import("../components/messageReference");
  const pill = messagePill("i1#0", () => {});
  document.body.append(pill);
  at(pill, 400);
  expect(await drag(400)).toEqual([false, refused]);
  pill.remove();
  // An open dialog doesn't take what is behind it out of the picture.
  const dialog = document.createElement("dialog");
  document.body.append(dialog);
  dialog.showModal();
  dialog.append(other);
  expect(await drag(300)).toEqual([false, refused]);
  expect(await drag(400)).toEqual([true, null]);
  document.body.append(other);
  dialog.close();
  dialog.remove();
  // The same words in a chat row anyone there can read are that row's own.
  copy.className = "msg";
  copy.dataset.msg = "m1";
  expect(await drag(300)).toEqual([true, null]);
  // A help icon beside a row only the host sees asks about its control by its fixed name alone.
  const { askAbout } = await import("./askAbout");
  const help = document.createElement("button");
  help.textContent = "Help with this";
  withContext(row, { kind: "region", text: "Book the clinic" });
  document.body.append(help);
  at(help, 200);
  ask.mockClear();
  expect(askAbout(help, "the Help button")).toBe(true);
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1), 2000);
  expect(ask.mock.calls[0]?.[2]).toContain('"text":"the Help button"');
  expect(ask.mock.calls[0]?.[2]).not.toContain("clinic");
  // Nor does one that says those words itself.
  help.textContent = "Book the clinic on Baker Street";
  expect(askAbout(help)).toBe(true);
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2), 2000);
  expect(ask.mock.calls[1]?.[2]).toContain('"text":"A control in the Yoke window"');
  chat.threads.delete("p");
});

it("checks the words in fields under a box, whole, and describes none of them", async () => {
  const { chat } = await import("../chat");
  await installed();
  const line = "Book the clinic on Baker Street";
  chat.threads.set("p", [{ type: "sent", id: "i1", at: 1, to: "p", label: "AD", text: `<!-- yoke:imessage {"chat":"c","message":"m"} -->\n${line}` }]);
  for (const [html, taken, left = 200] of [
    [`<input value="${"word ".repeat(99)}${line}">`, false],
    [`<textarea>${line.replaceAll(" ", "\n")}</textarea>`, false],
    [`<input placeholder="${line}">`, false],
    [`<select><option>Other<option value="v" selected>${line}</select>`, false],
    [`<input value="Hi"><input value="${line}"><input value="Hi">`, false],
    [`<input value="${line}"><dialog open></dialog>`, false],
    [`<select><option selected>Other<option>${line}</select>`, true],
    [`<input placeholder="${line}" value="Buy milk">`, true],
    [`<input type="password" value="${line}">`, true],
    [`<input style="visibility: hidden" value="${line}">`, true],
    [`<input value="${line}">`, true, 400],
  ] as [string, boolean, number?][]) {
    view.mockClear();
    document.body.innerHTML = `${html}<div></div>`;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ left, top: 200, right: left + 100, bottom: 260 } as DOMRect);
    for (const [type, x] of [["pointerdown", 150], ["pointermove", 210], ["pointerup", 210]] as const) document.querySelector("div")!.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: x + 55 }));
    await vi.waitFor(() => expect(taken ? view.mock.calls.length : document.querySelector(".yk-box-note")?.textContent, html).toBeTruthy());
    expect(view.mock.calls.map((call) => (call[2] as { requiresAnnotationToChat: boolean }).requiresAnnotationToChat), html).toEqual(taken ? [true] : []);
  }
  // A help icon takes no picture: it asks about the text that shows, whatever its fields hold.
  const { askAbout } = await import("./askAbout");
  for (const field of [`<input value="${line}">`, `<select><option>Other<option selected>${line}</select>`]) {
    ask.mockClear();
    document.body.innerHTML = `<section><p>Choose one</p><p hidden>Unseen</p>${field}</section>`;
    Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value(this: Range) { return this.startContainer.parentElement?.closest("select") ? [] : [{ left: 200, top: 200, right: 300, bottom: 260 }]; } });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ left: 200, top: 200, right: 300, bottom: 260 } as DOMRect);
    expect(askAbout(document.querySelector("section")!)).toBe(true);
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1), 2000);
    expect(ask.mock.calls[0]?.[2], field).toContain('"text":"Choose one"');
  }
  chat.threads.delete("p");
});

it("asks about the whole address of a link that draws it in short", async () => {
  await installed();
  const { markdown } = await import("../components/markdownView");
  const { askAbout } = await import("./askAbout");
  const long = "https://docs.example.com/guides/getting-started/installing-on-a-mac";
  const [p] = markdown(`See ${long}`);
  const help = document.createElement("button");
  help.textContent = "Help with this";
  document.body.append(p, help);
  const drawn = [...p.querySelector("a")!.childNodes].find((n) => n.nodeType === Node.TEXT_NODE)!;
  const rect = { left: 10, top: 10, right: 60, bottom: 30, width: 50, height: 20 } as DOMRect;
  for (const el of [p, p.querySelector("a")!, help]) vi.spyOn(el, "getBoundingClientRect").mockReturnValue(rect);
  // The parts at no size have boxes of no width.
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value(this: Range) { return [drawn.contains(this.startContainer) ? rect : { ...rect, right: 10, width: 0 }]; } });
  expect(askAbout(help)).toBe(true);
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1), 2000);
  expect(ask.mock.calls[0]?.[2]).toContain(`"text":"${long}"`);
});

it("a help icon asks about the text that shows, or else about its control by name", async () => {
  const { chat } = await import("../chat");
  await installed();
  const { HELP_BOX_MS } = await import("./gesture");
  const { askAbout } = await import("./askAbout");
  const line = "Bring red shoes";
  chat.threads.set("p", [{ type: "sent", id: "i1", at: 1, to: "p", label: "AD", text: `<!-- yoke:imessage {"chat":"c","message":"m"} -->\n${line}` }]);
  const card = (epic: string) => `<p data-yoke-context='${JSON.stringify({ kind: "bead", id: "b1", title: "Pack", epic })}'>Pack</p>`;
  const rect = { left: 200, top: 200, right: 300, bottom: 260 } as DOMRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(rect);
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value(this: Range) { return this.startContainer.parentElement?.closest("select, [hidden]") ? [] : [rect]; } });
  const named = '{"kind":"region","text":"the Blocked lane"}';
  vi.useFakeTimers();
  for (const [html, sent] of [
    ["<p>Choose one</p><p hidden>Unseen</p><select><option>Other</select>", '{"kind":"region","text":"Choose one"}'],
    [card("Trip"), '{"kind":"bead","id":"b1","title":"Pack","epic":"Trip"}'],
    [card(line), named],
    [`<i>Note</i><i>${line}</i><i>Zed</i>`, named],
    ['Ask about <button data-cites="i1">a message</button> before noon', named],
    ["<select><option>Other</select><p hidden>Unseen</p>", named],
  ]) {
    ask.mockClear();
    document.body.innerHTML = `<section>${html}</section>`;
    expect(askAbout(document.querySelector("section")!, "the Blocked lane")).toBe(true);
    vi.advanceTimersByTime(HELP_BOX_MS);
    expect(String(ask.mock.lastCall?.[2]).split("\n").filter((l) => l.startsWith("{")), html).toEqual([sent]);
  }
  chat.threads.delete("p");
});

it("offers no message made of words selected in a row only the host sees, alone or across rows", async () => {
  Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true });
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [{ left: 10, top: 10, right: 60, bottom: 30, width: 50, height: 20 }] });
  await installed();
  const row = (id: string, only: boolean) => {
    const p = document.createElement("p");
    p.className = "plain msg";
    p.dataset.msg = id;
    if (only) p.dataset.hostOnly = "";
    p.textContent = `words of ${id}`;
    return p;
  };
  const thread = document.createElement("div");
  const [open, mine, last] = [row("m1", false), row("i1", true), row("m2", false)];
  thread.append(open, mine, last);
  document.body.append(thread);
  const select = (from: Element, to: Element) => {
    from.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 10, clientY: 20 }));
    const range = document.createRange();
    range.setStart(from.firstChild!, 0);
    range.setEnd(to.firstChild!, to.firstChild!.textContent!.length);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    to.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 60, clientY: 20 }));
    const shown = [document.querySelector<HTMLButtonElement>(".yk-copy-ask")!.disabled, !!document.querySelector(".yk-quote-reply")];
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    return shown;
  };
  expect(select(open, open)).toEqual([false, true]);
  expect(select(mine, mine)).toEqual([true, false]);
  expect(select(open, last)).toEqual([true, false]);
  // A row anyone there can read, with a part only the host sees.
  const card = row("m3", false);
  const part = document.createElement("span");
  part.dataset.hostOnly = "";
  part.textContent = "their ask";
  card.append(part, document.createTextNode(" and more"));
  document.body.append(card);
  expect(select(part, part)).toEqual([true, false]);
  const whole = document.createRange();
  whole.selectNodeContents(card);
  card.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 10, clientY: 20 }));
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(whole);
  card.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 60, clientY: 20 }));
  expect(document.querySelector<HTMLButtonElement>(".yk-copy-ask")!.disabled).toBe(true);
  document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  // A task's words around a citation of the host's iMessage, which its pill shortens.
  const { messageReferences } = await import("../components/messageReference");
  const cited = document.createElement("p");
  cited.className = "plain";
  cited.append(...messageReferences("From msg-01M9R1DFEHMFYJGSZP7BT3DPGM, see there.", () => {}), " Why?");
  document.body.append(cited);
  const across = () => {
    cited.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 10, clientY: 20 }));
    const all = document.createRange();
    all.selectNodeContents(cited);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(all);
    cited.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 60, clientY: 20 }));
    const refused = document.querySelector<HTMLButtonElement>(".yk-copy-ask")!.disabled;
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    return refused;
  };
  const { chat } = await import("../chat");
  const sentAs = (text: string) => chat.threads.set("p", [{ type: "sent", id: "01M9R1DFEHMFYJGSZP7BT3DPGM", at: 1, to: "p", label: "AD", text }]);
  sentAs("Go");
  expect(across()).toBe(false);
  // Known only now: the chat can be read after the task was drawn.
  sentAs('<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nGo');
  expect(across()).toBe(true);
  cited.remove();
  // The same words in a view that doesn't mark them.
  const copy = document.createElement("p");
  copy.className = "plain";
  open.textContent = copy.textContent = "Book the clinic on Baker Street";
  document.body.append(copy);
  chat.threads.set("p", [{ type: "sent", id: "i1", at: 1, to: "p", label: "AD", text: '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nBook the clinic on Baker Street' }]);
  expect(select(copy, copy)).toEqual([true, false]);
  // In a chat row anyone there can read, they are that row's own words.
  expect(select(open, open)).toEqual([false, true]);
  chat.threads.delete("p");
});

it("sends no words from the window until each of this person's own chats has been read", async () => {
  Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true });
  const { chat, forgetThread, replaceThread } = await import("../chat");
  await installed();
  const { askAbout } = await import("./askAbout");
  const rect = { left: 10, top: 10, right: 60, bottom: 30, width: 50, height: 20 } as DOMRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(rect);
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [rect] });
  const refused = "Yoke hasn't read all your chats yet, so this can't go in a message";
  /** What refuses each: selected words, a selected chat row that cites a message, quoting that row in a reply, a selected row that cites none, a box, a help icon. */
  const refusals = async () => {
    document.body.innerHTML = '<p class="plain">Pack the car</p><p class="plain msg" data-msg="m1">See <a data-cites="i1">this</a></p><p class="plain msg" data-msg="m3">Pack the car</p><p>Pack the car</p>';
    const [words, row, uncited, p] = document.querySelectorAll("p");
    const press = (el: Element, type: string, at: number) => el.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, buttons: 1, clientX: at, clientY: at }));
    const select = (el: Element) => {
      press(el, "mousedown", 10);
      window.getSelection()!.selectAllChildren(el);
      press(el, "mouseup", 60);
      return document.querySelector<HTMLButtonElement>(".yk-copy-ask")!.disabled && document.querySelector(".yk-copy")!.textContent!.includes(refused);
    };
    const selected = [select(words!), select(row!), !document.querySelector(".yk-quote-reply"), select(uncited!)];
    for (const [type, at] of [["pointerdown", 10], ["pointermove", 50], ["pointerup", 50]] as const) press(p!, type, at);
    await new Promise((r) => setTimeout(r, 5));
    const boxed = document.querySelector(".yk-box-note")?.textContent === refused;
    // With no pill by it, the help icon is held back by the words alone.
    row!.remove();
    ask.mockClear();
    askAbout(p!, "the Blocked lane");
    await vi.waitFor(() => expect(ask).toHaveBeenCalled(), 2000);
    return [...selected, boxed, !String(ask.mock.lastCall?.[2]).includes("Pack the car")];
  };
  app.state.projects = [project, { ...project, id: "q" }];
  replaceThread("p", []);
  // A message sent before the first read isn't the chat.
  chat.threads.set("q", [{ type: "sent", id: "m2", at: 1, to: "q", label: "AD", text: "Hi" }]);
  expect(await refusals()).toEqual([true, true, true, true, true, true]);
  // An invited person's chats never hold a private line.
  app.state.role = "guest";
  expect(await refusals()).toEqual([false, false, false, false, false, false]);
  app.state.role = "host";
  replaceThread("q", []);
  expect(await refusals()).toEqual([false, false, false, false, false, false]);
  for (const id of ["p", "q"]) forgetThread(id);
});

it("says why selected words can't be asked about, and nothing when they can", async () => {
  Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true });
  await installed();
  const p = document.createElement("p");
  p.className = "plain";
  p.textContent = "Some words";
  document.body.append(p);
  const select = () => {
    p.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 10, clientY: 20 }));
    const range = document.createRange();
    range.selectNodeContents(p);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    p.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 60, clientY: 20 }));
    const button = document.querySelector<HTMLButtonElement>(".yk-copy-ask")!;
    const why = document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent ?? null;
    const shown = [button.disabled, why, document.querySelectorAll(".yk-copy-why").length];
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    return shown;
  };
  expect(select()).toEqual([false, null, 0]);
  p.dataset.hostOnly = "";
  expect(select()).toEqual([true, "Only you see some of this, so it can't go in a message", 1]);
  delete p.dataset.hostOnly;
  app.state.selected = "none";
  try {
    expect(select()).toEqual([true, "Open a project to ask about this", 1]);
  } finally {
    app.state.selected = "p";
  }
  // This Mac hosts projects and has joined this one: Yoke knows only the panes marked as the project's.
  app.state.joined = [{ room: "p" }];
  try {
    expect(select()).toEqual([true, "Yoke can't tell if this is from the project, so it can't go in a message", 1]);
    p.dataset.askProject = "p";
    expect(select()).toEqual([false, null, 0]);
  } finally {
    app.state.joined = [];
  }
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
  app.state.joined = [{ room: "p" }];
  try {
    expect(drawn()).toEqual(["Demo"]);
    app.state.mode = { kind: "settings" };
    expect(drawn()).toEqual([]);
  } finally {
    app.state.mode = { kind: "view" };
    app.state.joined = [];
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

it("in someone else's project, words in a paste opened from its pane can be asked about, and one opened from outside it can't", async () => {
  Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true });
  await installed();
  const { sentPaste } = await import("../components/pastedPill");
  const main = document.createElement("main");
  main.dataset.askProject = "p";
  const outside = document.createElement("div");
  document.body.append(main, outside);
  /** Opens a paste from `pane`, selects its words once `then` has run, and gives the button beside them. */
  const askIn = (pane: HTMLElement, then = () => {}) => {
    pane.replaceChildren(sentPaste("Notes from the call", 1, ""));
    pane.querySelector<HTMLButtonElement>(".paste-open")!.click();
    then();
    const body = document.querySelector<HTMLElement>(".paste-body")!;
    body.classList.add("plain");
    body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 10, clientY: 20 }));
    const words = document.createRange();
    words.selectNodeContents(body);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(words);
    body.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 60, clientY: 20 }));
    return document.querySelector<HTMLButtonElement>(".yk-copy-ask")!;
  };
  app.state.joined = [{ room: "p" }];
  try {
    expect(askIn(outside).disabled).toBe(true);
    const button = askIn(main);
    expect(button.disabled).toBe(false);
    button.click();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]?.[2]).toContain('"text":"Notes from the call"');
    // Nor can one opened from a pane that shows another project.
    main.dataset.askProject = "q";
    expect(askIn(main).disabled).toBe(true);
    // Nor one left open while the window goes to a project of this Mac's, from a joined one or another of its own.
    app.state.joined = [{ room: "q" }];
    for (const [from, pane] of [["q", main], ["own", outside]] as const) {
      app.state.selected = from;
      expect(askIn(pane, () => { app.state.selected = "p"; }).disabled, from).toBe(true);
    }
    expect(askIn(outside).disabled).toBe(false);
  } finally {
    app.state.joined = [];
    app.state.selected = "p";
    document.querySelector<HTMLButtonElement>(".paste-close")?.click();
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

it("a right-click during a drag ends it, whether or not the release still comes", async () => {
  await installed();
  const blank = withContext(document.createElement("div"), { kind: "region", text: "under the box" });
  document.body.append(blank);
  const clicked = vi.fn();
  blank.addEventListener("click", clicked);
  const send = (type: string, at: number, button = 0) => {
    const e = new MouseEvent(type, { bubbles: true, cancelable: true, button, clientX: at, clientY: at });
    blank.dispatchEvent(e);
    return e;
  };
  const drawn = () => [document.querySelectorAll(".yk-box").length, document.documentElement.className];
  // WebKit's menu takes the release; Chromium still sends it.
  for (const released of [false, true]) {
    send("pointerdown", 205);
    send("pointermove", 280);
    expect(drawn()).toEqual([1, "yk-dragging"]);
    expect(send("contextmenu", 280, 2).defaultPrevented).toBe(false);
    expect(drawn()).toEqual([0, ""]);
    if (released) for (const type of ["pointerup", "click"]) send(type, 280);
    send("pointermove", 300);
    expect(drawn()).toEqual([0, ""]);
  }
  // Pressed, and not yet moved far enough for a box: moving on draws none.
  send("pointerdown", 205);
  send("contextmenu", 205, 2);
  send("pointermove", 280);
  expect(drawn()).toEqual([0, ""]);
  await new Promise((r) => setTimeout(r, 5));
  expect([app.call.mock.calls.length, view.mock.calls.length, clicked.mock.calls.length]).toEqual([0, 0, 0]);
  // A right-click by itself holds back no later click.
  send("pointerdown", 205, 2);
  send("contextmenu", 205, 2);
  send("pointerup", 205, 2);
  send("click", 205);
  expect(clicked).toHaveBeenCalledTimes(1);
  // And the next drag takes its picture.
  for (const [type, at] of [["pointerdown", 205], ["pointermove", 280], ["pointerup", 280]] as const) send(type, at);
  await vi.waitFor(() => expect(view).toHaveBeenCalledTimes(1));
});

/** Press on `el`, move to (`x`, `y`) and let go: whether a box was drawn on the way. */
function dragOn(el: HTMLElement, x = 280, y = 250): boolean {
  const send = (type: string, clientX: number, clientY: number) => el.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY }));
  send("pointerdown", 205, 205);
  send("pointermove", x, y);
  const drew = !!document.querySelector(".yk-box");
  send("pointerup", x, y);
  return drew;
}

it("with no project open, says to open one, once it is known that none is and while drag to capture is on", async () => {
  await installed();
  const { setDragCapture } = await import("./capturePreference");
  const blank = document.createElement("div");
  document.body.append(blank);
  const said = (role: string, x?: number) => {
    Object.assign(app.state, { selected: "", role });
    expect(dragOn(blank, x, x)).toBe(false);
    const toast = document.querySelector(".toast");
    toast?.remove();
    return toast?.textContent;
  };
  try {
    expect(said("host"), "the list is still loading").toBeUndefined();
    expect(said("fresh", 207), "a click").toBeUndefined();
    expect(said("fresh")).toBe("Start a project first. Then drag over any part of Yoke to take a picture of it.");
    Object.assign(app.state, { loaded: true });
    expect(said("host")).toBe("Open a project first. Then drag over any part of Yoke to take a picture of it.");
    setDragCapture(false);
    expect(said("host"), "turned off").toBeUndefined();
    expect(said("fresh"), "turned off, on a first run").toBeUndefined();
  } finally {
    localStorage.removeItem("yoke.drag-capture");
    Object.assign(app.state, { selected: "p", role: "host", loaded: false });
  }
});

it("in someone else's project, a drag on the rest of the window draws the box, and tells that project nothing of what it covers", async () => {
  await installed();
  const own = withContext(document.createElement("nav"), { kind: "region", text: "my own project" });
  document.body.append(own);
  vi.spyOn(own, "getBoundingClientRect").mockReturnValue({ left: 200, top: 200, right: 300, bottom: 260 } as DOMRect);
  app.state.joined = [{ room: "p" }];
  try {
    expect(dragOn(own)).toBe(true);
    await vi.waitFor(() => expect(view).toHaveBeenCalledTimes(1));
    const actions = view.mock.calls[0]?.[2] as { requiresAnnotationToChat: boolean; chat: (shown: string) => void };
    expect(actions.requiresAnnotationToChat).toBe(true);
    actions.chat("data:image/png;base64,ZHJhd24=");
    expect(ask.mock.calls[0]?.[2]).not.toContain("my own project");
  } finally {
    app.state.joined = [];
  }
});

it("in someone else's project, takes no picture of words that repeat what only the host sees, and tells that project no other words it covers", async () => {
  await installed();
  const { chat } = await import("../chat");
  chat.threads.set("mine", [{ type: "sent", id: "m1", at: 1, to: "mine", label: "AD", text: '<!-- yoke:imessage {"chat":"c","message":"m"} -->\nBook the clinic on Baker Street' }]);
  const row = document.createElement("p");
  document.body.append(row);
  const box = { left: 200, top: 200, right: 300, bottom: 260 } as DOMRect;
  vi.spyOn(row, "getBoundingClientRect").mockReturnValue(box);
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [box] });
  app.state.joined = [{ room: "p" }];
  try {
    row.textContent = "Task: book the clinic on Baker Street";
    dragOn(row);
    await vi.waitFor(() => expect(document.querySelector(".yk-box-note")?.textContent).toBe("Only you see some of this, so it can't go in a message"));
    expect(app.call).not.toHaveBeenCalled();
    row.textContent = "zqxv launch";
    dragOn(row);
    await vi.waitFor(() => expect(view).toHaveBeenCalledTimes(1));
    (view.mock.calls[0]?.[2] as { chat: (shown: string) => void }).chat("data:image/png;base64,ZHJhd24=");
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]?.[2]).not.toContain("zqxv");
  } finally {
    app.state.joined = [];
    chat.threads.delete("mine");
  }
});

it("a drag in a paste left open from another project draws no box: its words are still that one's", async () => {
  await installed();
  const paste = document.createElement("div");
  paste.className = "paste-dialog";
  document.body.append(paste);
  for (const [from, drew] of [["q", false], ["p", true]] as const) {
    paste.dataset.askProject = from;
    expect(dragOn(paste), from).toBe(drew);
  }
});

it("a drag along a straight line says why it takes no picture", async () => {
  await installed();
  const blank = document.createElement("div");
  document.body.append(blank);
  expect(dragOn(blank, 280, 205)).toBe(true);
  await vi.waitFor(() => expect(document.querySelector(".yk-box-note")?.textContent).toBe("Drag across an area, not along a line"));
  expect(app.call).not.toHaveBeenCalled();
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

it("Reply quoting this says which of the thread's messages the words are from", async () => {
  await installed();
  const message = document.createElement("div");
  message.className = "msg";
  message.dataset.msg = "m1#2";
  const words = document.createElement("p");
  words.className = "plain";
  words.textContent = "I decided to ship Friday";
  message.append(words);
  document.body.append(message);
  const rect = { left: 10, top: 10, right: 60, bottom: 30, width: 50, height: 20 } as DOMRect;
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(rect);
  vi.spyOn(Range.prototype, "getClientRects").mockReturnValue([rect] as unknown as DOMRectList);
  for (const type of ["pointerdown", "mousedown"]) words.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX: 10, clientY: 20 }));
  const range = document.createRange();
  range.selectNodeContents(words);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  for (const type of ["pointerup", "mouseup"]) words.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX: 60, clientY: 20 }));
  document.querySelector<HTMLButtonElement>(".yk-quote-reply")!.click();
  await vi.waitFor(() => expect(quote).toHaveBeenCalledExactlyOnceWith(project, "I decided to ship Friday", "m1#2"));
});

it("each button of a selection sends the descriptions that can go, or else the words that show", async () => {
  const [{ chat }, { provideBugReport }] = await Promise.all([import("../chat"), import("../help")]);
  await installed();
  const line = "Bring red shoes";
  chat.threads.set("p", [{ type: "sent", id: "i1", at: 1, to: "p", label: "AD", text: `<!-- yoke:imessage {"chat":"c","message":"m"} -->\n${line}` }]);
  app.state.status.set("p", { agents: [{ role: "sous" }] });
  const report = vi.fn();
  provideBugReport(report);
  const rect = { left: 200, top: 200, right: 300, bottom: 260 } as DOMRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(rect);
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [rect] });
  const card = (epic: string) => ({ kind: "bead", id: "b1", title: "Pack", epic });
  const row = { kind: "chat-message", id: "m1", text: line };
  for (const [under, sent] of [
    [[card("Trip"), row], [card("Trip"), row]],
    [[card(line), card("Trip")], [card("Trip")]],
    [[card(line)], [{ kind: "region", text: "Pack" }]],
  ]) {
    view.mockClear();
    document.body.innerHTML = under.map((c) => `<p data-yoke-context='${JSON.stringify(c)}'>Pack</p>`).join("");
    for (const [type, at] of [["pointerdown", 205], ["pointermove", 250], ["pointerup", 250]] as const) document.querySelector("p")!.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX: at, clientY: at }));
    await vi.waitFor(() => expect(view).toHaveBeenCalledTimes(1));
    const press = view.mock.calls[0]![2] as Record<"chat" | "help" | "bug", (shown: string) => void>;
    for (const name of ["chat", "help", "bug"] as const) {
      press[name](picture);
      const block: string = name === "bug" ? report.mock.lastCall![1].context : ask.mock.lastCall![2];
      expect(block.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)), name).toEqual(sent);
    }
  }
  provideBugReport(null);
  app.state.status.clear();
  chat.threads.delete("p");
});
