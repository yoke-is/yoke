import { expect, it } from "vitest";

it("gives each test longer than vitest's 5 s, which a slow CI runner or a loaded Mac runs past", ({ task }) => {
  expect(task.timeout).toBeGreaterThanOrEqual(20_000);
});
