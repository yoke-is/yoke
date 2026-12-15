// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const project = (id: string, name: string) => ({ id, name, folder: "/", kitchen: { host: "local", name: id } });
let capacity: unknown = { agents: 3, complete: true, total: 10, hosts: [] };
const app = {
  state: { projects: [project("a", "Yoke"), project("b", "Site")] as unknown[], role: "host" },
  call: vi.fn(async () => {
    if (capacity instanceof Error) throw { kind: "failed", message: capacity.message };
    return capacity;
  }),
  render: vi.fn(),
};
vi.mock("../app", () => app);

const { allocationBadge, allocationOverlay, closeAllocation, openAllocation, syncAllocation } = await import("./allocation");
const flush = () => new Promise((r) => setTimeout(r, 0));
const show = () => {
  document.body.replaceChildren(allocationOverlay() ?? "");
  return document.body;
};

const saved = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v) });

beforeEach(() => {
  saved.clear();
  closeAllocation();
  app.state.projects = [project("a", "Yoke"), project("b", "Site")];
  capacity = { agents: 3, complete: true, total: 10, hosts: [] };
  app.state.role = "host";
});

describe("agent allocation", () => {
  it("shows a badge only with two or more projects, split equally by default", () => {
    expect(allocationBadge("a")!.textContent).toBe("50%");
    app.state.projects = [project("a", "Yoke")];
    expect(allocationBadge("a")).toBeNull();
  });

  const segments = (d: HTMLElement) => [...d.querySelectorAll(".alloc-seg")].map((x) => x.textContent);
  const press = (el: Element, key: string) => el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));

  it("moves a divider with the keyboard, keeps 100%, and shows a 0% share as it is", async () => {
    allocationBadge("a")!.click();
    await flush();
    let d = show();
    expect(segments(d)).toEqual(["Yoke50% (5 agents)", "Site50% (5 agents)"]);
    const divider = d.querySelector(".alloc-divider") as HTMLElement;
    divider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true }));
    d = show();
    expect(allocationBadge("a")!.textContent).toBe("55%");
    expect(allocationBadge("b")!.textContent).toBe("45%");
    localStorage.setItem("yoke.allocation", JSON.stringify({ shares: { a: 100, b: 0 }, agents: 10 }));
    expect(allocationBadge("b")!.textContent).toBe("0%");
    expect(allocationBadge("b")!.getAttribute("aria-label")).toBe("Site: 0% of agents. Change the split");
    expect(show().querySelector(".alloc-label")!.textContent).toBe("Site0% (0 agents)");
  });

  it("says in one line how many agents this Mac can run, and the Concierges get that total", async () => {
    app.call.mockClear();
    openAllocation();
    await flush();
    const d = show();
    expect(d.querySelector(".alloc-capacity")!.textContent).toBe("Your Mac can run ~10 agents at once");
    expect(JSON.parse(localStorage.getItem("yoke.allocation")!).agents).toBe(10);
    expect(app.call.mock.calls.some((c) => (c as unknown[])[0] === "set_allocation" && ((c as unknown[])[1] as { allocation: { agents: number } }).allocation.agents === 10)).toBe(true);
    // Nothing else to read: no legend, no input, no explanations.
    expect(d.querySelector(".alloc-body")!.children.length).toBe(3);
    expect(d.querySelector("input")).toBeNull();
    expect(d.querySelector(".dialog")!.textContent).toBe("Split agents across projectsYour Mac can run ~10 agents at onceYoke50% (5 agents)Site50% (5 agents)");
  });

  it("leaves the line out when the Mac couldn't be read, shows shares alone, and tells the Concierges no total", async () => {
    for (const c of [new Error("no estimate"), { agents: 0, complete: false, total: null, hosts: [] }]) {
      localStorage.setItem("yoke.allocation", JSON.stringify({ shares: {}, agents: 10 }));
      capacity = c;
      openAllocation();
      await flush();
      const d = show();
      expect(d.querySelector(".alloc-capacity")).toBeNull();
      expect(segments(d)).toEqual(["Yoke50%", "Site50%"]);
      expect(JSON.parse(localStorage.getItem("yoke.allocation")!).agents).toBeNull();
    }
  });

  it("types a share in place of the percent: Enter sets it, Escape keeps the old one", async () => {
    openAllocation();
    await flush();
    (show().querySelector(".alloc-value") as HTMLButtonElement).click();
    let input = show().querySelector(".alloc-type") as HTMLInputElement;
    expect(input.value).toBe("50");
    input.value = "70";
    input.dispatchEvent(new Event("input"));
    // The window redraws while it's typed: the words stay.
    input = show().querySelector(".alloc-type") as HTMLInputElement;
    expect(input.value).toBe("70");
    press(input, "Enter");
    expect(allocationBadge("a")!.textContent).toBe("70%");
    expect(allocationBadge("b")!.textContent).toBe("30%");
    expect(show().querySelector(".alloc-type")).toBeNull();
    (show().querySelectorAll(".alloc-value")[1] as HTMLButtonElement).click();
    input = show().querySelector(".alloc-type") as HTMLInputElement;
    input.value = "5";
    press(input, "Escape");
    expect(allocationBadge("b")!.textContent).toBe("30%");
    // Escape in the box stops typing, not the dialog.
    expect(show().querySelector(".alloc")).not.toBeNull();
    // Not a share: nothing changes.
    (show().querySelector(".alloc-value") as HTMLButtonElement).click();
    input = show().querySelector(".alloc-type") as HTMLInputElement;
    input.value = "lots";
    press(input, "Enter");
    expect(allocationBadge("a")!.textContent).toBe("70%");
  });

  it("puts a 2% slice's name and share under the bar, inside its width", async () => {
    app.state.projects = [project("a", "Yoke"), project("b", "DROdio"), project("c", "Arcanist"), project("d", "Sparkle")];
    localStorage.setItem("yoke.allocation", JSON.stringify({ shares: { a: 79, b: 10, c: 9, d: 2 }, agents: 10 }));
    openAllocation();
    await flush();
    const d = show();
    expect(segments(d)[0]).toBe("Yoke79% (8 agents)");
    const under = [...d.querySelectorAll(".alloc-label")];
    expect(under.map((x) => x.textContent)).toContain("Sparkle2% (0 agents)");
    for (const l of under) expect(parseFloat((l as HTMLElement).style.left)).toBeGreaterThanOrEqual(0);
  });
});

describe("allocation reaches the Concierges", () => {
  const sends = () => app.call.mock.calls.filter((c) => (c as unknown[])[0] === "set_allocation").map((c) => (c as unknown[])[1]);

  it("sends the split once per change, the default equal one included, and never from a guest", async () => {
    app.call.mockClear();
    app.state.projects = [project("a", "Yoke"), project("b", "Site"), project("c", "Docs")];
    syncAllocation();
    syncAllocation();
    expect(sends()).toEqual([{ allocation: { shares: { a: 34, b: 33, c: 33 }, agents: null } }]);
    openAllocation();
    await flush();
    expect(sends().at(-1)).toEqual({ allocation: { shares: { a: 34, b: 33, c: 33 }, agents: 10 } });
    closeAllocation();
    app.state.role = "guest";
    app.state.projects = [project("a", "Yoke"), project("b", "Site")];
    syncAllocation();
    expect(sends()).toHaveLength(2);
  });
});

describe("allocation bar layout", () => {
  const css = readFileSync("src/styles.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = (selector: string) =>
    [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => m[1].split(",").map((s) => s.trim()).includes(selector)).map((m) => m[2]).join(";");

  // A divider beside a 0% share sits on the bar's edge. Clipped there, it is a 2px sliver a
  // pointer can't catch, and the share can't be dragged back.
  it("doesn't clip a divider that sits on the bar's edge", () => {
    expect(rule(".alloc-bar")).not.toMatch(/overflow\s*:\s*(hidden|clip)/);
  });

  it("draws each divider as a pull-bar reaching above and below the bar, with a tab", () => {
    const pull = rule(".alloc-pull");
    expect(pull).toMatch(/top\s*:\s*-\d+px/);
    expect(pull).toMatch(/bottom\s*:\s*-\d+px/);
    expect(pull).toMatch(/background\s*:\s*var\(--ink\)/);
    expect(rule(".alloc-tab")).toMatch(/bottom\s*:\s*-\d+px/);
  });

  it("gives each divider a grab area wider than its line", () => {
    const grab = rule(".alloc-divider::before");
    expect(grab).toMatch(/position\s*:\s*absolute/);
    const inset = grab.match(/inset\s*:\s*0\s+-(\d+)px/);
    expect(Number(inset?.[1] ?? 0)).toBeGreaterThanOrEqual(4);
  });
});
