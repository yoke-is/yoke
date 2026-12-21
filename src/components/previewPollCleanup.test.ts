// @vitest-environment happy-dom
// This file draws agent rows and deliberately stops nothing itself: the shared test setup
// (src/vitestSetup.ts) has to stop the preview poll a row starts, or its next tick lands after the
// DOM is gone and fails the run.
import { expect, it, vi } from "vitest";
import { polling } from "./previewPoll";

vi.mock("../app", () => ({ call: vi.fn(async () => null), render: vi.fn() }));

it("drawing an agent row starts the preview poll", async () => {
  const { agentPreview } = await import("./agentPreview");
  document.body.append(agentPreview("p", "app"));
  expect(polling()).toBe(true);
});

it("the next test finds no poll left running", () => {
  expect(polling()).toBe(false);
});

it("a fresh copy of the module stops the interval an older copy started", async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const older = await import("./agentPreview");
    document.body.append(older.agentPreview("p", "app"));
    expect(vi.getTimerCount()).toBe(1);
    vi.resetModules();
    (await import("./agentPreview")).stopPreviews();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
