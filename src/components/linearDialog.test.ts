// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { linearForm } from "./linearDialog";

const { call } = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("../app", () => ({ call }));
const p = { id: "local", name: "Example", folder: "/repo", kitchen: { host: "local", name: "example" }, task_tracker: "linear" as const };
const changed = vi.fn();
beforeEach(() => {
  call.mockReset();
  changed.mockReset();
});
const send = async (form: HTMLElement) => {
  form.dispatchEvent(new Event("submit", { cancelable: true }));
  await new Promise((done) => setTimeout(done));
};

it("switches back to Beads, asks for no key and warns that it can't be undone", async () => {
  const form = linearForm(p, changed);
  expect(form.querySelector("input, select")).toBeNull();
  expect(form.textContent).toContain("you can’t switch to it again");
  call.mockResolvedValueOnce("beads");
  await send(form);
  expect(call).toHaveBeenCalledExactlyOnceWith("change_task_tracker", { id: "local", selection: null });
  expect(changed).toHaveBeenCalledExactlyOnceWith("beads");
});

it("says why it couldn't switch, stays on Linear and can be tried again", async () => {
  const form = linearForm(p, changed);
  call.mockRejectedValueOnce({ message: "The task tracker changed." });
  await send(form);
  expect(form.querySelector("[role=status]")!.textContent).toBe("The task tracker changed.");
  expect(changed).not.toHaveBeenCalled();
  expect(form.querySelector("button")!.disabled).toBe(false);
});

it("sends one switch however often it's pressed", async () => {
  const form = linearForm(p, changed);
  let finish!: (tracker: string) => void;
  call.mockReturnValueOnce(new Promise((done) => (finish = done)));
  await send(form);
  await send(form);
  expect(call).toHaveBeenCalledTimes(1);
  finish("beads");
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
});
