import { conciergeName } from "./agentLogic";
import type { Project } from "./logic";
import { previewWords, withoutStrikes } from "./markdown";
import { authorName, turns, type ChatEvent } from "./thread";

// Searchable destinations; selecting one navigates through the existing UI.
export type PaletteTarget =
  | { kind: "project"; project: string }
  | { kind: "task"; project: string; task: string }
  | { kind: "agent"; project: string; agent: string }
  | { kind: "person"; project: string; person: string }
  | { kind: "chat"; project: string; channel: string }
  | { kind: "agent-log"; project: string }
  | { kind: "setting"; section: string }
  | { kind: "action"; action: string }
  | { kind: "message"; project: string; key: string }
  | { kind: "inbox"; query: string };
export interface PaletteEntry { id: string; label: string; detail: string; keywords?: string; identifiers?: readonly string[]; target: PaletteTarget }

const KIND_ORDER: PaletteTarget["kind"][] = ["project", "task", "person", "agent", "chat", "agent-log", "setting", "action"];
export const normalized = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
/** All query words must match; exact identifiers, then names, precede prefixes and other matches. No result cap. */
export function paletteMatches(entries: PaletteEntry[], query: string): PaletteEntry[] {
  const q = normalized(query.trim());
  const words = q.split(/\s+/).filter(Boolean);
  return entries.map((entry, index) => {
    const label = normalized(entry.label);
    const text = normalized(`${entry.label} ${entry.detail} ${entry.keywords ?? ""} ${entry.identifiers?.join(" ") ?? ""} ${entry.target.kind}`);
    return { entry, index, matches: words.every((word) => text.includes(word)), rank: !q ? 3 : entry.identifiers?.some((id) => normalized(id) === q) ? -1 : label === q ? 0 : label.startsWith(q) ? 1 : label.includes(q) ? 2 : 3 };
  }).filter((x) => x.matches).sort((a, b) => a.rank - b.rank || KIND_ORDER.indexOf(a.entry.target.kind) - KIND_ORDER.indexOf(b.entry.target.kind) || a.index - b.index).map((x) => x.entry);
}

/** `ranked` grouped by kind, so each kind is one run under one heading: kinds in the order of
 *  their best match (the best match stays first), and rank order kept inside each. */
export function byKind(ranked: PaletteEntry[]): PaletteEntry[] {
  const runs = new Map<string, PaletteEntry[]>();
  for (const entry of ranked) {
    const run = runs.get(entry.target.kind);
    if (run) run.push(entry);
    else runs.set(entry.target.kind, [entry]);
  }
  return [...runs.values()].flat();
}

/** Every section Settings can show, by its heading, and other words people type for it. */
export const PALETTE_SETTINGS = [
  ["Autonomy", "approval ask before merging risk autonomous"], ["Guidelines", "instructions preferences"],
  ["Risk levels", "risk low medium high very high"], ["Text replacements", "voice dictation words"],
  ["Agents", "default instructions backend claude codex"], ["Memory", "sparkle api key chat projects"],
  ["Keyboard shortcuts", "keys one-key letters hotkeys"], ["Plow", "home folder"], ["Updates", "automatic download restart version"], ["Help", "support report problem"],
  ["Idle agents", "retire delay keep"], ["Shipped chart", "agent sessions claude code codex activity"], ["Tool paths on this Mac", "kitchen bd plow ssh executable"],
  ["Accounts", "claude codex sign in subscription"], ["Your phone", "iphone pair notifications"],
  ["1Password", "vault backup env"], ["Credits", "ai enabled balance"], ["Stop everything", "emergency resume"],
  ["Drag to capture", "screenshot picture selection"], ["Sending messages", "send key return enter"],
  ["Appearance", "theme dark light mode"], ["Integrations", "builder index"], ["What leaves the Mac", "privacy data sent"],
  ["Usage limits", "switch account rate limit"], ["Shared projects", "rooms stop sharing"],
  ["Automatic staffing", "autoscale add retire agents"], ["Knightwatch reviews", "pull request pr"], ["Blogs", "post publish draft"],
  ["Previews from removed projects", "deploy site take down"], ["Macs", "your fleet machines paired node pair other remote ssh forget"],
  ["Disk space", "build cleanup worktrees node_modules clear"], ["Pull requests", "match commits agent sessions"],
  ["Accounts on your other Macs", "remote claude sign in login"], ["Anonymous usage", "privacy share analytics posthog"],
  ["Keep improving", "improver lessons"], ["Concierge", "model opus fable codex"], ["Sharing", "link projects agents read share data"], ["Read aloud", "voice speech speed listen"],
  ["Your voice", "voiceprint speaker record sample"], ["Push to talk", "voice key fn hold"], ["Try a bot", "plow send test message"],
] as const;

/** A chat message as ⌘K searches it: a turn (`key` its id) or a reply (`turn#n`), as chatView draws them. */
export interface MessageHit { project: string; key: string; at: number; who: string; text: string }
interface Indexed extends MessageHit { norm: string }

// Built once per thread array, and again if it grew in place. Threads are append-only: an event
// is never edited or replaced where it stands.
const indexes = new WeakMap<ChatEvent[], { length: number; messages: Indexed[] }>();
const plain = (s: string) => previewWords(withoutStrikes(s.replace(/<!--[\s\S]*?-->/g, " "))).replace(/\s+/g, " ").trim();

function messagesOf(p: Pick<Project, "id" | "chief">, events: ChatEvent[]): Indexed[] {
  const had = indexes.get(events);
  if (had?.length === events.length) return had.messages;
  const out: Indexed[] = [];
  const add = (key: string, at: number, who: string, raw: string) => {
    const text = plain(raw);
    if (text) out.push({ project: p.id, key, at, who, text, norm: normalized(text) });
  };
  for (const t of turns(events)) {
    if (!t.posted) add(t.id, t.at, authorName(t.author), t.text);
    const answerer = t.bot || t.cook ? t.label : conciergeName(p);
    for (const [n, r] of t.replies.entries()) if (!r.note) add(`${t.id}#${n}`, r.at, r.from || answerer, r.text);
  }
  indexes.set(events, { length: events.length, messages: out });
  return out;
}

/** Which messages a filter keeps, of every project searched. */
export type MessageFilter = (all: readonly { project: string; events: ChatEvent[]; messages: readonly MessageHit[] }[]) => (m: MessageHit) => boolean;

/** Messages in `threads` holding every word of `query`, newest first, at most `limit`. A `filter`
 *  narrows them, and lists what it keeps when there are no words. */
export function messageMatches(projects: Pick<Project, "id" | "chief">[], threads: Map<string, ChatEvent[]>, query: string, limit = MESSAGE_LIMIT, filter?: MessageFilter): MessageHit[] {
  const words = normalized(query.trim()).split(/\s+/).filter(Boolean);
  if (!filter && words.join(" ").length < 2) return [];
  const all = projects.flatMap((p) => {
    const events = threads.get(p.id);
    return events ? [{ project: p.id, events, messages: messagesOf(p, events) }] : [];
  });
  const keep = filter?.(all);
  const hits: Indexed[] = [];
  for (const { messages } of all) for (const m of messages) if (words.every((w) => m.norm.includes(w)) && (!keep || keep(m))) hits.push(m);
  return hits.sort((a, b) => b.at - a.at).slice(0, limit).map(({ norm: _, ...m }) => m);
}
export const MESSAGE_LIMIT = 50;

/** Up to `width` characters of `text` around the first word of `query` it holds, split so the
 *  match can be marked. Accents and case are ignored, as in matching. */
export function snippet(text: string, query: string, width = 120): { before: string; match: string; after: string } {
  const word = normalized(query.trim()).split(/\s+/).filter(Boolean).sort((a, b) => b.length - a.length)[0] ?? "";
  // Where each character of the normalized text came from in `text`.
  let norm = "";
  const from: number[] = [];
  let i = 0;
  for (const ch of text) {
    const n = normalized(ch);
    norm += n;
    for (let k = 0; k < n.length; k++) from.push(i);
    i += ch.length;
  }
  // Never cut between the two halves of a character outside the BMP.
  const whole = (at: number) => (at > 0 && at < text.length && /[\udc00-\udfff]/.test(text[at]) ? at + 1 : at);
  const j = word ? norm.indexOf(word) : -1;
  if (j < 0) return { before: text.length > width ? `${text.slice(0, whole(width - 1))}…` : text, match: "", after: "" };
  const start = from[j];
  const lastFrom = from[j + word.length - 1];
  const end = lastFrom + (text.codePointAt(lastFrom)! > 0xffff ? 2 : 1);
  const lead = Math.min(start, whole(Math.max(0, Math.min(start - 30, text.length - width))));
  const tail = Math.max(end, whole(Math.min(text.length, Math.max(end, lead + width))));
  return {
    before: `${lead > 0 ? "…" : ""}${text.slice(lead, start)}`,
    match: text.slice(start, end),
    after: `${text.slice(end, tail)}${tail < text.length ? "…" : ""}`,
  };
}
