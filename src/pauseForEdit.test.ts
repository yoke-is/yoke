// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const call = vi.hoisted(() => vi.fn());
vi.mock("./app", async (real) => ({ ...(await real<object>()), call }));
import { EDIT_HOLD_MS, pauseForEdit } from "./chat";

const asked = () => call.mock.calls.map(([cmd]) => cmd);
beforeEach(() => { vi.useFakeTimers(); call.mockReset(); });
afterEach(() => vi.useRealTimers());

it("holds the agents, says so again while the box is open, and stops asking once it closes", async () => {
  call.mockResolvedValue(["Ada"]);
  const held = vi.fn();
  const pause = pauseForEdit({ id: "p" } as never, "m1");
  pause.start(held);
  await vi.advanceTimersByTimeAsync(EDIT_HOLD_MS);
  expect(call.mock.calls).toEqual([["chat_edit_pause", { id: "p", message: "m1" }], ["chat_edit_pause", { id: "p", message: "m1" }]]);
  expect(held).toHaveBeenLastCalledWith(["Ada"]);
  await pause.end();
  await pause.end();
  await vi.advanceTimersByTimeAsync(EDIT_HOLD_MS * 3);
  expect(asked()).toEqual(["chat_edit_pause", "chat_edit_pause", "chat_edit_resume"]);
});

it("tells them to go on only after a pause still on its way", async () => {
  let done = (_: string[]) => {};
  call.mockImplementationOnce(() => new Promise((r) => { done = r; })).mockResolvedValue(null);
  const held = vi.fn();
  const pause = pauseForEdit({ id: "p" } as never, "m1");
  pause.start(held);
  await vi.advanceTimersByTimeAsync(0);
  const ended = pause.end();
  await vi.advanceTimersByTimeAsync(0);
  expect(asked()).toEqual(["chat_edit_pause"]);
  done(["Ada"]);
  await ended;
  expect(asked()).toEqual(["chat_edit_pause", "chat_edit_resume"]);
  expect(held).not.toHaveBeenCalled();
});

it("leaves the edit alone when the agents can't be paused or told to go on", async () => {
  call.mockRejectedValue({ kind: "unreachable", message: "that Mac is asleep" });
  const held = vi.fn();
  const pause = pauseForEdit({ id: "p" } as never, "m1");
  pause.start(held);
  await vi.advanceTimersByTimeAsync(0);
  await expect(pause.end()).resolves.toBeUndefined();
  expect(held).not.toHaveBeenCalled();
});
