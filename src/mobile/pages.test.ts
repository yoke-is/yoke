// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { createPages, pageTitle, type Page } from "./pages";

const SHOP: Page = { id: "p-1.shop", name: "ydp-1", label: "shop-stats" };
const GARDEN: Page = { id: "p-1", name: "ydp-2", label: "garden" };
const PROJECTS = [{ id: "p-1", name: "Garden plan", agents: [] }];

function made() {
  const lists: { give: (p: Page[]) => void; fail: () => void }[] = [];
  const opens: { done: () => void; fail: (why: unknown) => void }[] = [];
  const open = vi.fn((_: string) => new Promise<void>((done, fail) => opens.push({ done, fail })));
  const changed = vi.fn();
  const pages = createPages({ list: () => new Promise((give, fail) => lists.push({ give, fail: () => fail("no") })), open, changed });
  const rows = () => [...(pages.view(PROJECTS)?.querySelectorAll("button") ?? [])] as HTMLButtonElement[];
  const said = () => pages.view(PROJECTS)?.querySelector('[role="alert"]')?.textContent ?? null;
  return { pages, lists, opens, open, changed, rows, said };
}
const settled = () => new Promise((r) => setTimeout(r));

describe("the person's own pages on the phone", () => {
  it("are named as their project is on the Mac, or as their address says", () => {
    expect(pageTitle(GARDEN, PROJECTS)).toBe("Garden plan");
    expect(pageTitle(GARDEN, null)).toBe("Garden");
    // A named product isn't its project.
    expect(pageTitle(SHOP, PROJECTS)).toBe("Shop stats");
    expect(pageTitle({ id: "p-9", name: "ydp-3", label: null }, PROJECTS)).toBe("Page");
  });

  it("are read once each time Projects opens, and none shows nothing", async () => {
    const m = made();
    m.pages.see(null);
    expect(m.lists).toHaveLength(0);
    m.pages.see("u1");
    m.pages.see("u1");
    expect(m.lists).toHaveLength(1);
    expect(m.pages.view(PROJECTS)).toBeNull();
    m.lists[0].give([GARDEN, SHOP]);
    await settled();
    expect(m.changed).toHaveBeenCalledTimes(1);
    expect(m.rows().map((b) => b.textContent)).toEqual(["Garden plan", "Shop stats"]);
    m.pages.leave();
    m.pages.see("u1");
    // One that fails keeps what was there.
    m.lists[1].fail();
    await settled();
    expect(m.rows()).toHaveLength(2);
  });

  it("never show one account's pages to another", async () => {
    const m = made();
    m.pages.see("u1");
    m.pages.see("u2");
    m.lists[0].give([GARDEN]);
    await settled();
    expect(m.pages.view(PROJECTS)).toBeNull();
    m.lists[1].give([SHOP]);
    await settled();
    expect(m.rows().map((b) => b.textContent)).toEqual(["Shop stats"]);
    m.pages.see("u3");
    expect(m.pages.view(PROJECTS)).toBeNull();
  });

  it("open one at a time, and say why one didn't", async () => {
    const m = made();
    m.pages.see("u1");
    m.lists[0].give([GARDEN, SHOP]);
    await settled();
    m.rows()[1].click();
    expect(m.open).toHaveBeenCalledWith("ydp-1");
    expect(m.rows().map((b) => [b.textContent, b.disabled])).toEqual([["Garden plan", true], ["Shop statsOpening…", true]]);
    m.opens[0].fail("This page isn't up any more.");
    await settled();
    expect(m.said()).toBe("This page isn't up any more.");
    m.rows()[0].click();
    expect(m.said()).toBeNull();
    m.opens[1].done();
    await settled();
    expect(m.rows().map((b) => [b.textContent, b.disabled])).toEqual([["Garden plan", false], ["Shop stats", false]]);
  });

  it("don't tell someone else that a page didn't open", async () => {
    const m = made();
    m.pages.see("u1");
    m.lists[0].give([GARDEN]);
    await settled();
    m.rows()[0].click();
    m.pages.see("u2");
    m.lists[1].give([SHOP]);
    await settled();
    m.opens[0].fail("no");
    await settled();
    expect(m.said()).toBeNull();
    expect(m.rows()[0].disabled).toBe(false);
  });
});
