// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
vi.mock("../app", () => ({ call: vi.fn() }));
const { msgMenu, openAgain } = await import("./msgMenu");
const { keepingFocus } = await import("../dom");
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

it("offers Delete below Add to Library only while it is allowed, checked each time it opens", () => {
  let allowed = true;
  const run = vi.fn();
  const menu = msgMenu(() => "Text", undefined, () => {}, { allowed: () => allowed, run }) as HTMLDetailsElement;
  const open = () => { menu.open = false; menu.open = true; menu.dispatchEvent(new Event("toggle")); };
  open();
  const labels = [...menu.querySelectorAll<HTMLButtonElement>("button.item")].filter((b) => !b.hidden).map((b) => b.textContent);
  expect(labels.slice(0, 2)).toEqual(["Add to Library", "Delete"]);
  menu.querySelector<HTMLButtonElement>("button.delete-message")!.click();
  expect(run).toHaveBeenCalledTimes(1);
  expect(menu.open).toBe(false);
  // An agent replied: the next opening doesn't offer it, and a stale press does nothing.
  allowed = false;
  open();
  const del = menu.querySelector<HTMLButtonElement>("button.delete-message")!;
  expect(del.hidden).toBe(true);
  del.click();
  expect(run).toHaveBeenCalledTimes(1);
});

it("has no Delete for a message that can't be deleted", () => {
  const menu = msgMenu(() => "Text", undefined, () => {}) as HTMLDetailsElement;
  menu.open = true; menu.dispatchEvent(new Event("toggle"));
  expect(menu.querySelector("button.delete-message")).toBeNull();
});

it("a press on an item doesn't take focus from the menu, which would close it before the click", () => {
  const menu = msgMenu(() => "Text", undefined, () => {}) as HTMLDetailsElement;
  menu.open = true; menu.dispatchEvent(new Event("toggle"));
  const press = (on: Element) => on.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  expect([...menu.querySelectorAll("button.item")].map(press)).toEqual([false, false, false]);
  expect(press(menu.querySelector("summary")!)).toBe(true);
});

it("keeps the channel list when the menu's toggle event comes after Move to channel was pressed, and starts over at the next opening", () => {
  const menu = msgMenu(() => "Text", undefined, null, null, { to: () => [{ id: "c1", name: "design" }], run: vi.fn() }) as HTMLDetailsElement;
  const toggled = () => menu.dispatchEvent(new Event("toggle"));
  const channels = () => menu.querySelectorAll(".choosing .move-channel").length;
  menu.open = true; toggled();
  menu.querySelector<HTMLButtonElement>(".move-message")!.click();
  toggled();
  expect(channels()).toBe(1);
  menu.open = false;
  menu.querySelector("summary")!.click();
  expect(channels()).toBe(0);
});

it("a redraw opens the menu again with the channel list that was showing, and leaves focus where it is", () => {
  const draw = () => msgMenu(() => "Text", { key: "m1", show: vi.fn() }, null, null, { to: () => [{ id: "c1", name: "design" }], run: vi.fn() }) as HTMLDetailsElement;
  const channels = (menu: HTMLElement) => menu.querySelectorAll(".choosing .move-channel").length;
  const [first, chosen] = [draw(), draw()];
  document.body.replaceChildren(first, chosen);
  openAgain(first, null);
  openAgain(chosen, 40);
  chosen.dispatchEvent(new Event("toggle")); // the browser's own, which comes later
  expect([channels(first), channels(chosen)]).toEqual([0, 1]);
  expect(chosen.querySelector(".move-channels")!.scrollTop).toBe(40);
  expect(document.activeElement).toBe(document.body);
  document.body.replaceChildren();
});

it("a channel keeps focus through two redraws, with the browser's toggle event between them", () => {
  const draw = () => msgMenu(() => "Text", { key: "m1", show: vi.fn() }, null, null, { to: () => [{ id: "c1", name: "design" }, { id: "c2", name: "sales" }], run: vi.fn() }) as HTMLDetailsElement;
  let menu = draw();
  document.body.replaceChildren(menu);
  openAgain(menu, 0);
  menu.querySelectorAll<HTMLButtonElement>(".move-channel")[1].focus();
  for (let redraws = 0; redraws < 2; redraws++) {
    menu.dispatchEvent(new Event("toggle"));
    keepingFocus(() => {
      menu = draw();
      document.body.replaceChildren(menu);
      openAgain(menu, 0);
    });
    expect([document.activeElement?.textContent, menu.contains(document.activeElement)]).toEqual(["#sales", true]);
  }
  document.body.replaceChildren();
});
