// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { createPages, pageRows, type Page } from "./pages";

const SHOP: Page = { id: "p-1.shop", name: "ydp-1" };
const GARDEN: Page = { id: "p-1", name: "ydp-2" };
const PROJECTS = [{ id: "p-1", name: "Garden plan", agents: [], pages: [{ id: "p-1.shop", name: "Shop stats" }] }];

function made() {
  const lists: { give: (p: Page[]) => void; fail: () => void }[] = [];
  const opens: { done: () => void; fail: (why: unknown) => void }[] = [];
  const open = vi.fn((_: string) => new Promise<void>((done, fail) => opens.push({ done, fail })));
  const changed = vi.fn();
  const pages = createPages({ list: () => new Promise((give, fail) => lists.push({ give, fail: () => fail(null) })), open, changed });
  const rows = () => [...(pages.view(PROJECTS)?.querySelectorAll("button") ?? [])] as HTMLButtonElement[];
  const said = () => pages.view(PROJECTS)?.querySelector('[role="alert"]')?.textContent ?? null;
  return { pages, lists, opens, open, changed, rows, said };
}
const settled = () => new Promise((r) => setTimeout(r));

describe("the person's own pages on the phone", () => {
  it("go by the names the Mac has, and no two unnamed ones read the same", () => {
    const rows = (projects: Parameters<typeof pageRows>[1]) => pageRows([GARDEN, SHOP, { id: "p-1.blog", name: "ydp-3" }, { id: "p-9", name: "ydp-4" }], projects).map((r) => [r.title, r.of]);
    expect(rows(PROJECTS)).toEqual([["Garden plan", null], ["Shop stats", "Garden plan"], ["Page 1", "Garden plan"], ["Page 2", null]]);
    // A Mac on an earlier version names its projects alone.
    expect(rows([{ id: "p-1", name: "Garden plan", agents: [] }])).toEqual([["Garden plan", null], ["Page 1", "Garden plan"], ["Page 2", "Garden plan"], ["Page 3", null]]);
    // Nothing heard from the Mac yet.
    expect(rows(null)).toEqual([["Page 1", null], ["Page 2", null], ["Page 3", null], ["Page 4", null]]);
  });

  it("say when they couldn't be checked, and ask again when told to", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const m = made();
    m.pages.see("u1");
    m.lists[0].fail();
    await settled();
    expect(m.said()).toBe("Yoke couldn't check your pages. Try again.");
    expect(log).toHaveBeenCalledTimes(1);
    m.rows()[0].click();
    m.pages.see("u1");
    // The section stays while the answer is on its way.
    const section = () => m.pages.view(PROJECTS)?.textContent;
    expect(section()).toBe("Your pagesChecking…");
    m.lists[1].fail();
    await settled();
    expect(m.said()).toBe("Yoke couldn't check your pages. Try again.");
    m.rows()[0].click();
    m.pages.see("u1");
    m.lists[2].give([GARDEN]);
    await settled();
    expect(m.said()).toBeNull();
    expect(m.rows().map((b) => b.textContent)).toEqual(["Garden plan"]);
    log.mockRestore();
  });

  it("are what the newest look found, whichever answers last", async () => {
    const m = made();
    m.pages.see("u1");
    m.pages.leave();
    m.pages.see("u1");
    m.lists[1].give([SHOP]);
    await settled();
    m.lists[0].give([GARDEN]);
    await settled();
    expect(m.rows().map((b) => b.textContent)).toEqual(["Shop statsGarden plan"]);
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
    expect(m.rows().map((b) => b.textContent)).toEqual(["Garden plan", "Shop statsGarden plan"]);
    m.pages.leave();
    m.pages.see("u1");
    // One that fails keeps what was there.
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    m.lists[1].fail();
    await settled();
    log.mockRestore();
    expect(m.rows()).toHaveLength(2);
    expect(m.said()).toBeNull();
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
    expect(m.rows().map((b) => b.textContent)).toEqual(["Shop statsGarden plan"]);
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
    expect(m.rows().map((b) => [b.textContent, b.disabled])).toEqual([["Garden plan", false], ["Shop statsGarden plan", false]]);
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
