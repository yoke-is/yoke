// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Rect } from "./selection";
import { installTextSelection, registerTextSelection } from "./textSelection";
vi.mock("./selection", async (real) => ({ ...await real<typeof import("./selection")>(), pressOnText: (target: Element) => target.matches("p") }));

let off: () => void;
const writeText = vi.fn(async (_text: string) => {});
const asked = vi.fn();
const makeAsk = vi.fn((_text: string, _rect: Rect) => asked);
beforeEach(() => {
  writeText.mockReset().mockResolvedValue(undefined);
  asked.mockReset();
  makeAsk.mockClear();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue({ left: 20, top: 20, right: 90, bottom: 40, width: 70, height: 20 } as DOMRect);
  off = installTextSelection(makeAsk);
});
afterEach(() => { off(); document.body.replaceChildren(); window.getSelection()?.removeAllRanges(); vi.restoreAllMocks(); });
function drag(text = "chosen words", distance = 60, into: HTMLElement = document.body) {
  const p = document.createElement("p");
  p.textContent = text;
  into.append(p);
  p.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 20, clientY: 25 }));
  const range = document.createRange();
  range.selectNodeContents(p);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  p.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 20 + distance, clientY: 25 }));
  return p;
}
const status = () => document.querySelector(".yk-copy-status")?.textContent;

it("keeps the selection, never asks automatically, and does not copy an ordinary click", async () => {
  drag("a click", 2);
  expect(writeText).not.toHaveBeenCalled();
  const p = drag();
  await vi.waitFor(() => expect(status()).toBe("Copied"));
  expect(window.getSelection()?.toString()).toBe("chosen words");
  expect(document.querySelector(".yk-copy-status svg")).not.toBeNull();
  expect(asked).not.toHaveBeenCalled();
  expect(makeAsk).toHaveBeenCalledWith("chosen words", expect.objectContaining({ left: 20, bottom: 40 }), p);
  const button = document.querySelector(".yk-copy-ask") as HTMLButtonElement;
  button.click();
  button.click();
  expect(asked).toHaveBeenCalledOnce();
  expect(document.querySelector(".yk-copy")).toBeNull();
});

it("shows its bar and reply button inside an open dialog, where they can be pressed", async () => {
  off();
  off = installTextSelection(makeAsk, () => () => {});
  const dialog = document.createElement("dialog");
  document.body.append(dialog);
  dialog.showModal();
  drag("words in a dialog", 60, dialog);
  await vi.waitFor(() => expect(status()).toBe("Copied"));
  expect(document.querySelector(".yk-copy")?.parentElement).toBe(dialog);
  expect(document.querySelector(".yk-quote-reply")?.parentElement).toBe(dialog);
  dialog.close();
});

it("shows copy failure honestly and allows retry without sending the selection", async () => {
  writeText.mockRejectedValueOnce(new Error("denied"));
  drag();
  await vi.waitFor(() => expect(status()).toBe("Copy failed"));
  const retry = document.querySelector<HTMLButtonElement>(".yk-copy-retry")!;
  expect(retry.hidden).toBe(false);
  expect(document.querySelector(".yk-copy-status svg")).toBeNull();
  retry.click();
  await vi.waitFor(() => expect(status()).toBe("Copied"));
  expect(writeText).toHaveBeenCalledTimes(2);
  expect(asked).not.toHaveBeenCalled();
});

it("a late clipboard answer cannot relabel a newer selection or reopen a dismissed popup", async () => {
  let finish = () => {};
  writeText.mockImplementationOnce(() => new Promise<void>((r) => { finish = r; }));
  drag("old selection");
  expect(status()).toBe("Copying…");
  drag("new selection");
  await vi.waitFor(() => expect(status()).toBe("Copied"));
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  finish();
  await Promise.resolve();
  expect(document.querySelector(".yk-copy")).toBeNull();
  expect(makeAsk.mock.calls.map((a) => a[0])).toEqual(["old selection", "new selection"]);
});

it("reads a terminal's own selected text rather than an unrelated DOM selection", async () => {
  const host = document.createElement("div");
  const canvas = document.createElement("canvas");
  host.append(canvas); document.body.append(host);
  registerTextSelection(host, () => "terminal output\nnext line");
  canvas.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 10, clientY: 10 }));
  canvas.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 100, clientY: 10 }));
  await vi.waitFor(() => expect(status()).toBe("Copied"));
  expect(writeText).toHaveBeenCalledWith("terminal output\nnext line");
  expect(asked).not.toHaveBeenCalled();
});

it("leaves editable text alone and dismisses on outside press, scroll, or cancelled selection", () => {
  const area = document.createElement("textarea");
  document.body.append(area);
  area.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 10, clientY: 10 }));
  area.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 100, clientY: 10 }));
  expect(writeText).not.toHaveBeenCalled();
  drag();
  document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  expect(document.querySelector(".yk-copy")).toBeNull();
  drag();
  window.dispatchEvent(new WheelEvent("wheel"));
  expect(document.querySelector(".yk-copy")).toBeNull();
  drag();
  window.dispatchEvent(new Event("pointercancel"));
  expect(document.querySelector(".yk-copy")).toBeNull();
});

it("keeps the highlight when the app reparents the same message during a poll redraw", async () => {
  const p = drag();
  await vi.waitFor(() => expect(status()).toBe("Copied"));
  const parent = document.createElement("main");
  window.getSelection()!.removeAllRanges();
  parent.append(p);
  document.body.append(parent);
  await vi.waitFor(() => expect(window.getSelection()?.toString()).toBe("chosen words"));
  expect(document.querySelector(".yk-copy")).not.toBeNull();
  expect(writeText).toHaveBeenCalledOnce();
});

it("restores the selected range when a chat poll rebuilds a message with the same id", async () => {
  const p = drag();
  const message = document.createElement("div");
  message.dataset.msg = "reply-1";
  message.append(p); document.body.append(message);
  // Select again now that the message has its stable identity.
  p.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 20, clientY: 25 }));
  const range = document.createRange(); range.selectNodeContents(p);
  window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
  p.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 80, clientY: 25 }));
  await vi.waitFor(() => expect(status()).toBe("Copied"));
  const replacement = message.cloneNode(true);
  window.getSelection()!.removeAllRanges();
  message.replaceWith(replacement);
  await vi.waitFor(() => expect(window.getSelection()?.toString()).toBe("chosen words"));
  expect(document.querySelector(".yk-copy")).not.toBeNull();
});

it("copies after native selection autoscroll and ignores programmatic scroll after a redraw", async () => {
  const p = document.createElement("p"); p.textContent = "chosen words"; document.body.append(p);
  p.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 20, clientY: 25 }));
  document.dispatchEvent(new Event("scroll"));
  const range = document.createRange(); range.selectNodeContents(p);
  window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
  p.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 80, clientY: 25 }));
  await vi.waitFor(() => expect(status()).toBe("Copied"));
  document.dispatchEvent(new Event("scroll"));
  expect(document.querySelector(".yk-copy")).not.toBeNull();
  window.dispatchEvent(new WheelEvent("wheel"));
  expect(document.querySelector(".yk-copy")).toBeNull();
});

it("dismisses a removed terminal selection instead of staying on Copying after a late answer", async () => {
  let finish = () => {};
  writeText.mockImplementationOnce(() => new Promise<void>((r) => { finish = r; }));
  const host = document.createElement("div"); document.body.append(host);
  registerTextSelection(host, () => "terminal output");
  host.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 10, clientY: 10 }));
  host.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 80, clientY: 10 }));
  expect(status()).toBe("Copying…");
  host.remove();
  finish();
  await vi.waitFor(() => expect(document.querySelector(".yk-copy")).toBeNull());
});

it.each(["input", "textarea", "div"])("yields to keyboard focus in %s instead of restoring old message text", async (tag) => {
  const field = document.createElement(tag);
  if (tag === "div") { field.contentEditable = "true"; field.tabIndex = 0; }
  document.body.append(field);
  drag();
  await vi.waitFor(() => expect(status()).toBe("Copied"));
  (document.querySelector(".yk-copy-ask") as HTMLButtonElement).focus();
  expect(document.querySelector(".yk-copy")).not.toBeNull();
  field.focus();
  window.getSelection()!.removeAllRanges();
  document.dispatchEvent(new Event("selectionchange"));
  await vi.waitFor(() => expect(document.querySelector(".yk-copy")).toBeNull());
  expect(document.activeElement).toBe(field);
  expect(window.getSelection()?.toString()).toBe("");
  expect(writeText).toHaveBeenCalledOnce();
});

it("puts a reply icon at the selection's right end when there is a reply to make, and it goes with the selection", async () => {
  off();
  const replied = vi.fn();
  const makeReply = vi.fn((text: string, origin: Element | null) => (origin?.matches("p.msg-text") ? () => replied(text) : null));
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [{ left: 20, top: 20, right: 90, bottom: 40, width: 70, height: 20 }, { left: 20, top: 44, right: 150, bottom: 64, width: 130, height: 20 }] });
  off = installTextSelection(makeAsk, makeReply);
  drag("not a message");
  expect(document.querySelector(".yk-quote-reply")).toBeNull();
  const message = () => {
    const p = document.createElement("p");
    p.className = "msg-text";
    p.textContent = "from a message";
    document.body.append(p);
    p.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 20, clientY: 25 }));
    const range = document.createRange();
    range.selectNodeContents(p);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    p.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 80, clientY: 25 }));
  };
  message();
  const icon = document.querySelector<HTMLButtonElement>(".yk-quote-reply")!;
  expect(icon.getAttribute("aria-label")).toBe("Reply quoting this");
  expect(icon.style.left).toBe("154px");
  expect(icon.style.top).toBe(`${44 + (20 - icon.getBoundingClientRect().height) / 2}px`);
  // A real click presses first; the press must leave the icon in place.
  icon.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 160, clientY: 54 }));
  expect(icon.isConnected).toBe(true);
  icon.click();
  expect(replied).toHaveBeenCalledExactlyOnceWith("from a message");
  expect(document.querySelector(".yk-quote-reply")).toBeNull();
  expect(document.querySelector(".yk-copy")).toBeNull();
  message();
  expect(document.querySelector(".yk-quote-reply")).not.toBeNull();
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  expect(document.querySelector(".yk-quote-reply")).toBeNull();
});

describe("the reply icon", () => {
  const replied = vi.fn();
  let lines: { left: number; top: number; right: number; bottom: number; width: number; height: number }[];
  beforeEach(() => {
    off();
    replied.mockReset();
    lines = [{ left: 20, top: 100, right: 90, bottom: 120, width: 70, height: 20 }];
    Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => lines });
    off = installTextSelection(makeAsk, (text, origin) => (origin?.closest(".msg") ? () => replied(text) : null));
  });
  function thread() {
    const box = document.createElement("div");
    box.className = "thread";
    vi.spyOn(box, "getBoundingClientRect").mockReturnValue({ left: 0, top: 50, right: 400, bottom: 300, width: 400, height: 250 } as DOMRect);
    const msg = document.createElement("div");
    msg.className = "msg";
    msg.dataset.msg = "m1";
    const p = document.createElement("p");
    p.textContent = "words in a message";
    msg.append(p); box.append(msg); document.body.append(box);
    return p;
  }
  function select(p: Element) {
    const range = document.createRange();
    range.selectNodeContents(p);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  }
  const reply = () => document.querySelector<HTMLElement>(".yk-quote-reply");

  it("shows for a Shift+arrow selection inside one message, alone, and replies with its words", () => {
    const p = thread();
    p.parentElement!.tabIndex = 0;
    p.parentElement!.focus();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true }));
    select(p);
    expect(reply()?.style.left).toBe("94px");
    expect(document.querySelector(".yk-copy")).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
    reply()!.click();
    expect(replied).toHaveBeenCalledExactlyOnceWith("words in a message");
    expect(reply()).toBeNull();
  });

  it("follows a growing keyboard selection and ignores selections a press made or outside a message", () => {
    const p = thread();
    const other = document.createElement("p");
    other.textContent = "not a message";
    document.body.append(other);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true }));
    select(other);
    expect(reply()).toBeNull();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true }));
    select(p);
    lines = [{ left: 20, top: 100, right: 150, bottom: 120, width: 130, height: 20 }];
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true }));
    select(p.firstChild!.parentElement!);
    expect(document.querySelectorAll(".yk-quote-reply")).toHaveLength(1);
    expect(reply()?.style.left).toBe("154px");
    // A double-click selects without a drag: no icon, as before.
    p.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 20, clientY: 110 }));
    select(p);
    expect(reply()).toBeNull();
  });

  it("keeps beside the selection's end on scroll and resize, inside the thread, and hides once the end leaves it", async () => {
    const p = thread();
    p.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 20, clientY: 110 }));
    select(p);
    p.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 90, clientY: 110 }));
    expect(document.querySelector(".yk-copy")).not.toBeNull();
    expect(reply()?.style.top).toBe("110px");
    window.dispatchEvent(new WheelEvent("wheel"));
    expect(document.querySelector(".yk-copy")).toBeNull();
    lines = [{ left: 20, top: 60, right: 90, bottom: 80, width: 70, height: 20 }];
    p.closest(".thread")!.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(reply()?.style.top).toBe("70px"));
    expect(reply()!.style.visibility).toBe("");
    lines = [{ left: 20, top: 20, right: 90, bottom: 40, width: 70, height: 20 }];
    p.closest(".thread")!.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(reply()?.style.visibility).toBe("hidden"));
    lines = [{ left: 300, top: 200, right: 420, bottom: 220, width: 120, height: 20 }];
    window.dispatchEvent(new Event("resize"));
    await vi.waitFor(() => expect(reply()?.style.visibility).toBe(""));
    expect(reply()!.style.left).toBe(`${392 - reply()!.getBoundingClientRect().width}px`);
    reply()!.click();
    expect(replied).toHaveBeenCalledExactlyOnceWith("words in a message");
  });
});
