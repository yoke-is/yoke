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

it("keeps full drafting limits available with unambiguous action names", () => {
  const menu = msgMenu(() => "Text") as HTMLDetailsElement;
  expect(menu.querySelector(".draft-more")).toBeNull();
  menu.open = true; menu.dispatchEvent(new Event("toggle"));
  expect([...menu.querySelectorAll("button.item")].map(b => b.getAttribute("aria-label"))).toEqual(["Draft in Grok", "Draft in Codex"]);
  const more = menu.querySelector<HTMLDetailsElement>("details.draft-more")!;
  expect(more.querySelector("summary")?.textContent).toBe("About drafting");
  expect(more.querySelector("summary")?.getAttribute("aria-label")).toBe("About drafting");
  expect(more.open).toBe(false);
  expect(more.textContent).toContain("You send it in the other app.");
  expect(more.textContent).toContain("Claude desktop isn't available");
});
