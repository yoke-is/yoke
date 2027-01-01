// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn() }));
vi.mock("../app", () => app);
import { openShortClip, shortClipModal } from "./shortClip";

it("without Screen Recording stays up, says why and to reopen Yoke, and opens its settings; with it, records", async () => {
  let access = "not_granted";
  app.call.mockImplementation(async (cmd: string) => (cmd === "screenshot_access" ? access : cmd === "short_clip_record" ? "/tmp/Yoke-short-1.mp4" : null));
  const shown: boolean[] = [];
  app.render.mockImplementation(() => shown.push(!!shortClipModal()));
  const record = () => shortClipModal()!.querySelector<HTMLButtonElement>(".short-clip-record")!.click();
  const status = () => shortClipModal()?.querySelector("[role=status]")?.textContent;
  // `shown`: whether the dialog was up at each redraw. It steps aside only while it records.
  openShortClip();
  record();
  await vi.waitFor(() => expect(status()).toBe("Yoke needs Screen Recording to record a short. Turn it on for Yoke in System Settings, then reopen Yoke. If it's already on, just reopen Yoke."));
  expect(shown).toEqual([true, true]);
  [...shortClipModal()!.querySelectorAll("button")].find((b) => b.textContent === "Open System Settings")!.click();
  expect(app.call.mock.calls.map(([cmd]) => cmd)).toEqual(["screenshot_access", "screenshot_open_settings"]);
  access = "granted";
  record();
  await vi.waitFor(() => expect(status()).toContain("Your short is ready: Yoke-short-1.mp4."));
  expect(shown).toEqual([true, true, false, true]);
});
