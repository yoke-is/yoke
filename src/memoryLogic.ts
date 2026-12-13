// Pure Memory view logic: Sparkle's moments → items, filters and the relationship graph. No DOM, no Tauri.
import type { Bead } from "./boardLogic";
import type { Turn } from "./thread";

/** A moment as Sparkle returns it, with `at` turned into epoch milliseconds by the core. */
export interface Moment {
  id: string;
  kind: string;
  title: string | null;
  text: string;
  speaker: { key: string; name: string };
  at: number;
  turn_ids: string[];
  /** The human behind it: who said it, or whose message the agent answered; null when an
   *  agent spoke unasked. Missing when the core couldn't trace it. */
  human?: string | null;
  /** The Yoke message its first line belongs to. */
  message?: string | null;
  /** Found in an agent's terminal session rather than the chat; `human` is its owner. */
  session?: boolean;
}

/** What the core reports for a project's Memory view. */
export type MemoryState =
  | { state: "off" }
  | { state: "no_key" }
  | { state: "error"; message: string }
  | { state: "ready"; moments: Moment[]; missing?: string[]; reading?: boolean };

export type Category = "decision" | "memory" | "action";
/** Who stands behind an item: a person, an agent acting unasked, or nobody on record. */
export type Source = "person" | "agent" | "unknown";
export type Filter = "all" | "people" | "agents";

export interface Item {
  id: string;
  category: Category;
  text: string;
  /** The human who defined it (its audit trail), or null for an agent unasked or nobody on record. */
  human: string | null;
  /** The agent that put it in words for them, when it wasn't the human themselves. */
  via: string | null;
  source: Source;
  /** Epoch ms it was said or saved; 0 when nobody recorded when. */
  at: number;
  /** The chat message it traces back to, and that line's exact time when known. */
  message: string | null;
  messageAt?: number;
  /** All source line identifiers retained by Sparkle. */
  turnIds?: string[];
  beads: string[];
  /** Saved with `bd remember`, or found in the chat by Sparkle. */
  origin: "saved" | "found";
  key?: string;
  priority?: number | null;
  /** Found in `via`'s terminal session; `human` is the person the agent belongs to. */
  session?: boolean;
}

/** A memory saved in the project's beads, as the core reads it. */
export interface SavedMemory {
  key: string;
  text: string;
  priority: number | null;
  /** Who it came from, as its text records: null for one saved without that. */
  said: { by: string; at: number; message: string | null } | null;
}

const ACTIONS = ["request.do", "work_item", "next_steps"];

export function categoryOf(kind: string): Category | null {
  if (kind === "decision") return "decision";
  if (kind === "memory") return "memory";
  return ACTIONS.includes(kind) ? "action" : null;
}

/** Yoke names each turn's speaker `agent:<name>` or `person:<name>`. */
export function sourceOf(key: string): "person" | "agent" {
  return key.startsWith("agent:") ? "agent" : "person";
}

/** People: what a person defined, said by them or by an agent at their request. Agents: what
 *  an agent raised unasked. An item with nobody on record shows only under All. */
export function passes(source: Source, filter: Filter): boolean {
  return filter === "all" || (filter === "people" ? source === "person" : source === "agent");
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
    if (m.session) {
      // The agent raised it at its terminal; its owner is the human it traces back to.
      const source: Source = "agent";
      if (!passes(source, filter)) continue;
      const human = m.human ?? null;
      items.push({ id: m.id, category, text: headline(m), human, via: m.speaker.name, source, at: m.at, message: null, beads: refs(`${m.title ?? ""} ${m.text}`), origin: "found", session: true });
      continue;
    }
    const said = sourceOf(m.speaker.key);
    // A read the core couldn't trace has no message; one it could has a human or none on purpose.
    const human = m.message ? (m.human ?? null) : said === "person" ? m.speaker.name : null;
    const source: Source = human ? "person" : m.message ? "agent" : "unknown";
    const via = said === "agent" ? m.speaker.name : null;
    items.push({ id: m.id, category, text: headline(m), human, via, source, at: m.at, message: m.message ?? null, messageAt: m.at, turnIds: m.turn_ids, beads: refs(`${m.title ?? ""} ${m.text}`), origin: "found" });
  }
  return withoutEchoes(items)
    .filter((it) => passes(it.source, filter))
    .sort((a, b) => b.at - a.at);
}

/** Kinds an agent's reply only confirms ("Saved as mem:…", "Noted: …") when the person's own line
 *  in that message already said it. An action isn't one: the reply can add work. */
const ECHOED: Category[] = ["memory", "decision"];

/** The words of 4 letters or more in `text`, lower-cased: "mem:staging-resets-sunday" has three. */
const wordsOf = (text: string) => new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 4));

/** `items` without an agent's memory or decision that repeats the person's own of that kind from the
 *  same message: two or more words in common. One that says something else is the agent's to show. */
function withoutEchoes(items: Item[]): Item[] {
  const key = (it: Item) => `${it.category}\u0000${it.message}`;
  const said = new Map<string, Set<string>[]>();
  for (const it of items) {
    if (!it.message || it.via || !ECHOED.includes(it.category)) continue;
    said.set(key(it), [...(said.get(key(it)) ?? []), wordsOf(it.text)]);
  }
  const echoes = (it: Item) => {
    const words = wordsOf(it.text);
    return (said.get(key(it)) ?? []).some((own) => [...words].filter((w) => own.has(w)).length >= 2);
  };
  return items.filter((it) => !(it.message && it.via && ECHOED.includes(it.category) && echoes(it)));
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

/** Saved memories as view items for `filter`, in the order the core gives (highest priority first). */
export function savedItems(saved: SavedMemory[], known: Set<string>, filter: Filter = "all"): Item[] {
  const refs = beadFinder(known);
  return saved
    .map((m): Item => ({
      id: `mem:${m.key}`,
      category: "memory",
      text: m.text,
      human: m.said?.by ?? null,
      via: null,
      source: m.said ? "person" : "unknown",
      at: m.said?.at ?? 0,
      message: m.said?.message ?? null,
      beads: refs(m.text),
      origin: "saved",
      key: m.key,
      priority: m.priority,
    }))
    .filter((it) => passes(it.source, filter));
}

/** Where `message` is drawn in the chat (see `showInChat`): the message itself, or the reply
 *  said at `at`. Null when the thread no longer holds it. */
export function chatKey(turns: Turn[], message: string | null, at?: number): string | null {
  const t = message ? turns.find((x) => x.id === message) : undefined;
  if (!t) return null;
  if (at === undefined || (!t.posted && t.at === at)) return t.id;
  const n = t.replies.findIndex((r) => r.at === at && !r.note);
  return n >= 0 ? `${t.id}#${n}` : t.id;
}

/** "Lena Ortiz", "Lena Ortiz via ranker", "ranker, unasked", "ranker, Lena Ortiz's agent, in its session" or "Not recorded". */
export function creditLine(it: Pick<Item, "human" | "via" | "source" | "session">): string {
  if (it.session) return it.human ? `${it.via}, ${it.human}'s agent, in its session` : `${it.via}, in its session`;
  if (it.human) return it.via ? `${it.human} via ${it.via}` : it.human;
  if (it.source === "agent") return `${it.via ?? "An agent"}, unasked`;
  return "Not recorded";
}

// A key starts and ends with a letter or digit, so "mem:a-b." ends before the full stop.
const MEM_KEY = /(^|[^\w:-])mem:([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)/g;

/** `text` split around its `mem:<key>` references. */
export function splitMemoryKeys(text: string): { text: string; key?: string }[] {
  const out: { text: string; key?: string }[] = [];
  let last = 0;
  for (const m of text.matchAll(MEM_KEY)) {
    const at = m.index! + m[1].length;
    if (at > last) out.push({ text: text.slice(last, at) });
    out.push({ text: `mem:${m[2]}`, key: m[2] });
    last = at + 4 + m[2].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/**
 * What to say when the Sparkle organization defines no live moment for a kind Yoke asks for,
 * so the view can't find it however the chat goes; null when nothing is missing.
 */
export function missingNote(missing: string[] | undefined): string | null {
  if (!missing?.length) return null;
  const names = missing.map((k) => `"${k}"`).join(" and ");
  const what = missing.length === 1 && missing[0] === "memory" ? "memories" : "those";
  return `Sparkle can't find ${what} for this project: your Sparkle organization has no live custom moment named ${names}. Whoever manages your Sparkle organization can add one; until then, Sparkle finds only decisions and actions here.`;
}
