// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ render: vi.fn(), call: vi.fn(async (name: string) => (name === "self_dm_list" ? [] : null)), state: { projects: [] } }));
vi.mock("../app", () => app);

it("saves a note with the key the person picked, and leaves plain Return for a new line", async () => {
  const { setCmdReturnSends } = await import("../sendKey");
  const { openSelf } = await import("../selfDm");
  const { selfDmPanel } = await import("./selfDmPanel");
  openSelf("user_ada");
  const panel = selfDmPanel("user_ada")!;
  const box = panel.querySelector("textarea")!;
  expect([...panel.querySelectorAll(".send-key-hint span")].map((s) => s.textContent)).toEqual([
    "Return to save, Shift+Return for a new line", "⌘Return to save, Return for a new line"]);
  const press = (o: KeyboardEventInit = {}) => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true, ...o }));
  const saved = () => app.call.mock.calls.filter(([name]) => name === "self_dm_add").length;

  setCmdReturnSends(true);
  box.value = "Buy milk";
  expect(press()).toBe(true);
  expect(saved()).toBe(0);
  expect(press({ metaKey: true })).toBe(false);
  expect(saved()).toBe(1);

  setCmdReturnSends(false);
  await vi.waitFor(() => expect(box.value).toBe(""));
  box.value = "Buy bread";
  expect(press()).toBe(false);
  expect(saved()).toBe(2);
});
