import { memoryId } from "./memoryIdLogic";
// A thought's recorded neighborhood, independent of layout and routing.
import { beadLabel, type Bead } from "./boardLogic";
import { creditLine, type Item } from "./memoryLogic";
import { memoryLinks } from "./memoryLinksLogic";
import { authorName, type ChatEvent, type Turn } from "./thread";
import { spelled } from "./spelledName";

export interface Thought {
  id: string;
  kind: Item["category"] | "task" | "epic" | "chat" | "project" | "group" | "person";
  group?: string;
  status?: string;
  label: string;
  title: string;
  credit: string;
  item?: Item;
  bead?: string;
  /** Full chat key, including an exact reply index when recorded. */
  message?: string;
}
export interface MemoryGraph {
  nodes: Map<string, Thought>;
  items: Item[];
  edges: { from: string; to: string; kind: "context" | "source" | "group" | "attribution" }[];
}
export interface MemoryNavigation {
  focus: string | null;
  contextOnly: boolean;
  pages?: Record<string, number>;
}

/** `answerer` names who a turn's answers are from when they don't say. */
export function mapGraph(items: Item[], beads: Bead[], turns: Turn[], events: ChatEvent[], project = "Project", projectId = "", answerer: (t: Turn) => string = (t) => t.label): MemoryGraph {
  const nodes = new Map<string, Thought>();
  const edges: MemoryGraph["edges"] = [];
  const byId = new Map(beads.map((b) => [b.id, b]));
  for (const b of beads) {
    const id = `bead:${b.id}`;
    nodes.set(id, { id, kind: b.issue_type === "epic" ? "epic" : "task", label: beadLabel(b.id, b.issue_type === "epic"), title: b.title, credit: "Recorded task context", status: b.status === "closed" ? "closed" : b.labels?.includes("blocked") ? "blocked" : b.status, bead: b.id });
    if (b.parent && byId.has(b.parent)) edges.push({ from: `bead:${b.parent}`, to: id, kind: "context" });
  }
  for (const item of items) {
    const id = `item:${item.id}`;
    nodes.set(id, { id, kind: item.category, label: memoryId({ project: projectId, source: item.origin === "saved" ? "saved" : "sparkle", storageId: item.key ?? item.id }), title: item.text, credit: creditLine(item), item });
    for (const bead of item.beads) if (byId.has(bead)) edges.push({ from: `bead:${bead}`, to: id, kind: "context" });
    for (const key of memoryLinks(item, beads, turns, events).chats) {
      const [message, reply] = key.split("#");
      const turn = turns.find((t) => t.id === message)!;
      const part = reply === undefined ? undefined : turn.replies[Number(reply)];
      const chat = `chat:${key}`;
      nodes.set(chat, { id: chat, kind: "chat", label: `msg-${message.slice(-7)}`, title: part?.text ?? turn.text, credit: part ? part.from || answerer(turn) : authorName(turn.author), message: key });
      edges.push({ from: chat, to: id, kind: "source" });
    }
  }
  nodes.set("project", { id: "project", kind: "project", label: project, title: project, credit: "Project memory" });
  for (const group of MEMORY_GROUPS) {
    const id = `group:${group.key}`;
    nodes.set(id, { id, kind: "group", group: group.key, label: group.title, title: group.title, credit: group.description });
    edges.push({ from: "project", to: id, kind: "group" });
  }
  for (const node of [...nodes.values()]) {
    const item = node.item;
    const group = node.bead ? (node.status === "closed" ? "knowledge" : "work")
      : item?.category === "decision" ? "decisions"
      : item?.category === "action" ? "work"
      : item ? memoryGroup(item) : null;
    if (group) { node.group = group; edges.push({ from: `group:${group}`, to: node.id, kind: "group" }); }
    if (item?.human) {
      const name = spelled(item.human);
      const id = `person:${name}`;
      if (!nodes.has(id)) {
        nodes.set(id, { id, kind: "person", group: "people", label: name, title: name, credit: "Named in memory attribution" });
        edges.push({ from: "group:people", to: id, kind: "group" });
      }
      edges.push({ from: id, to: node.id, kind: "attribution" });
    }
  }
  const at = (item: Item) => Number.isFinite(item.at) ? item.at : 0;
  return { nodes, edges, items: [...items].sort((a, b) => at(b) - at(a) || a.id.localeCompare(b.id)) };
}

/** Shared context explains proximity; it never asserts causality or a semantic memory link. */
export function neighborhood(graph: MemoryGraph, id: string | null) {
  const focus = id ? graph.nodes.get(id) : undefined;
  if (!focus) return null;
  const context = new Set<string>();
  const sources = new Set<string>();
  const related = new Set<string>();
  const incoming = graph.edges.filter((e) => e.to === id);
  for (const edge of incoming) {
    if (edge.kind === "source") sources.add(edge.from);
    if (edge.kind === "context") context.add(edge.from);
  }
  // Iterate a set so multiple parents and malformed cycles stay finite.
  for (const parent of context) {
    for (const edge of graph.edges) if (edge.to === parent && edge.kind === "context" && edge.from !== id) context.add(edge.from);
  }
  if (focus.item) {
    const shared = new Set(incoming.filter((e) => e.kind === "context" || e.kind === "source").map((e) => e.from));
    for (const edge of graph.edges) if ((edge.kind === "context" || edge.kind === "source") && shared.has(edge.from) && edge.to !== id && graph.nodes.get(edge.to)?.item) related.add(edge.to);
  } else {
    for (const edge of graph.edges) if (edge.from === id) related.add(edge.to);
    if (focus.message) {
      for (const item of related) for (const edge of graph.edges) if (edge.to === item && edge.kind === "context") context.add(edge.from);
    }
  }
  const select = (ids: Set<string>) => [...ids].filter((key) => key !== id).map((key) => graph.nodes.get(key)!).filter(Boolean);
  const parents = incoming.filter((e) => e.kind === "group" || e.kind === "attribution").map((e) => graph.nodes.get(e.from)!).filter(Boolean);
  const visible = new Set([focus.id, ...context, ...sources, ...related, ...parents.map((n) => n.id)]);
  if (focus.kind === "project") for (const node of graph.nodes.values()) visible.add(node.id);
  return { parents, focus, context: select(context), sources: select(sources), related: select(related), visible, edges: graph.edges.filter((e) => visible.has(e.from) && visible.has(e.to)) };
}

export function visit(nav: MemoryNavigation, id: string) {
  nav.focus = id;
}

/** Compact labels preserve the recorded words; the detail always keeps the full text. */
export function thoughtTitle(node: Thought): string {
  const text = (node.item?.key ? node.item.key.replace(/[-_]+/g, " ") : node.title).replace(/\s+/g, " ").trim();
  if (text.length <= 56) return text;
  const cut = text.slice(0, 53);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 25 ? cut.lastIndexOf(" ") : cut.length)}…`;
}

export const MEMORY_GROUPS = [
  { key: "rules", title: "Rules", description: "Rules and constraints, grouped by their recorded wording.", tag: "guides", x: 17, y: 14 },
  { key: "decisions", title: "Decisions", description: "Decisions found in the project chat.", tag: "decides", x: 81, y: 14 },
  { key: "preferences", title: "Preferences", description: "Preferences, grouped by their recorded wording.", tag: "prefers", x: 17, y: 61 },
  { key: "people", title: "People", description: "People named in memory attribution.", tag: "defined by", x: 49, y: 66 },
  { key: "work", title: "Work in flight", description: "Open work, including blocked or deferred tasks, and recorded chat actions. A chat action may already be complete.", tag: "working on", x: 81, y: 59 },
  { key: "knowledge", title: "Memories", description: "Saved knowledge, facts found in chat and the Library, and completed tasks.", tag: "remembers", x: 49, y: 8 },
] as const;

/** Wording is a browsing hint, never a replacement for the original type or text. */
function memoryGroup(item: Item): string {
  const key = (item.key ?? "").replace(/[-_]/g, " ");
  if (/^prefer(?:ence|ences)?\b/i.test(key) || /^(?:(?:I|we)\s+)?prefer\b/i.test(item.text.trim())) return "preferences";
  if (/\b(rule|never|always|protect|test before)\b/i.test(key)
    || /^(must|never|always|don't|do not|protect|test before)\b/i.test(item.text.trim())) return "rules";
  return "knowledge";
}

export function groupMembers(graph: MemoryGraph, id: string): Thought[] {
  const rank = (node: Thought) => id === "group:work" ? ({ blocked: 0, in_progress: 1, open: 2, deferred: 3 }[node.status ?? ""] ?? 4)
    : id === "group:knowledge" && !node.item ? 1 : 0;
  return graph.edges.filter((e) => e.from === id && e.kind === "group").map((e) => graph.nodes.get(e.to)!).filter(Boolean)
    .sort((a, b) => rank(a) - rank(b) || (b.item?.at ?? 0) - (a.item?.at ?? 0) || a.title.localeCompare(b.title));
}

export interface PlacedThought { node: Thought; x: number; y: number; role: "focus" | "group" | "leaf"; count?: number }
export interface PlexLayout {
  nodes: PlacedThought[];
  edges: { from: string; to: string; label: string; tone?: string }[];
  more: { group: string; count: number; x: number; y: number }[];
  page: number; pages: number;
}

/** Bounded views keep every thought reachable through a group or page. */
export function plexLayout(graph: MemoryGraph, nav: MemoryNavigation): PlexLayout {
  const focus = graph.nodes.get(nav.focus ?? "project") ?? graph.nodes.get("project")!;
  const result: PlexLayout = { nodes: [{ node: focus, x: 49, y: 47, role: "focus" }], edges: [], more: [], page: 0, pages: 1 };
  if (focus.kind === "project") {
    for (const group of MEMORY_GROUPS) {
      const node = graph.nodes.get(`group:${group.key}`)!;
      const members = groupMembers(graph, node.id);
      // The five principal groups remain visible even before they have records.
      if (group.key === "knowledge" && !members.length) continue;
      result.nodes.push({ node, x: group.x, y: group.y, role: "group", count: members.length });
      result.edges.push({ from: focus.id, to: node.id, label: group.tag, tone: group.key });
      members.slice(0, 5).forEach((child, i) => result.nodes.push({ node: child, x: group.x, y: group.y + 5 + i * 5, role: "leaf" }));
      if (members.length > 5) result.more.push({ group: node.id, count: members.length - 5, x: group.x, y: group.y + 31 });
    }
    return result;
  }
  const view = neighborhood(graph, focus.id)!;
  const candidates = focus.kind === "group" ? groupMembers(graph, focus.id) : [...view.context, ...view.sources, ...view.parents, ...view.related];
  const neighbors = [...new Map(candidates.filter((n) => n.id !== focus.id).map((n) => [n.id, n])).values()];
  result.pages = Math.max(1, Math.ceil(neighbors.length / 24));
  result.page = Math.max(0, Math.min(nav.pages?.[focus.id] ?? 0, result.pages - 1));
  const shown = neighbors.slice(result.page * 24, (result.page + 1) * 24);
  shown.forEach((node, i) => {
    const row = Math.floor(i / 3), col = i % 3;
    const y = [15, 24, 33, 61, 69, 77, 85, 93][row];
    result.nodes.push({ node, x: [17, 49, 81][col], y, role: "leaf" });
  });
  const visible = new Set(result.nodes.map((n) => n.node.id));
  for (const edge of graph.edges) {
    if (!visible.has(edge.from) || !visible.has(edge.to)) continue;
    result.edges.push({ ...edge, label: edge.kind === "source" ? "from chat" : edge.kind === "attribution" ? "defined by" : edge.kind === "group" ? "includes" : "task context", tone: graph.nodes.get(edge.to)?.group });
  }
  return result;
}

interface LinkBox { left: number; right: number; top: number; bottom: number }
/** A straight run of a link, as x1, y1, x2, y2. */
export type LinkSegment = [number, number, number, number];
/** An upper link stays in the gutter beside its column; short vertical spans retain their
 *  ordinary curve. The gutter ends at the nearest title the run passes (another column), not
 *  only at the source; a run there keeps to the third of the gutter nearest its own column, so
 *  that column's neighbour can run in the other third. */
export function routeUpperLink(a: LinkBox, b: LinkBox, boxes: LinkBox[], base: { x: number; y: number }) {
  const corner = 12, tagClearance = 22, alignedClearance = 32, minClearance = 6, alignmentTolerance = 2;
  const ax = (a.left + a.right) / 2, ay = (a.top + a.bottom) / 2;
  const bx = (b.left + b.right) / 2, by = (b.top + b.bottom) / 2;
  if (ay - by <= corner * 2) return null;
  const column = boxes.filter((box) => Math.abs((box.left + box.right) / 2 - bx) < alignmentTolerance);
  if (!column.length) return null;
  const aligned = Math.abs(ax - bx) < alignmentTolerance;
  const laneBeforeColumn = bx >= ax - alignmentTolerance;
  const columnEdge = laneBeforeColumn ? Math.min(...column.map((box) => box.left)) : Math.max(...column.map((box) => box.right));
  const sourceEdge = bx > ax + alignmentTolerance ? a.right : a.left;
  if (!aligned && (laneBeforeColumn ? sourceEdge >= columnEdge : sourceEdge <= columnEdge)) return null;
  // Titles beside the column, from its top down to the source, on the gutter's far side: the
  // same for every link into the column, so they share one run.
  const top = Math.min(...column.map((box) => box.top));
  const beside = boxes.filter((box) => box !== a && !column.includes(box) && box.bottom > top && box.top < ay
    && (laneBeforeColumn ? box.right <= columnEdge && box.left < columnEdge : box.left >= columnEdge && box.right > columnEdge));
  const wall = beside.length ? (laneBeforeColumn ? Math.max(...beside.map((box) => box.right)) : Math.min(...beside.map((box) => box.left))) : null;
  const gutter = wall === null ? null : Math.abs(columnEdge - wall);
  const clearance = gutter !== null && (aligned || gutter < Math.abs(sourceEdge - columnEdge))
    // A gutter too narrow for thirds gets its middle: the run never reaches the far title.
    ? gutter < minClearance * 2 ? gutter / 2 : Math.min(alignedClearance, Math.max(minClearance, gutter / 3))
    : aligned ? alignedClearance : Math.min(alignedClearance, Math.abs(sourceEdge - columnEdge) / 2);
  const lane = (laneBeforeColumn ? columnEdge - clearance : columnEdge + clearance) - base.x;
  const endX = (laneBeforeColumn ? b.left : b.right) - base.x;
  const startX = sourceEdge - base.x;
  const startY = ay - base.y, endY = by - base.y;
  const segments: LinkSegment[] = [[lane, startY - corner, lane, endY + corner], [startX, startY, lane, startY], [lane, endY, endX, endY]];
  return {
    path: `M ${startX} ${startY} Q ${lane} ${startY}, ${lane} ${startY - corner} L ${lane} ${endY + corner} Q ${lane} ${endY}, ${endX} ${endY}`,
    tagX: lane, tagY: (startY + endY) / 2 - tagClearance,
    segments,
  };
}

/** Where a link's label of `size` goes: the point on `segments` nearest `preferred` whose box
 *  (centred on it, with `gap` around it) overlaps nothing in `taken`; when no point is free, the
 *  one it overlaps least. */
export function placeTag(preferred: { x: number; y: number }, segments: LinkSegment[], size: { width: number; height: number }, taken: LinkBox[], step = 4, gap = 3): { x: number; y: number } {
  const overlap = (x: number, y: number) => {
    const box = { left: x - size.width / 2 - gap, right: x + size.width / 2 + gap, top: y - size.height / 2 - gap, bottom: y + size.height / 2 + gap };
    return taken.reduce((sum, t) => sum + Math.max(0, Math.min(t.right, box.right) - Math.max(t.left, box.left)) * Math.max(0, Math.min(t.bottom, box.bottom) - Math.max(t.top, box.top)), 0);
  };
  const points = [preferred];
  for (const [x1, y1, x2, y2] of segments) {
    const n = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / step));
    for (let i = 0; i <= n; i++) points.push({ x: x1 + ((x2 - x1) * i) / n, y: y1 + ((y2 - y1) * i) / n });
  }
  const near = (p: { x: number; y: number }) => Math.hypot(p.x - preferred.x, p.y - preferred.y);
  const scored = points.map((p) => ({ p, over: overlap(p.x, p.y) }));
  return scored.sort((a, b) => a.over - b.over || near(a.p) - near(b.p))[0].p;
}
