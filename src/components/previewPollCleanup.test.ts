// @vitest-environment happy-dom
// This file draws agent rows and deliberately stops nothing itself: the shared test setup
// (src/vitestSetup.ts) has to stop the preview poll a row starts, or its next tick lands after the
// DOM is gone and fails the run.
import { expect, it, vi } from "vitest";

vi.mock("../app", () => ({ call: vi.fn(async () => null), render: vi.fn() }));

it("drawing an agent row starts the preview poll", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { agentPreview } = await import("./agentPreview");
  document.body.append(agentPreview("p", "app"));
  expect(vi.getTimerCount()).toBe(1);
});

it("the next test finds no poll left running", () => {
  expect(vi.getTimerCount()).toBe(0);
});

it("a fresh copy of the module stops the poll an older copy started", async () => {
  const older = await import("./agentPreview");
  document.body.append(older.agentPreview("p", "app"));
  expect(vi.getTimerCount()).toBe(1);
  vi.resetModules();
  const fresh = await import("./agentPreview");
  fresh.stopPreviews();
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});
