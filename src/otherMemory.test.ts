// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { otherMemory } from "./otherMemory";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const button = (el: HTMLElement, text: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === text)!;

it("shows nothing when no other account's Memory is on this Mac", async () => {
  const call = vi.fn(async () => []);
  const el = otherMemory(call as never);
  await tick();
  expect(el.childElementCount).toBe(0);
  expect(call).toHaveBeenCalledWith("memory_others");
});

it("asks before moving the listed accounts' Memory to the Trash, and Cancel moves nothing", async () => {
  const call = vi.fn(async (cmd: string) => (cmd === "memory_others" ? ["user_a", "user_b"] : 2));
  const el = otherMemory(call as never);
  await tick();
  expect(el.textContent).toContain("Memory from 2 other accounts is still on this Mac.");
  button(el, "Move to Trash…").click();
  expect(el.textContent).toContain("Move Memory from 2 other accounts to the Trash?");
  button(el, "Cancel").click();
  expect(call).not.toHaveBeenCalledWith("memory_trash_others", expect.anything());
  button(el, "Move to Trash…").click();
  button(el, "Move to Trash").click();
  await tick();
  expect(call).toHaveBeenCalledWith("memory_trash_others", { users: ["user_a", "user_b"] });
  expect(el.textContent).toContain("Moved Memory from 2 other accounts to the Trash.");
});

it("says what went wrong when the move fails", async () => {
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "memory_others") return ["user_a"];
    throw { kind: "invalid", message: "Yoke couldn't move Memory for user_a to the Trash. Moved 0 before it." };
  });
  const el = otherMemory(call as never);
  await tick();
  expect(el.textContent).toContain("Memory from 1 other account is still");
  button(el, "Move to Trash…").click();
  button(el, "Move to Trash").click();
  await tick();
  await tick();
  expect(el.textContent).toContain("couldn't move Memory for user_a");
  expect(button(el, "Move to Trash…"), "offered again to retry").toBeDefined();
});

it("says so when nothing was left to move", async () => {
  const call = vi.fn(async (cmd: string) => (cmd === "memory_others" ? ["user_a"] : 0));
  const el = otherMemory(call as never);
  await tick();
  button(el, "Move to Trash…").click();
  button(el, "Move to Trash").click();
  await tick();
  expect(el.textContent).toContain("Nothing to move");
  expect(el.textContent).not.toContain("Moved Memory from 0");
});
