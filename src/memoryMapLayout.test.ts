import { expect, it } from "vitest";
import { mapGraph, placeTag, plexLayout, thoughtTitle, routeUpperLink, visit, type MemoryNavigation } from "./memoryMapLogic";
import { savedItems } from "./memoryLogic";
import type { Bead } from "./boardLogic";

const saved = (key: string, text = key) => ({ key, text, priority: null, said: { by: "Pat", at: 1, message: null } });
const many = () => mapGraph(savedItems(Array.from({ length: 41 }, (_, i) => saved(`rule-${i}`, `Always verify rule ${i}`)), new Set()), [], [], [], "Search");

it("starts with a named project and preserves unclassified facts in Memories", () => {
  const graph = mapGraph(savedItems([saved("prefer-short-copy"), saved("privacy-rule"), saved("news-age", "News changes within hours")], new Set()), [
    { id: "open", title: "Open task", status: "open", issue_type: "task" },
    { id: "closed", title: "Done task", status: "closed", issue_type: "task" },
  ] as Bead[], [], [], "Search");
  const layout = plexLayout(graph, { focus: "project", contextOnly: false });
  expect(layout.nodes[0].node.title).toBe("Search");
  expect(graph.nodes.get("item:mem:prefer-short-copy")?.group).toBe("preferences");
  expect(graph.nodes.get("item:mem:privacy-rule")?.group).toBe("rules");
  expect(graph.nodes.get("item:mem:news-age")?.group).toBe("knowledge");
  expect(graph.nodes.get("bead:closed")?.group).toBe("knowledge");
  expect(layout.nodes.filter((n) => n.node.kind === "person").map((n) => n.node.title)).toEqual(["Pat"]);
  expect(layout.nodes.some((n) => n.node.id === "bead:open")).toBe(true);
  expect(layout.edges.every((e) => e.from === "project")).toBe(true);
});

it("makes every overflow thought reachable through group pages", () => {
  const graph = many();
  const nav: MemoryNavigation = { focus: "project", contextOnly: false };
  const overview = plexLayout(graph, nav);
  expect(overview.more.find((m) => m.group === "group:rules")?.count).toBe(36);
  visit(nav, "group:rules");
  const first = plexLayout(graph, nav);
  expect(first.pages).toBe(2);
  expect(first.nodes.filter((n) => n.role === "leaf")).toHaveLength(24);
  nav.pages = { "group:rules": 1 };
  const second = plexLayout(graph, nav);
  expect(second.page).toBe(1);
  expect(second.nodes.filter((n) => n.role === "leaf")).toHaveLength(17);
  const ids = new Set([...first.nodes, ...second.nodes].filter((n) => n.role === "leaf").map((n) => n.node.id));
  expect(ids.size).toBe(41);
  visit(nav, "item:mem:rule-40");
  expect(plexLayout(graph, nav).nodes[0].node.id).toBe("item:mem:rule-40");
});

it("clamps a stale page after data shrinks and keeps full text behind compact labels", () => {
  const graph = many();
  const layout = plexLayout(graph, { focus: "group:people", contextOnly: false, pages: { "group:people": 99 } });
  expect(layout.page).toBe(0);
  const node = graph.nodes.get("item:mem:rule-0")!;
  node.item = undefined;
  node.title = "A very long recorded thought with a lot of words that should not become a paragraph on the map";
  expect(thoughtTitle(node).length).toBeLessThanOrEqual(56);
  expect(thoughtTitle(node)).toMatch(/…$/);
  expect(node.title).toContain("paragraph on the map");
});

it("keeps every group text color above WCAG AA on canvas and tag backgrounds", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("./memory.css", import.meta.url), "utf8");
  const luminance = (hex: string) => {
    const values = [1, 3, 5].map((i) => {
      const v = parseInt(hex.slice(i, i + 2), 16) / 255;
      return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
    });
    return values[0] * .2126 + values[1] * .7152 + values[2] * .0722;
  };
  const colors = [...css.matchAll(/\.mem-tone-[\w]+ \{ --thought-color: (#[\da-f]{6}); --thought-tint: (#[\da-f]{6});/g)];
  expect(colors).toHaveLength(6);
  for (const [, ink, tint] of colors) for (const paper of ["#fafaf8", tint]) {
    expect((luminance(paper) + .05) / (luminance(ink) + .05)).toBeGreaterThanOrEqual(4.5);
  }
});


it("keeps factual design/content mentions out of Preferences and shows task statuses", () => {
  const graph = mapGraph(savedItems([
    saved("design-doc", "Database design doc lives in the wiki"),
    saved("content-crawl", "Content crawl is capped"),
    saved("news", "News changes often; other pages don't"),
  ], new Set()), ["open", "in_progress", "blocked", "deferred", "closed"].map((status) => ({ id: status, title: status, status, issue_type: "task" })) as Bead[], [], []);
  for (const key of ["design-doc", "content-crawl", "news"]) expect(graph.nodes.get(`item:mem:${key}`)?.group).toBe("knowledge");
  for (const status of ["open", "in_progress", "blocked", "deferred", "closed"]) expect(graph.nodes.get(`bead:${status}`)?.status).toBe(status);
  const person = plexLayout(graph, { focus: "person:Pat", contextOnly: false });
  expect(person.nodes.filter((n) => n.node.item)).toHaveLength(3);
  const item = plexLayout(graph, { focus: "item:mem:news", contextOnly: false });
  expect(item.nodes.map((n) => n.node.id)).toEqual(expect.arrayContaining(["group:knowledge", "person:Pat"]));
});

it("lets closure override stale blocked labels and ranks active work ahead of chat suggestions", () => {
  const graph = mapGraph(savedItems([saved("news", "News updates hourly")], new Set()), [
    { id: "done", title: "Done", status: "closed", labels: ["blocked"], issue_type: "task" },
    { id: "later", title: "A later task", status: "deferred", issue_type: "task" },
    { id: "active", title: "Z active", status: "in_progress", issue_type: "task" },
    { id: "blocked", title: "Z blocked", status: "open", labels: ["blocked"], issue_type: "task" },
    { id: "ready", title: "A ready", status: "open", issue_type: "task" },
  ] as Bead[], [], []);
  expect(graph.nodes.get("bead:done")?.status).toBe("closed");
  expect(graph.nodes.get("bead:done")?.group).toBe("knowledge");
  const work = plexLayout(graph, { focus: "group:work", contextOnly: false });
  expect(work.nodes.filter((n) => n.role === "leaf").map((n) => n.node.id)).toEqual(["bead:blocked", "bead:active", "bead:ready", "bead:later"]);
});


it("routes upper links in measured gutters on both sides, including a narrow gap", () => {
  const source = { left: 300, right: 380, top: 300, bottom: 324 };
  const right = { left: 500, right: 580, top: 100, bottom: 124 };
  const rightChild = { left: 480, right: 600, top: 140, bottom: 164 };
  const toRight = routeUpperLink(source, right, [right, rightChild], { x: 0, y: 0 })!;
  expect(toRight.path).toContain("M 380 312");
  expect(toRight.path).toContain("L 448 124");
  expect(toRight.tagX).toBeGreaterThan(source.right);
  expect(toRight.tagX).toBeLessThan(rightChild.left);
  const left = { left: 100, right: 180, top: 100, bottom: 124 };
  const leftChild = { left: 80, right: 200, top: 140, bottom: 164 };
  const toLeft = routeUpperLink(source, left, [left, leftChild], { x: 0, y: 0 })!;
  expect(toLeft.path).toContain("M 300 312");
  expect(toLeft.path).toContain("L 232 124");
  expect(toLeft.tagX).toBeGreaterThan(leftChild.right);
  expect(toLeft.tagX).toBeLessThan(source.left);
  const wide = { ...source, right: 470 };
  expect(routeUpperLink(wide, right, [right, rightChild], { x: 0, y: 0 })!.tagX).toBe(475);
  expect(routeUpperLink(source, { ...right, top: 290, bottom: 314 }, [right], { x: 0, y: 0 })).toBeNull();
});

// Titles as a 1000px window lays out the whole project: Rules, Memories and Decisions columns
// with long titles, and the project below.
const project = { left: 338, right: 414, top: 288, bottom: 312 };
const rules = [{ left: 100, right: 160, top: 112, bottom: 134 }, { left: 66, right: 196, top: 140, bottom: 160 }, { left: 66, right: 196, top: 220, bottom: 240 }];
const memories = [{ left: 330, right: 422, top: 80, bottom: 102 }, { left: 268, right: 484, top: 108, bottom: 128 }, { left: 268, right: 484, top: 190, bottom: 210 }];
const decisions = [{ left: 570, right: 670, top: 112, bottom: 134 }, { left: 516, right: 724, top: 166, bottom: 186 }];
const all = [project, ...rules, ...memories, ...decisions];
const runX = (route: ReturnType<typeof routeUpperLink>) => route!.segments[0][0];

it("keeps an upper link's run out of the next column and apart from its neighbour's run", () => {
  const toRules = runX(routeUpperLink(project, rules[0], all, { x: 0, y: 0 }));
  const toMemories = runX(routeUpperLink(project, memories[0], all, { x: 0, y: 0 }));
  const toDecisions = runX(routeUpperLink(project, decisions[0], all, { x: 0, y: 0 }));
  // Rules and Memories share the gutter between their columns, each in its own third.
  expect(toRules).toBeGreaterThan(196);
  expect(toMemories).toBeLessThan(268);
  expect(toMemories - toRules).toBeGreaterThanOrEqual(20);
  // Every link into a column takes the same run, wherever its title is in the column.
  expect(runX(routeUpperLink(project, rules[2], all, { x: 0, y: 0 }))).toBe(toRules);
  expect(runX(routeUpperLink(project, memories[2], all, { x: 0, y: 0 }))).toBe(toMemories);
  expect(runX(routeUpperLink(project, decisions[1], all, { x: 0, y: 0 }))).toBe(toDecisions);
  // The Decisions run passes beside the Memories titles, not through them.
  expect(toDecisions).toBeGreaterThan(484);
  expect(toDecisions).toBeLessThan(516);
});

it("keeps a run between its column and a title close beside it", () => {
  const right = { left: 500, right: 580, top: 100, bottom: 124 };
  const child = { left: 480, right: 600, top: 140, bottom: 164 };
  const abutting = { left: 400, right: 480, top: 140, bottom: 164 };
  const source = { left: 300, right: 380, top: 300, bottom: 324 };
  // Touching: the run follows the shared edge, never inside the title.
  expect(runX(routeUpperLink(source, right, [right, child, abutting], { x: 0, y: 0 }))).toBe(480);
  // A narrow gutter: its middle.
  expect(runX(routeUpperLink(source, right, [right, child, { ...abutting, right: 472 }], { x: 0, y: 0 }))).toBe(476);
  // Wide enough for thirds: the third nearest the column, at least 6px from it.
  expect(runX(routeUpperLink(source, right, [right, child, { ...abutting, right: 468 }], { x: 0, y: 0 }))).toBe(474);
  expect(runX(routeUpperLink(source, right, [right, child, { ...abutting, right: 450 }], { x: 0, y: 0 }))).toBe(470);
  // The same on a run after its column, to the source's left.
  const left = { left: 100, right: 180, top: 100, bottom: 124 };
  const leftChild = { left: 80, right: 200, top: 140, bottom: 164 };
  const near = { left: 200, right: 280, top: 140, bottom: 164 };
  expect(runX(routeUpperLink(source, left, [left, leftChild, near], { x: 0, y: 0 }))).toBe(200);
  expect(runX(routeUpperLink(source, left, [left, leftChild, { ...near, left: 208 }], { x: 0, y: 0 }))).toBe(204);
  expect(runX(routeUpperLink(source, left, [left, leftChild, { ...near, left: 230 }], { x: 0, y: 0 }))).toBe(210);
});

it("moves a link's label along its link to the nearest place clear of titles and labels", () => {
  const link = routeUpperLink(project, memories[0], all, { x: 0, y: 0 })!;
  const size = { width: 70, height: 18 };
  const free = (p: { x: number; y: number }, taken: { left: number; right: number; top: number; bottom: number }[]) =>
    !taken.some((t) => t.left < p.x + 35 && p.x - 35 < t.right && t.top < p.y + 9 && p.y - 9 < t.bottom);
  const spot = placeTag({ x: link.tagX, y: link.tagY }, link.segments, size, all);
  expect(free(spot, all)).toBe(true);
  // On the link itself, between a segment's ends.
  const on = (p: { x: number; y: number }) => link.segments.some(([x1, y1, x2, y2]) => {
    const t = ((p.x - x1) * (x2 - x1) + (p.y - y1) * (y2 - y1)) / ((x2 - x1) ** 2 + (y2 - y1) ** 2);
    return t >= 0 && t <= 1 && Math.hypot(x1 + t * (x2 - x1) - p.x, y1 + t * (y2 - y1) - p.y) < 0.01;
  });
  expect(on(spot)).toBe(true);
  // A second label on the same spot goes elsewhere on its own link.
  const placed = { left: spot.x - 35, right: spot.x + 35, top: spot.y - 9, bottom: spot.y + 9 };
  const other = placeTag(spot, link.segments, size, [...all, placed]);
  expect(free(other, [...all, placed])).toBe(true);
  // Where nothing is free, the spot on the link it overlaps least; with nowhere to go, where it was asked to be.
  const tight = placeTag({ x: 0, y: 0 }, [[0, 0, 200, 0]], { width: 40, height: 10 }, [{ left: -30, right: 150, top: -5, bottom: 5 }, { left: 150, right: 230, top: -2, bottom: 2 }]);
  // Clear of the first title from x = 173; from there every spot covers the thin one alike, and the nearest sample wins.
  expect(tight).toEqual({ x: 176, y: 0 });
  expect(placeTag({ x: 5, y: 6 }, [], size, [])).toEqual({ x: 5, y: 6 });
});

it("spells a person's name on the map as they do, and draws them once however it was recorded", () => {
  const by = (key: string, name: string) => ({ ...saved(key), said: { by: name, at: 1, message: null } });
  const graph = mapGraph(savedItems([by("old", "drodio"), by("new", "DROdio"), by("other", "Pat")], new Set()), [], [], [], "Search");
  const people = [...graph.nodes.values()].filter((n) => n.kind === "person");
  expect(people.map((n) => [n.label, n.title]).sort()).toEqual([["DROdio", "DROdio"], ["Pat", "Pat"]]);
  const theirs = people.find((n) => n.label === "DROdio")!.id;
  expect(graph.edges.filter((e) => e.from === theirs && e.kind === "attribution").map((e) => e.to).sort()).toEqual(["item:mem:new", "item:mem:old"]);
});
