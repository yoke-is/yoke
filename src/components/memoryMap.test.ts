// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { mapGraph } from "../memoryMapLogic";
import { savedItems } from "../memoryLogic";
import { memoryMap, disposeMemoryMap } from "./memoryMap";
import { closeSidePanel } from "./sidePanel";

const items = savedItems([{ key: "limit", text: "A complete saved thought", priority: null, said: null }], new Set());
afterEach(() => { disposeMemoryMap(); document.body.replaceChildren(); });
it("exposes the focused thought and destination pill separately from refocus", () => {
  const graph = mapGraph(items, [], [], []);
  const nav = { focus: "item:mem:limit", contextOnly: false };
  const select = vi.fn();
  const destination = vi.fn();
  const pane = memoryMap(graph, nav, select, () => {}, () => {
    const b = document.createElement("button"); b.textContent = "mem-limit"; b.onclick = destination; return b;
  });
  document.body.append(pane);
  expect(pane.getAttribute("aria-hidden")).not.toBe("true");
  expect(pane.querySelector('[aria-current="true"]')?.textContent).toContain("limit");
  const pill = [...pane.querySelectorAll("button")].find((b) => b.textContent === "mem-limit")!;
  pill.click();
  expect(destination).toHaveBeenCalledOnce();
  expect(select).not.toHaveBeenCalled();
  expect([...pane.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Back")).toBe(false);
});

it("opens a group in a closable side panel that lists every member", () => {
  const many = savedItems(["fast", "plain", "small", "quiet", "calm", "short", "clear"].map((w) => ({ key: `prefer-${w}`, text: `Prefer ${w} answers.`, priority: null, said: null })), new Set());
  const graph = mapGraph(many, [], [], [], "Search");
  const select = vi.fn(), close = vi.fn();
  const pane = memoryMap(graph, { focus: "group:preferences", contextOnly: false }, select, close, () => document.createElement("button"));
  document.body.append(pane);
  const panel = pane.querySelector<HTMLElement>('aside.side-panel[aria-label="Preferences panel"]')!;
  expect(panel.querySelector("h3")?.textContent).toBe("Preferences");
  // Every member is listed, past the five the map shows under the group.
  const members = [...panel.querySelectorAll<HTMLButtonElement>(".mem-group-member")];
  expect(members.map((b) => b.textContent).sort()).toEqual(many.map((it) => it.text).sort());
  members.find((b) => b.textContent === "Prefer clear answers.")!.click();
  expect(select).toHaveBeenCalledWith("item:mem:prefer-clear");
  panel.querySelector<HTMLButtonElement>('[aria-label="Close Preferences panel"]')!.click();
  expect(close).toHaveBeenCalledOnce();
  expect(closeSidePanel()).toBe(true);
  expect(close).toHaveBeenCalledTimes(2);
});

it("keeps keyboard focus on the panel's resize edge through a redraw", async () => {
  const graph = mapGraph(items, [], [], []);
  const nav = { focus: "item:mem:limit", contextOnly: false };
  const draw = () => memoryMap(graph, nav, () => {}, () => {}, () => document.createElement("button"));
  const old = draw(); document.body.append(old);
  old.querySelector<HTMLElement>(".side-panel-resize")!.focus();
  const next = draw(); document.body.replaceChildren(next);
  await vi.waitFor(() => expect(document.activeElement).toBe(next.querySelector(".side-panel-resize")));
});

it("shows no side panel for the whole project", () => {
  const graph = mapGraph(items, [], [], []);
  const pane = memoryMap(graph, { focus: "project", contextOnly: false }, () => {}, () => {}, () => document.createElement("button"));
  expect(pane.querySelector(".side-panel")).toBeNull();
});

it("restores the same map control after a polling redraw without stealing new focus", async () => {
  const graph = mapGraph(items, [], [], []);
  const nav = { focus: "item:mem:limit", contextOnly: false };
  const draw = () => memoryMap(graph, nav, () => {}, () => {}, () => document.createElement("button"));
  const old = draw(); document.body.append(old);
  old.querySelector<HTMLButtonElement>('.mem-thought-select')!.focus();
  const next = draw(); document.body.replaceChildren(next);
  await vi.waitFor(() => expect(document.activeElement).toBe(next.querySelector('.mem-thought-select')));
  const fresh = draw();
  const other = document.createElement("button");
  document.body.replaceChildren(fresh, other); other.focus();
  await new Promise((resolve) => requestAnimationFrame(resolve));
  expect(document.activeElement).toBe(other);
});

it("distinguishes an unavailable recorded source from a memory with no source", () => {
  const withSource = { ...items[0], message: "gone" };
  const graph = mapGraph([withSource], [], [], []);
  const nav = { focus: `item:${withSource.id}`, contextOnly: false };
  const pane = memoryMap(graph, nav, () => {}, () => {}, () => document.createElement("button"));
  document.body.append(pane);
  expect(pane.querySelector('.mem-map-detail .mem-map-empty')?.textContent).toBe("Source message unavailable");
});

it("draws only project-to-group curves without the stray item tick marks", async () => {
  const graph = mapGraph(items, [], [], [], "Search");
  const pane = memoryMap(graph, { focus: "project", contextOnly: false }, () => {}, () => {}, () => document.createElement("button"));
  document.body.append(pane);
  await vi.waitFor(() => expect(pane.querySelectorAll('.mem-project-lines path')).toHaveLength(6));
  expect(pane.querySelector('.mem-project-twig')).toBeNull();
  expect(pane.querySelectorAll('.mem-project-tag')).toHaveLength(6);
  expect(pane.querySelector('.mem-project-plex p')).toBeNull();
});

it("opens overflow in its group and pages through every title", () => {
  const graph = mapGraph(savedItems(Array.from({ length: 41 }, (_, i) => ({ key: `rule-${i}`, text: `Always check ${i}`, priority: null, said: null })), new Set()), [], [], []);
  const nav = { focus: "project", contextOnly: false };
  const select = vi.fn((id: string) => { nav.focus = id; });
  const draw = () => memoryMap(graph, nav, select, () => {}, () => document.createElement("button"));
  const overview = draw(); document.body.append(overview);
  overview.querySelector<HTMLButtonElement>('.mem-plex-more')!.click();
  expect(nav.focus).toBe("group:rules");
  const group = draw(); document.body.replaceChildren(group);
  expect(group.querySelectorAll('.mem-plex-leaf')).toHaveLength(24);
  [...group.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === "Next titles")!.click();
  const next = draw(); document.body.replaceChildren(next);
  expect(next.querySelectorAll('.mem-plex-leaf')).toHaveLength(17);
  expect(next.querySelector('.mem-plex-pagination')?.textContent).toContain("Page 2 of 2");
  expect([...next.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === "Next titles")?.disabled).toBe(true);
});

it("animates changed focus from its old title position and respects reduced motion", async () => {
  const animate = vi.fn((_frames: Keyframe[] | PropertyIndexedKeyframes, _options?: KeyframeAnimationOptions) => ({ cancel: vi.fn(), finished: Promise.resolve(), playState: "finished" } as unknown as Animation));
  const html = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate");
  const svg = Object.getOwnPropertyDescriptor(SVGElement.prototype, "animate");
  const media = window.matchMedia;
  try {
    Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value: animate });
    Object.defineProperty(SVGElement.prototype, "animate", { configurable: true, value: animate });
    window.matchMedia = vi.fn(() => ({ matches: false } as MediaQueryList));
    const graph = mapGraph(items, [], [], [], "Search");
    const nav = { focus: "project", contextOnly: false };
    const draw = () => memoryMap(graph, nav, () => {}, () => {}, () => document.createElement("button"));
    document.body.append(draw());
    document.querySelector<HTMLElement>('[data-node="group:knowledge"]')!.getBoundingClientRect = () => new DOMRect(100, 200, 80, 24);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    nav.focus = "group:knowledge";
    document.body.replaceChildren(draw());
    await vi.waitFor(() => expect(animate).toHaveBeenCalled());
    expect(animate.mock.calls.some(([frames]) => Array.isArray(frames) && frames[0].transform === "translate(-50%, -50%) translate(140px, 212px)")).toBe(true);
    animate.mockClear();
    window.matchMedia = vi.fn(() => ({ matches: true } as MediaQueryList));
    nav.focus = "project";
    document.body.replaceChildren(draw());
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(animate).not.toHaveBeenCalled();
  } finally {
    window.matchMedia = media;
    if (html) Object.defineProperty(HTMLElement.prototype, "animate", html); else Reflect.deleteProperty(HTMLElement.prototype, "animate");
    if (svg) Object.defineProperty(SVGElement.prototype, "animate", svg); else Reflect.deleteProperty(SVGElement.prototype, "animate");
  }
});

it("keeps keyboard focus on a thought when overflow disappears or Next becomes disabled", async () => {
  const graph = mapGraph(savedItems(Array.from({ length: 41 }, (_, i) => ({ key: `rule-${i}`, text: `Always check ${i}`, priority: null, said: null })), new Set()), [], [], []);
  const nav = { focus: "project", contextOnly: false };
  const select = (id: string) => { nav.focus = id; document.body.replaceChildren(draw()); };
  const draw = () => memoryMap(graph, nav, select, () => {}, () => document.createElement("button"));
  document.body.append(draw());
  const more = document.querySelector<HTMLButtonElement>('.mem-plex-more')!;
  more.focus(); more.click();
  await vi.waitFor(() => expect((document.activeElement as HTMLElement).dataset.memoryFocus).toBe("group:rules:select"));
  const next = [...document.querySelectorAll<HTMLButtonElement>('.mem-plex-pagination button')].find((b) => b.textContent === "Next titles")!;
  next.focus(); next.click();
  await vi.waitFor(() => expect((document.activeElement as HTMLElement).dataset.memoryFocus).toBe("group:rules:select"));
});

it("renders blocked status in visible text and the accessible title", () => {
  const graph = mapGraph([], [{ id: "blocked", title: "Crawl news", status: "open", labels: ["blocked"], issue_type: "task" }] as never, [], []);
  const pane = memoryMap(graph, { focus: "project", contextOnly: false }, () => {}, () => {}, () => document.createElement("button"));
  const task = pane.querySelector<HTMLButtonElement>('[data-node="bead:blocked"]')!;
  expect(task.querySelector('.mem-node-status')?.textContent).toBe("blocked");
  expect(task.getAttribute("aria-label")).toBe("task: Crawl news, blocked");
});

it("routes an upper group connector and its tag outside the child-title column", async () => {
  const original = HTMLElement.prototype.getBoundingClientRect;
  const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.dataset.node === "project") return new DOMRect(100, 400, 80, 24);
    if (this.dataset.node === "group:knowledge") return new DOMRect(100, 100, 80, 24);
    if (this.dataset.node?.startsWith("item:")) return new DOMRect(80, 140, 120, 24);
    if (this.classList.contains("mem-project-plex")) return new DOMRect(0, 0, 600, 540);
    return original.call(this);
  });
  try {
    const graph = mapGraph(items, [], [], []);
    const pane = memoryMap(graph, { focus: "project", contextOnly: false }, () => {}, () => {}, () => document.createElement("button"));
    document.body.append(pane);
    await vi.waitFor(() => expect(pane.querySelectorAll('.mem-project-tag')).toHaveLength(6));
    const tag = [...pane.querySelectorAll<HTMLElement>('.mem-project-tag')].find((el) => el.textContent === "remembers")!;
    expect(parseFloat(tag.style.left)).toBeLessThan(80);
  } finally { disposeMemoryMap(); bounds.mockRestore(); }
});
