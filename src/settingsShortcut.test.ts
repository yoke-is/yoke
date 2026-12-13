// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
const app = vi.hoisted(() => ({ setMode: vi.fn() }));
const events = vi.hoisted(() => ({ listen: vi.fn(async (_event: string, _callback: () => void) => vi.fn()) }));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/api/event", () => events);
import { installSettingsShortcut } from "./settingsShortcut";
let dispose = () => {};
afterEach(() => { dispose(); vi.clearAllMocks(); document.body.replaceChildren(); });
it("opens Settings from a focused field even when the field swallows keys", () => {
  dispose = installSettingsShortcut();
  const field = document.createElement("textarea");
  document.body.append(field); field.focus();
  field.addEventListener("keydown", (e) => e.stopPropagation());
  const event = new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true, cancelable: true });
  field.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(app.setMode).toHaveBeenCalledWith({ kind: "settings" });
});
it("routes the native menu event to the same Settings action", () => {
  dispose = installSettingsShortcut();
  expect(events.listen).toHaveBeenCalledWith("open-settings", expect.any(Function));
  const callback = events.listen.mock.calls[0]?.[1] as unknown as () => void;
  callback();
  expect(app.setMode).toHaveBeenCalledWith({ kind: "settings" });
});
it.each([{ key: "," }, { key: ",", ctrlKey: true }, { key: ",", metaKey: true, shiftKey: true }, { key: ",", metaKey: true, altKey: true }, { key: ",", metaKey: true, isComposing: true }, { key: "k", metaKey: true }])("leaves unrelated key combinations alone: %j", (init) => {
  dispose = installSettingsShortcut();
  window.dispatchEvent(new KeyboardEvent("keydown", init));
  expect(app.setMode).not.toHaveBeenCalled();
});
it("removes both listeners when disposed", async () => {
  const unlisten = vi.fn();
  events.listen.mockResolvedValueOnce(unlisten);
  dispose = installSettingsShortcut(); dispose();
  window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true }));
  await Promise.resolve();
  await Promise.resolve();
  expect(unlisten).toHaveBeenCalledOnce();
  expect(app.setMode).not.toHaveBeenCalled();
});
