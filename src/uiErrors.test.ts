// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

const call = vi.fn(async (..._a: unknown[]) => null);
vi.mock("./app", () => ({ call }));

it("sends uncaught errors and unhandled rejections to the log", async () => {
  const { logUiErrors } = await import("./uiErrors");
  const target = new EventTarget() as unknown as Window;
  logUiErrors(target);
  const err = new TypeError("x is undefined");
  target.dispatchEvent(Object.assign(new Event("error"), { error: err, message: err.message }));
  target.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: "relay closed" }));
  expect(call.mock.calls.map(([cmd, a]) => [cmd, (a as { line: string }).line.split("\n")[0]])).toEqual([
    ["log_ui", "TypeError: x is undefined"],
    ["log_ui", "unhandled rejection: relay closed"],
  ]);
});
