import { memoryId } from "./memoryIdLogic";
// A thought's recorded neighborhood, independent of layout and routing.
import { beadLabel, type Bead } from "./boardLogic";
import { creditLine, type Item } from "./memoryLogic";
import { memoryLinks } from "./memoryLinksLogic";
import { authorName, type ChatEvent, type Turn } from "./thread";

export interface Thought {
  id: string;
  kind: Item["category"] | "task" | "epic" | "chat";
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
  edges: { from: string; to: string; kind: "context" | "source" }[];
}
export interface MemoryNavigation {
  focus: string | null;
  history: string[];
  contextOnly: boolean;
}

export function mapGraph(items: Item[], beads: Bead[], turns: Turn[], events: ChatEvent[], project = ""): MemoryGraph {
  const nodes = new Map<string, Thought>();
  const edges: MemoryGraph["edges"] = [];
  const byId = new Map(beads.map((b) => [b.id, b]));
  for (const b of beads) {
    const id = `bead:${b.id}`;
    nodes.set(id, { id, kind: b.issue_type === "epic" ? "epic" : "task", label: beadLabel(b.id, b.issue_type === "epic"), title: b.title, credit: "Recorded task context", bead: b.id });
    if (b.parent && byId.has(b.parent)) edges.push({ from: `bead:${b.parent}`, to: id, kind: "context" });
  }
  for (const item of items) {
    const id = `item:${item.id}`;
    nodes.set(id, { id, kind: item.category, label: memoryId({ project, source: item.origin === "saved" ? "saved" : "sparkle", storageId: item.key ?? item.id }), title: item.text, credit: creditLine(item), item });
    for (const bead of item.beads) if (byId.has(bead)) edges.push({ from: `bead:${bead}`, to: id, kind: "context" });
    for (const key of memoryLinks(item, beads, turns, events).chats) {
      const [message, reply] = key.split("#");
      const turn = turns.find((t) => t.id === message)!;
      const part = reply === undefined ? undefined : turn.replies[Number(reply)];
      const chat = `chat:${key}`;
      nodes.set(chat, { id: chat, kind: "chat", label: `msg-${message.slice(-7)}`, title: part?.text ?? turn.text, credit: part ? part.from ?? turn.cook ?? turn.label : authorName(turn.author), message: key });
      edges.push({ from: chat, to: id, kind: "source" });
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
  for (const edge of incoming) (edge.kind === "context" ? context : sources).add(edge.from);
  // Iterate a set so multiple parents and malformed cycles stay finite.
  for (const parent of context) {
    for (const edge of graph.edges) if (edge.to === parent && edge.kind === "context" && edge.from !== id) context.add(edge.from);
  }
  if (focus.item) {
    const shared = new Set(incoming.map((e) => e.from));
    for (const edge of graph.edges) if (shared.has(edge.from) && edge.to !== id && graph.nodes.get(edge.to)?.item) related.add(edge.to);
  } else {
    for (const edge of graph.edges) if (edge.from === id) related.add(edge.to);
    if (focus.message) {
      for (const item of related) for (const edge of graph.edges) if (edge.to === item && edge.kind === "context") context.add(edge.from);
    }
  }
  const select = (ids: Set<string>) => [...ids].filter((key) => key !== id).map((key) => graph.nodes.get(key)!).filter(Boolean);
  const visible = new Set([focus.id, ...context, ...sources, ...related]);
  return { focus, context: select(context), sources: select(sources), related: select(related), visible, edges: graph.edges.filter((e) => visible.has(e.from) && visible.has(e.to)) };
}

export function visit(nav: MemoryNavigation, id: string) {
  if (nav.focus === id) return;
  if (nav.focus) nav.history.push(nav.focus);
  nav.focus = id;
}

export function goBack(nav: MemoryNavigation, graph: MemoryGraph) {
  while (nav.history.length) {
    const id = nav.history.pop()!;
    if (graph.nodes.has(id)) { nav.focus = id; return; }
  }
}
