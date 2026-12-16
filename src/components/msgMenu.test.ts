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

it("heads the apps 'Draft in…', each with its icon, and says nothing more about drafting", () => {
  const menu = msgMenu(() => "Text") as HTMLDetailsElement;
  expect(menu.querySelector(".draft-label")).toBeNull();
  menu.open = true; menu.dispatchEvent(new Event("toggle"));
  expect(menu.querySelector(".draft-label")?.textContent).toBe("Draft in…");
  const apps = [...menu.querySelectorAll("button.item")];
  expect(apps.map(b => b.getAttribute("aria-label"))).toEqual(["Draft in Grok", "Draft in Codex"]);
  expect(apps.map(b => [b.textContent, b.querySelector(".product-icon svg") !== null])).toEqual([["Grok", true], ["Codex", true]]);
  expect(menu.textContent).not.toContain("About drafting");
  // The tooltip still says the draft is sent from the other app, not from here.
  expect(apps.every((b) => b.getAttribute("title")?.includes("for you to send there"))).toBe(true);
  expect(menu.querySelector("details details, .draft-help")).toBeNull();
  // Opening again adds nothing twice.
  menu.open = false; menu.open = true; menu.dispatchEvent(new Event("toggle"));
  expect(menu.querySelectorAll(".draft-label")).toHaveLength(1);
});
