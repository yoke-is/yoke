// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { withContext } from "../context";
import { registerTextSelection } from "./textSelection";

const project = { id: "p", name: "Demo", folder: "/demo", kitchen: { host: "local", name: "demo" } };
vi.mock("../app", () => ({ selectedProject: () => project, state: { mode: { kind: "view" }, view: "chat" } }));
const ask = vi.fn((..._args: unknown[]) => ({ el: document.createElement("div"), close: async () => {} }));
vi.mock("./popover", () => ({ openPopover: (...args: unknown[]) => ask(...args) }));
vi.mock("./selection", async (real) => ({ ...await real<typeof import("./selection")>(), pressOnText: (target: Element) => Boolean(target.closest(".plain")) }));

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
  expect(ask).toHaveBeenCalledTimes(2);
  expect(ask.mock.calls[1]?.[2]).toContain("non-text target");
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
  // The next drag still asks.
  blank.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 205, clientY: 205 }));
  blank.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, buttons: 1, clientX: 280, clientY: 250 }));
  blank.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0, clientX: 280, clientY: 250 }));
  expect(ask).toHaveBeenCalledTimes(1);
});
