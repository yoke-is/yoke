// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const project = (id: string, name: string) => ({ id, name, folder: "/", kitchen: { host: "local", name: id } });
const macs = (...caps: (number | null)[]) => ({ agents: 0, capacity: caps.reduce<number>((n, c) => n + (c ?? 0), 0), complete: !caps.includes(null), hosts: caps.map((capacity, i) => ({ host: `mac${i}`, agents: 0, capacity })) });
let capacity: unknown = macs(36);
const app = {
  state: { projects: [project("a", "Yoke"), project("b", "Site")] as unknown[], role: "host", joined: null as unknown },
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
  capacity = macs(36);
  app.state.role = "host";
});

describe("agent allocation", () => {
  it("shows a badge only with two or more projects, split equally by default", () => {
    expect(allocationBadge("a")!.textContent).toBe("50%");
    app.state.projects = [project("a", "Yoke")];
    expect(allocationBadge("a")).toBeNull();
  });

  it("splits nothing with the project this Mac joined, whose agents run on its host's Mac", () => {
    app.state.joined = { room: "c" };
    app.state.projects.push(project("c", "Launch"));
    try {
      expect(["a", "b", "c"].map((id) => allocationBadge(id)?.textContent)).toEqual(["50%", "50%", undefined]);
      app.state.projects = [project("a", "Yoke"), project("c", "Launch")];
      expect(allocationBadge("a")).toBeNull();
    } finally {
      app.state.joined = null;
    }
  });

  it("moves a divider with the keyboard, keeps 100%, and shows a 0% share as it is", async () => {
    allocationBadge("a")!.click();
    await flush();
    let d = show();
    expect([...d.querySelectorAll(".alloc-seg")].map((l) => l.textContent)).toEqual(["50% (18 agents)", "50% (18 agents)"]);
    expect([...d.querySelectorAll(".alloc-name")].map((l) => l.textContent)).toEqual(["Yoke", "Site"]);
    const divider = d.querySelector(".alloc-divider") as HTMLElement;
    divider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true }));
    d = show();
    expect(allocationBadge("a")!.textContent).toBe("55%");
    expect(allocationBadge("b")!.textContent).toBe("45%");
    localStorage.setItem("yoke.allocation", JSON.stringify({ shares: { a: 100, b: 0 }, agents: 36 }));
    expect(allocationBadge("b")!.textContent).toBe("0%");
    expect(allocationBadge("b")!.getAttribute("aria-label")).toBe("Site: 0% of agents. Change the split");
    expect(show().querySelector(".alloc-name:last-of-type")!.textContent).toBe("Site 0% (0 agents)");
    expect(show().textContent).not.toContain("Paused");
  });

  it("estimates the Macs' capacity and asks nothing else", async () => {
    openAllocation();
    await flush();
    const d = show();
    expect(d.querySelector(".alloc-capacity")!.textContent).toBe("Your Mac can run ~36 agents at once");
    expect(JSON.parse(localStorage.getItem("yoke.allocation")!).agents).toBe(36);
    // The bar, the names and the one line: no legend, no total to type, no explanations.
    expect(d.querySelector("input, .alloc-legend, .muted")).toBeNull();
    expect(d.querySelector(".dialog")!.textContent).toBe("Split agents across projectsYour Mac can run ~36 agents at once50% (18 agents)50% (18 agents)YokeSite");
  });

  it("adds up the Macs that answered, and keeps the last estimate when none do", async () => {
    capacity = macs(36, 12, null);
    openAllocation();
    await flush();
    expect(show().querySelector(".alloc-capacity")!.textContent).toBe("Your Macs can run ~48 agents at once");
    for (const none of [macs(null, null, null), new Error("offline")]) {
      capacity = none;
      openAllocation();
      await flush();
      expect(show().querySelector(".alloc-capacity")!.textContent).toBe("Your Macs can run ~48 agents at once");
    }
    saved.clear();
    openAllocation();
    await flush();
    expect(show().querySelector(".alloc-capacity")!.textContent).toBe("");
    expect(show().querySelector(".alloc-seg")!.textContent).toBe("50%");
  });

  it("remembers how many Macs the total covers, and a partial answer doesn't lower it", async () => {
    localStorage.setItem("yoke.allocation", JSON.stringify({ shares: {}, agents: 48, macs: 2 }));
    capacity = new Error("offline");
    openAllocation();
    await flush();
    expect(show().querySelector(".alloc-capacity")!.textContent).toBe("Your Macs can run ~48 agents at once");
    capacity = macs(36, null);
    openAllocation();
    await flush();
    expect(show().querySelector(".alloc-capacity")!.textContent).toBe("Your Macs can run ~48 agents at once");
    capacity = macs(36);
    openAllocation();
    await flush();
    expect(show().querySelector(".alloc-capacity")!.textContent).toBe("Your Mac can run ~36 agents at once");
  });

  it("loads each saved Mac capacity and lowers the visible total on a partial answer", async () => {
    localStorage.setItem("yoke.allocation", JSON.stringify({ shares: {}, agents: 48, macs: 2, hosts: { mac0: 36, mac1: 12 } }));
    capacity = macs(24, null);
    openAllocation();
    await flush();
    expect(show().querySelector(".alloc-capacity")!.textContent).toBe("Your Macs can run ~36 agents at once");
    expect(JSON.parse(localStorage.getItem("yoke.allocation")!).hosts).toEqual({ mac0: 24, mac1: 12 });
  });

  it("drops an answer to an older request that arrives after a newer one", async () => {
    const answers: ((v: unknown) => void)[] = [];
    const later = () => new Promise((r) => answers.push(r)) as never;
    app.call.mockImplementationOnce(later).mockImplementationOnce(later);
    openAllocation();
    openAllocation();
    answers[1](macs(36));
    await flush();
    answers[0](macs(18));
    await flush();
    expect(show().querySelector(".alloc-capacity")!.textContent).toBe("Your Mac can run ~36 agents at once");
  });

  it("saves the typed share and opens the next one in a single press on another percent", async () => {
    openAllocation();
    await flush();
    (show().querySelector(".alloc-pct") as HTMLElement).click();
    (document.querySelector(".alloc-edit") as HTMLInputElement).value = "70";
    const site = [...show().querySelectorAll<HTMLElement>(".alloc-pct")].find((b) => b.dataset.id === "b")!;
    site.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
    expect(allocationBadge("a")!.textContent).toBe("70%");
    expect((document.querySelector(".alloc-edit") as HTMLInputElement).getAttribute("aria-label")).toBe("Site's share, 0 to 100");
  });

  it("commits a typed share on blur against the projects as they are then, and returns focus after Enter", async () => {
    openAllocation();
    await flush();
    (show().querySelector(".alloc-pct") as HTMLElement).click();
    const input = document.querySelector(".alloc-edit") as HTMLInputElement;
    app.state.projects = [project("a", "Yoke"), project("b", "Site"), project("c", "Docs")];
    show();
    input.value = "60";
    input.dispatchEvent(new Event("blur"));
    expect(JSON.parse(localStorage.getItem("yoke.allocation")!).shares).toEqual({ a: 60, b: 20, c: 20 });
    (show().querySelector(".alloc-pct") as HTMLElement).click();
    const again = document.querySelector(".alloc-edit") as HTMLInputElement;
    again.value = "40";
    again.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect((document.activeElement as HTMLElement).dataset.id).toBe("a");
    expect(allocationBadge("a")!.textContent).toBe("40%");
  });

  it("puts a thin slice's share under the bar with its name", async () => {
    app.state.projects = [project("a", "Yoke"), project("b", "DROdio"), project("c", "Arcanist"), project("d", "Sparkle")];
    localStorage.setItem("yoke.allocation", JSON.stringify({ shares: { a: 79, b: 10, c: 9, d: 2 }, agents: 36 }));
    capacity = macs(36);
    openAllocation();
    await flush();
    const d = show();
    expect([...d.querySelectorAll(".alloc-seg")].map((s) => s.textContent)).toEqual(["79% (28 agents)", "10%4 agents", "9%3 agents", ""]);
    expect([...d.querySelectorAll(".alloc-name")].map((s) => s.textContent)).toEqual(["Yoke", "DROdio", "Arcanist", "Sparkle 2% (1 agent)"]);
    expect(d.querySelectorAll(".alloc-pct")).toHaveLength(4);
  });

  it("types a share instead of dragging; Escape cancels it without closing the dialog", async () => {
    openAllocation();
    await flush();
    const type = (text: string, key: string) => {
      (show().querySelector(".alloc-pct") as HTMLElement).click();
      const input = document.querySelector(".alloc-edit") as HTMLInputElement;
      expect(input.value).toBe(String(JSON.parse(localStorage.getItem("yoke.allocation")!).shares?.a ?? 50));
      input.value = text;
      input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    };
    type("79", "Enter");
    expect(allocationBadge("a")!.textContent).toBe("79%");
    expect(allocationBadge("b")!.textContent).toBe("21%");
    type("30", "Escape");
    expect(allocationBadge("a")!.textContent).toBe("79%");
    expect(show().querySelector(".alloc")).not.toBeNull();
    type("150", "Enter");
    expect(allocationBadge("a")!.textContent).toBe("79%");
    expect(show().querySelector(".alloc-edit")).toBeNull();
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
    capacity = macs(6);
    allocationBadge("a")!.click();
    await flush();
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

  it("draws each divider as a pull-bar reaching past the bar's edges", () => {
    const line = rule(".alloc-divider::after");
    expect(Number(line.match(/top\s*:\s*-(\d+)px/)?.[1] ?? 0)).toBeGreaterThan(0);
    expect(Number(line.match(/bottom\s*:\s*-(\d+)px/)?.[1] ?? 0)).toBeGreaterThan(0);
    expect(line).toMatch(/background\s*:\s*var\(--ink\)/);
  });

  it("gives each divider a grab area wider than its line", () => {
    const grab = rule(".alloc-divider::before");
    expect(grab).toMatch(/position\s*:\s*absolute/);
    const inset = grab.match(/inset\s*:\s*0\s+-(\d+)px/);
    expect(Number(inset?.[1] ?? 0)).toBeGreaterThanOrEqual(4);
  });
});
