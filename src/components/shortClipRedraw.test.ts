// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

vi.mock("../app", () => ({ call: vi.fn(async () => "/tmp/Yoke-short-1.mp4"), render: vi.fn() }));
import { openShortClip, shortClipModal } from "./shortClip";

it("is the same dialog at each redraw, and a new one with the video", async () => {
  openShortClip();
  const first = shortClipModal()!;
  expect(shortClipModal()).toBe(first);
  first.querySelector<HTMLButtonElement>(".short-clip-record")!.click();
  await vi.waitFor(() => expect(shortClipModal()?.textContent).toContain("Your short is ready"));
  expect(shortClipModal()).not.toBe(first);
});
