// Pure Memory view logic: Sparkle's moments → items, filters and the relationship graph. No DOM, no Tauri.
import type { Bead } from "./boardLogic";

/** A moment as Sparkle returns it, with `at` turned into epoch milliseconds by the core. */
export interface Moment {
  id: string;
  kind: string;
  title: string | null;
  text: string;
  speaker: { key: string; name: string };
  at: number;
  turn_ids: string[];
}

/** What the core reports for a project's Memory view. */
export type MemoryState =
  | { state: "off" }
  | { state: "no_key" }
  | { state: "error"; message: string }
  | { state: "ready"; moments: Moment[] };

export type Category = "decision" | "memory" | "action";
export type Source = "person" | "agent";
export type Filter = "all" | "people" | "agents";

export interface Item {
  id: string;
  category: Category;
  text: string;
  by: string;
  source: Source;
  at: number;
  beads: string[];
}

const ACTIONS = ["request.do", "work_item", "next_steps"];

export function categoryOf(kind: string): Category | null {
  if (kind === "decision") return "decision";
  if (kind === "memory") return "memory";
  return ACTIONS.includes(kind) ? "action" : null;
}

/** Yoke names each turn's speaker `agent:<name>` or `person:<name>`. */
export function sourceOf(key: string): Source {
  return key.startsWith("agent:") ? "agent" : "person";
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A finder for the ids of `known` beads a text names (in any case), in order, once each. */
export function beadFinder(known: Set<string>): (text: string) => string[] {
  if (!known.size) return () => [];
  const byLower = new Map([...known].map((id) => [id.toLowerCase(), id]));
  // Longest first, so srch-42.1 isn't read as srch-42; an id inside a longer one doesn't count.
  // No lookbehind: WebKit before 16.4 (macOS 13.0-13.2) can't compile one.
  const alt = [...known].sort((a, b) => b.length - a.length).map(escape).join("|");
  const re = new RegExp(`(^|[^\\w-])(${alt})(?![\\w-]|\\.\\d)`, "gi");
  return (text) => [...new Set([...text.matchAll(re)].map((m) => byLower.get(m[2].toLowerCase())!))];
}

export const beadRefs = (text: string, known: Set<string>) => beadFinder(known)(text);

/** Sparkle's title without the "Name · " it starts with (the view credits the speaker itself), else the words said. */
export function headline(m: Moment): string {
  const t = m.title?.trim();
  if (!t) return m.text;
  const prefix = `${m.speaker.name} · `;
  return t.startsWith(prefix) ? t.slice(prefix.length) : t;
}

/** The moments the view shows, for `filter`, newest first. */
export function memoryItems(moments: Moment[], known: Set<string>, filter: Filter): Item[] {
  const items: Item[] = [];
  const refs = beadFinder(known);
  for (const m of moments) {
    const category = categoryOf(m.kind);
    if (!category) continue;
    const source = sourceOf(m.speaker.key);
    if ((filter === "people" && source !== "person") || (filter === "agents" && source !== "agent")) continue;
    const text = headline(m);
    items.push({ id: m.id, category, text, by: m.speaker.name, source, at: m.at, beads: refs(`${m.title ?? ""} ${m.text}`) });
  }
  return items.sort((a, b) => b.at - a.at);
}

export interface Topic {
  /** The epic's id, or the bead's own when it has no epic. */
  id: string;
  title: string;
  beads: { id: string; title: string }[];
}

export interface Graph {
  topics: Topic[];
  /** Items linked to at least one bead. */
  linked: Item[];
  /** Items that name no bead. */
  loose: Item[];
  edges: { from: string; to: string }[];
}

/** Items hang off the beads they name; beads group under their epic, which is the topic. */
export function graphOf(items: Item[], beads: Bead[]): Graph {
  const byId = new Map(beads.map((b) => [b.id, b]));
  const topics = new Map<string, Topic>();
  const edges: Graph["edges"] = [];
  const linked: Item[] = [];
  const loose: Item[] = [];
  // Oldest first, so topics appear in the order the conversation reached them.
  for (const it of [...items].sort((a, b) => a.at - b.at)) {
    if (!it.beads.length) {
      loose.push(it);
      continue;
    }
    linked.push(it);
    for (const id of it.beads) {
      edges.push({ from: it.id, to: id });
      const b = byId.get(id)!;
      const epic = b.parent ? byId.get(b.parent) : undefined;
      const top = b.issue_type === "epic" ? b : (epic ?? b);
      const t = topics.get(top.id) ?? { id: top.id, title: top.title, beads: [] };
      topics.set(top.id, t);
      if (!t.beads.some((x) => x.id === id)) t.beads.push({ id, title: b.title });
    }
  }
  return { topics: [...topics.values()], linked, loose, edges };
}
