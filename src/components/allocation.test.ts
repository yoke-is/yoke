// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const project = (id: string, name: string) => ({ id, name, folder: "/", kitchen: { host: "local", name: id } });
let capacity: unknown = { agents: 10, complete: true, hosts: [] };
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
  capacity = { agents: 10, complete: true, hosts: [] };
  app.state.role = "host";
});

describe("agent allocation", () => {
  it("shows a badge only with two or more projects, split equally by default", () => {
    expect(allocationBadge("a")!.textContent).toBe("50%");
    app.state.projects = [project("a", "Yoke")];
    expect(allocationBadge("a")).toBeNull();
  });

  it("moves a divider with the keyboard, keeps 100%, and shows a 0% share as it is", async () => {
    allocationBadge("a")!.click();
    await flush();
    let d = show();
    expect([...d.querySelectorAll(".alloc-legend li")].map((l) => l.textContent)).toEqual(["Yoke50%", "Site50%"]);
    const divider = d.querySelector(".alloc-divider") as HTMLElement;
    divider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true }));
    d = show();
    expect(allocationBadge("a")!.textContent).toBe("55%");
    expect(allocationBadge("b")!.textContent).toBe("45%");
    localStorage.setItem("yoke.allocation", JSON.stringify({ shares: { a: 100, b: 0 }, agents: null }));
    expect(allocationBadge("b")!.textContent).toBe("0%");
    expect(allocationBadge("b")!.getAttribute("aria-label")).toBe("Site: 0% of agents. Change the split");
    expect(show().querySelector(".alloc-legend li:last-child")!.textContent).toBe("Site0%no agents");
    expect(show().textContent).not.toContain("Paused");
  });

  it("shows the estimate as room for more agents, never as the total", async () => {
    capacity = { agents: 2, complete: true, hosts: [] };
    openAllocation();
    await flush();
    const d = show();
    expect((d.querySelector(".alloc-total") as HTMLInputElement).value).toBe("");
    expect(d.textContent).toContain("Yoke estimates room for about 2 more agents. Type how many your Macs can run at once.");
    expect(d.querySelector(".alloc-legend li")!.textContent).toBe("Yoke50%");
  });

  it("says when some Macs didn't answer, and that none answering is no estimate", async () => {
    capacity = { agents: 3, complete: false, hosts: [] };
    openAllocation();
    await flush();
    expect(show().textContent).toContain("Yoke estimates room for about 3 more agents on the Macs that answered.");
    capacity = { agents: 0, complete: false, hosts: [] };
    openAllocation();
    await flush();
    expect(show().textContent).toContain("Yoke couldn't estimate this; type a number.");
  });

  it("lets the person type over the estimate, and asks for a number when there is none", async () => {
    capacity = new Error("no estimate");
    openAllocation();
    await flush();
    const d = show();
    expect(d.textContent).toContain("Yoke couldn't estimate this; type a number.");
    const input = d.querySelector(".alloc-total") as HTMLInputElement;
    input.value = "8";
    input.dispatchEvent(new Event("change"));
    expect(JSON.parse(localStorage.getItem("yoke.allocation")!).agents).toBe(8);
    expect(show().querySelector(".alloc-legend li")!.textContent).toBe("Yoke50%about 4 agents");
    expect(d.textContent).toContain("Yoke tells each project's Concierge to keep within its share when starting agents and handing out work.");
    expect(d.textContent).toContain("0% pauses a project, and a project with no ready work lends its share to the others until it has work again.");
    expect(d.querySelector(".alloc-rules")).toBeNull();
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
    allocationBadge("a")!.click();
    await flush();
    const input = show().querySelector(".alloc-total") as HTMLInputElement;
    input.value = "6";
    input.dispatchEvent(new Event("change"));
    expect(sends().at(-1)).toEqual({ allocation: { shares: { a: 34, b: 33, c: 33 }, agents: 6 } });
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

  it("gives each divider a grab area wider than its line", () => {
    const grab = rule(".alloc-divider::before");
    expect(grab).toMatch(/position\s*:\s*absolute/);
    const inset = grab.match(/inset\s*:\s*0\s+-(\d+)px/);
    expect(Number(inset?.[1] ?? 0)).toBeGreaterThanOrEqual(4);
  });
});
