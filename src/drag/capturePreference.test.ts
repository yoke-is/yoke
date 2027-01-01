// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const role = vi.hoisted(() => ({ guest: false }));
vi.mock("../role", () => ({ guestWindow: () => role.guest }));

const KEY = "yoke.drag-capture";
let m: typeof import("./capturePreference");
beforeEach(async () => {
  vi.restoreAllMocks();
  vi.resetModules();
  localStorage.clear();
  document.body.replaceChildren();
  role.guest = false;
  m = await import("./capturePreference");
});
const press = (el: HTMLElement, label: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === label)!.click();

it("the note comes with the first three pictures, and then no more", () => {
  const close = vi.fn();
  expect([1, 2, 3, 4, 5].map(() => !!m.captureNote(close))).toEqual([true, true, true, false, false]);
  expect(m.dragCaptureOn()).toBe(true);
});

it("Got it takes the note away for good, and leaves the picture open and the feature on", () => {
  const close = vi.fn();
  const viewer = document.createElement("div");
  viewer.className = "image-dialog";
  const shut = Object.assign(document.createElement("button"), { className: "viewer-close" });
  viewer.append(shut, m.captureNote(close)!);
  document.body.append(viewer);
  press(viewer, "Got it");
  expect(viewer.querySelector(".capture-note")).toBeNull();
  expect(document.activeElement).toBe(shut);
  expect(close).not.toHaveBeenCalled();
  expect(m.captureNote(close)).toBeNull();
  expect(m.dragCaptureOn()).toBe(true);
});

it("Turn off closes the picture, stays off after a restart, and says where to turn it back on", async () => {
  const close = vi.fn();
  press(m.captureNote(close)!, "Turn off");
  expect(close).toHaveBeenCalledOnce();
  expect(document.querySelector(".toast")?.textContent).toBe("Drag to capture is off. You can turn it back on in Settings, under Drag to capture.");
  vi.resetModules();
  const again = await import("./capturePreference");
  expect(again.dragCaptureOn()).toBe(false);
  // Turned back on, the person knows what it does.
  again.setDragCapture(true);
  expect(again.dragCaptureOn()).toBe(true);
  expect(again.captureNote(close)).toBeNull();
});

it("in a guest's window, which has no Settings, the note and the toast name the account menu", () => {
  role.guest = true;
  const note = m.captureNote(() => {})!;
  expect(note.textContent).toContain("You can change this any time with Drag to capture in the account menu.");
  expect(note.textContent).not.toContain("Settings");
  press(note, "Turn off");
  expect(document.querySelector(".toast")?.textContent).toBe("Drag to capture is off. You can tick it again in the account menu.");
});

it("follows the choice in this window when storage can't be written, and reads damaged storage as on", () => {
  localStorage.setItem(KEY, "not json");
  expect(m.dragCaptureOn()).toBe(true);
  localStorage.setItem(KEY, "null");
  expect(m.dragCaptureOn()).toBe(true);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
  m.setDragCapture(false);
  expect(m.dragCaptureOn()).toBe(false);
});

it("an open Settings shows a choice made on the note", () => {
  const box = Object.assign(document.createElement("input"), { type: "checkbox", name: "drag_capture", checked: true });
  document.body.append(box);
  m.setDragCapture(false);
  expect(box.checked).toBe(false);
});

it("the note's Settings link closes the picture and opens the switch", () => {
  const close = vi.fn();
  const opened = vi.fn();
  window.addEventListener("yoke:open-settings", (e) => opened((e as CustomEvent).detail), { once: true });
  const note = m.captureNote(close)!;
  document.body.append(note);
  expect(note.textContent).toContain("any time in Settings, under Drag to capture.");
  note.querySelector<HTMLElement>(".settings-link")!.click();
  expect(close).toHaveBeenCalledOnce();
  expect(opened).toHaveBeenCalledWith("Drag to capture");
});
