// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
vi.mock("../app", () => ({ call: vi.fn() }));
const { msgMenu } = await import("./msgMenu");
it("starts the overflow menu with a message pill and a full-id copy action", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const show = vi.fn(); const key = "01M9MAJBPEPKKS6V7RJBGMYF46#2";
  const menu = msgMenu(() => "Text", { key, show }) as HTMLDetailsElement;
  expect(menu.querySelector(".message-menu-id")).toBeNull();
  menu.open = true;
  menu.dispatchEvent(new Event("toggle"));
  expect(menu.querySelector(".items")?.firstElementChild?.className).toBe("message-menu-id");
  menu.querySelector<HTMLButtonElement>('.message-menu-id .copy')!.click();
  await Promise.resolve(); await Promise.resolve();
  expect(writeText).toHaveBeenCalledWith(`msg-${key.split("#")[0]}`);
  menu.querySelector<HTMLButtonElement>('.msg-pill')!.click(); expect(show).toHaveBeenCalledWith(key);
  vi.unstubAllGlobals();
});
