// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const running = { stopped: false, running: [], saved: true, global_key: true };
const call = vi.fn(async (cmd: string) => cmd === "stop_all" ? { ...running, stopped: true } : running);
vi.mock("../app", () => ({ call: (...args: [string]) => call(...args), render: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
const { stop, stopAll, watchStop } = await import("../stop");
const { confirmEmergencyStop, dismissEmergencyStop } = await import("./emergencyStop");
const { focusKeyed } = await import("../dom");

beforeEach(() => { call.mockClear(); stop.state = running; document.body.replaceChildren(); });
afterEach(() => { dismissEmergencyStop(); document.body.replaceChildren(); });
/** What had focus when ⌘⇧. was pressed. */
const field = () => focusKeyed(document.createElement("input"), "message");
const show = () => { const focused = field(); document.body.append(focused); focused.focus(); confirmEmergencyStop(() => void stopAll("button")); return focused; };
const dialog = () => document.querySelector<HTMLDialogElement>("dialog.emergency-stop")!;

it("does not stop when it opens or on Cancel, and focuses the safe choice", () => {
  const focused = show();
  expect(call).not.toHaveBeenCalled();
  expect(dialog().open).toBe(true);
  expect(dialog().textContent).toContain("Stop all agent work?");
  expect(document.activeElement).toBe(dialog().querySelector(".emergency-stop-cancel"));
  dialog().querySelector<HTMLButtonElement>(".emergency-stop-cancel")!.click();
  expect(dialog()).toBeNull();
  expect(call).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(focused);
});

it("confirms exactly once and duplicate clicks cannot stop twice", async () => {
  show();
  const confirm = dialog().querySelector<HTMLButtonElement>(".emergency-stop-yes")!;
  confirm.click(); confirm.click();
  expect(call).toHaveBeenCalledExactlyOnceWith("stop_all", { by: "button" });
  expect(dialog()).toBeNull();
  await Promise.resolve();
});

it("Escape and backdrop cancellation never stop agents", () => {
  show();
  dialog().dispatchEvent(new Event("cancel", { cancelable: true }));
  expect(dialog()).toBeNull();
  show();
  for (const type of ["pointerdown", "pointerup"]) dialog().dispatchEvent(new Event(type, { bubbles: true }));
  dialog().click();
  expect(dialog()).toBeNull();
  expect(call).not.toHaveBeenCalled();
});

it("keeps the immediate keyboard emergency path and dismisses a stale confirmation", async () => {
  watchStop();
  await Promise.resolve();
  call.mockClear(); show();
  window.dispatchEvent(new KeyboardEvent("keydown", { key: ".", metaKey: true, bubbles: true }));
  expect(call).toHaveBeenCalledExactlyOnceWith("stop_all", { by: "key" });
  await Promise.resolve();
  expect(dialog()).toBeNull();
});

it("cycles Tab and Shift-Tab within the confirmation", () => {
  show();
  const controls = [...dialog().querySelectorAll<HTMLButtonElement>("button")];
  controls.at(-1)!.focus();
  controls.at(-1)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
  expect(document.activeElement).toBe(controls[0]);
  controls[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
  expect(document.activeElement).toBe(controls.at(-1));
  expect(call).not.toHaveBeenCalled();
});

it("opens over another confirmation already on screen", async () => {
  const { confirmDialog } = await import("./confirmDialog");
  confirmDialog({ title: "Forget app?", detail: "", yes: "Forget", from: null, act: vi.fn() });
  show();
  expect(dialog().open).toBe(true);
  document.querySelector<HTMLButtonElement>(".confirm-dialog-cancel")!.click();
});

it("gives focus back to the control the page redrew meanwhile", () => {
  const focused = show();
  const redrawn = field();
  focused.replaceWith(redrawn);
  dialog().querySelector<HTMLButtonElement>(".emergency-stop-cancel")!.click();
  expect(document.activeElement).toBe(redrawn);
});
