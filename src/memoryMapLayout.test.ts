import { expect, it } from "vitest";
import { mapGraph, plexLayout, thoughtTitle, routeUpperLink, visit, goBack, type MemoryNavigation } from "./memoryMapLogic";
import { savedItems } from "./memoryLogic";
import type { Bead } from "./boardLogic";

const saved = (key: string, text = key) => ({ key, text, priority: null, said: { by: "Pat", at: 1, message: null } });
const many = () => mapGraph(savedItems(Array.from({ length: 41 }, (_, i) => saved(`rule-${i}`, `Always verify rule ${i}`)), new Set()), [], [], [], "Search");

it("starts with a named project and preserves unclassified facts in Memories", () => {
  const graph = mapGraph(savedItems([saved("prefer-short-copy"), saved("privacy-rule"), saved("news-age", "News changes within hours")], new Set()), [
    { id: "open", title: "Open task", status: "open", issue_type: "task" },
    { id: "closed", title: "Done task", status: "closed", issue_type: "task" },
  ] as Bead[], [], [], "Search");
  const layout = plexLayout(graph, { focus: "project", history: [], contextOnly: false });
  expect(layout.nodes[0].node.title).toBe("Search");
  expect(graph.nodes.get("item:mem:prefer-short-copy")?.group).toBe("preferences");
  expect(graph.nodes.get("item:mem:privacy-rule")?.group).toBe("rules");
  expect(graph.nodes.get("item:mem:news-age")?.group).toBe("knowledge");
  expect(graph.nodes.get("bead:closed")?.group).toBe("knowledge");
  expect(layout.nodes.filter((n) => n.node.kind === "person").map((n) => n.node.title)).toEqual(["Pat"]);
  expect(layout.nodes.some((n) => n.node.id === "bead:open")).toBe(true);
  expect(layout.edges.every((e) => e.from === "project")).toBe(true);
});

it("makes every overflow thought reachable and retraces group and item visits", () => {
  const graph = many();
  const nav: MemoryNavigation = { focus: "project", history: [], contextOnly: false };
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
  goBack(nav, graph);
  expect(nav.focus).toBe("group:rules");
  expect(plexLayout(graph, nav).page).toBe(1);
  goBack(nav, graph);
  expect(nav.focus).toBe("project");
});

it("clamps a stale page after data shrinks and keeps full text behind compact labels", () => {
  const graph = many();
  const layout = plexLayout(graph, { focus: "group:people", history: [], contextOnly: false, pages: { "group:people": 99 } });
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
  const person = plexLayout(graph, { focus: "person:Pat", history: [], contextOnly: false });
  expect(person.nodes.filter((n) => n.node.item)).toHaveLength(3);
  const item = plexLayout(graph, { focus: "item:mem:news", history: [], contextOnly: false });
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
  const work = plexLayout(graph, { focus: "group:work", history: [], contextOnly: false });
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
