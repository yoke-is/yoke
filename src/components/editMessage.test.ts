// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => vi.fn());
vi.mock("./toast", () => ({ toast }));
import { editMessageDialog } from "./editMessage";

const press = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("dialog.edit-message button")].find((b) => b.textContent === label)!.click();
const open = () => {
  let answer = (_: string | null) => {};
  const save = vi.fn((_: string) => new Promise<string | null>((r) => { answer = r; }));
  editMessageDialog({ words: "Monday", carries: false, from: null, save });
  const box = document.querySelector<HTMLTextAreaElement>("dialog.edit-message textarea")!;
  box.value = "Tuesday";
  box.dispatchEvent(new Event("input"));
  return { box, save, answer: async (a: string | null) => { answer(a); await new Promise((r) => setTimeout(r, 0)); } };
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
