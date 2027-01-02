// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => vi.fn());
vi.mock("./toast", () => ({ toast }));
import { editMessageDialog } from "./editMessage";

const press = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("dialog.edit-message button")].find((b) => b.textContent === label)!.click();
const open = () => {
  let answer = (_: string | null) => {};
  const save = vi.fn((_: string) => new Promise<string | null>((r) => { answer = r; }));
  const pause = { start: vi.fn((_: (names: string[]) => void) => {}), end: vi.fn(async () => {}) };
  editMessageDialog({ words: "Monday", carries: false, from: null, pause, save });
  const box = document.querySelector<HTMLTextAreaElement>("dialog.edit-message textarea")!;
  box.value = "Tuesday";
  box.dispatchEvent(new Event("input"));
  return { box, save, pause, answer: async (a: string | null) => { answer(a); await new Promise((r) => setTimeout(r, 0)); } };
};
beforeEach(() => {
  document.body.replaceChildren();
  toast.mockClear();
});

it("saves once however often Save is pressed, and closes when it is saved", async () => {
  const { box, save, answer } = open();
  press("Save");
  press("Save");
  expect(save.mock.calls).toEqual([["Tuesday"]]);
  expect(box.readOnly).toBe(true);
  await answer(null);
  expect(document.querySelector("dialog")).toBeNull();
});

it("keeps the words and says why when it isn't saved, and can try again", async () => {
  const { box, save, answer } = open();
  press("Save");
  await answer("Couldn't save it");
  expect([box.value, box.readOnly]).toEqual(["Tuesday", false]);
  expect(document.querySelector("[role=alert]")!.textContent).toBe("Couldn't save it");
  press("Save");
  expect(save).toHaveBeenCalledTimes(2);
});

it("says so when a save fails after the box was closed, and nothing when it went", async () => {
  const first = open();
  press("Save");
  press("Cancel");
  await first.answer("Couldn't save it");
  expect(toast.mock.calls).toEqual([["Couldn't save it"]]);
  const second = open();
  press("Save");
  press("Cancel");
  await second.answer(null);
  expect(toast).toHaveBeenCalledTimes(1);
});

it("pauses the agents from opening to closing, and says who is paused", () => {
  const { pause } = open();
  expect([pause.start.mock.calls.length, pause.end.mock.calls.length]).toEqual([1, 0]);
  const held = document.querySelector(".edit-message-held")!;
  expect(held.textContent).toBe("");
  const say = pause.start.mock.calls[0][0];
  say(["Ada"]);
  expect(held.textContent).toBe("Ada is paused while you edit, and goes on when you save or cancel.");
  say(["Ada", "Ben"]);
  expect(held.textContent).toBe("Ada and Ben are paused while you edit, and go on when you save or cancel.");
  press("Cancel");
  expect(pause.end).toHaveBeenCalledTimes(1);
});

it("lets the agents go on only once the new words went, and keeps them paused when they didn't", async () => {
  const first = open();
  press("Save");
  await first.answer("Couldn't save it");
  expect(first.pause.end).not.toHaveBeenCalled();
  press("Save");
  // Closed while the words are on their way: an agent told to go on now would go by the old ones.
  press("Cancel");
  expect(first.pause.end).not.toHaveBeenCalled();
  await first.answer(null);
  expect(first.pause.end).toHaveBeenCalledTimes(1);
  const second = open();
  press("Save");
  await second.answer(null);
  expect(second.pause.end).toHaveBeenCalledTimes(1);
});
