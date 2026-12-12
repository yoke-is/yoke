// Add agent's logic, without DOM: the aliases it suggests and the words for
// each state of the Plow chat list.

import { KINDS } from "./agentLogic";

/** One Plow chat this Mac's agent line is in, as `list_plow_chats` names it. */
export interface PlowChat {
  uid: string;
  name: string;
  members: string[];
  /** Whom a message reaches besides you: other agents, other people, or no one. */
  kind: "agent" | "people" | "own_line";
  /** The people other than you in it. */
  people: string[];
}

export type ChatList =
  | { state: "ready"; chats: PlowChat[] }
  | { state: "no_plow" }
  | { state: "signed_out"; detail: string };

/** The longest alias the app accepts. */
const MAX = 32;

/** "Grok 4 (beta)" → "grok-4-beta": lowercase letters, digits and dashes, or "agent". */
export function slugAlias(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX)
    .replace(/-+$/, "");
  return slug || "agent";
}

/** The alias for a chat named `name`, not one of `taken`: "grok", else "grok-2", "grok-3"… */
export function deriveAlias(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base = slugAlias(name);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const end = `-${n}`;
    const alias = `${base.slice(0, MAX - end.length).replace(/-+$/, "")}${end}`;
    if (!used.has(alias)) return alias;
  }
}

/** The command that prints this Mac's chats with their IDs. */
export function listCommand(plowHome: string | null): string {
  const home = plowHome ? `PLOW_HOME=${/^[\w/.-]+$/.test(plowHome) ? plowHome : `'${plowHome.replace(/'/g, `'\\''`)}'`} ` : "";
  return `${home}plow chat list --pretty`;
}

/** "Patrick", "Patrick and Sam", "Ada, Patrick and Sam". */
export function andList(names: string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** What Add agent asks before adding a chat with people in it. */
export function reachesPeople(c: PlowChat): string {
  if (!c.people.length) return "Yoke can't tell who is in this chat. Messages you @ will reach everyone in it.";
  return `This chat includes ${andList(c.people)}. Messages you @ will reach them.`;
}

/** The alias Add agent gives a chat: from its name, or "me" for the chat with just you. */
export function aliasFor(c: PlowChat, taken: Iterable<string>): string {
  return deriveAlias(c.kind === "own_line" ? "me" : c.name, taken);
}

/** One plain sentence for a list with nothing to pick (a `command` is backquoted), saying what to do next; null when there are chats. */
export function listProblem(list: ChatList | { state: "error"; message: string }): string | null {
  switch (list.state) {
    case "ready":
      if (!list.chats.length) return "Your Plow agent isn't in any chats yet: add it to a chat with the agent you want, such as Grok, then click Try again.";
      return list.chats.some((c) => c.kind === "agent") ? null : "None of your Plow chats has another agent in it yet: add one, such as Grok, to a chat with your Plow agent, then click Try again.";
    case "no_plow":
      return "Plow isn't installed on this Mac: install it, run `plow setup` in Terminal, then click Try again.";
    case "signed_out":
      return "Plow isn't signed in on this Mac: run `plow setup` in Terminal, or set Plow home in Settings to your agent's folder, then click Try again.";
    case "error":
      // Its message is the backend's: a backquote there isn't a command to show as code.
      return `Yoke couldn't load your Plow chats (${list.message.replace(/`/g, "'")}): click Try again, or enter a chat ID manually.`;
  }
}

/** The runtimes Add agent can start a cook on, as kitchen's `--backend` names them. */
export type HireBackend = "claude" | "codex";

/** One tile in Add agent's grid: a cook Yoke starts, a Plow chat, Grok through xAI's API, or one not offered yet. */
export interface AgentType {
  key: string;
  label: string;
  /** Initials drawn in a circle, the same as the agent's mark once added: no product logos. */
  glyph: string;
  blurb: string;
  action: { kind: "hire"; backend: HireBackend } | { kind: "plow" } | { kind: "grok" } | { kind: "soon" };
}

export const AGENT_TYPES: AgentType[] = [
  { key: "claude", label: "Claude", glyph: KINDS.claude.mono, blurb: "Works in this project", action: { kind: "hire", backend: "claude" } },
  { key: "codex", label: "Codex", glyph: KINDS.codex.mono, blurb: "Works in this project", action: { kind: "hire", backend: "codex" } },
  { key: "plow", label: "Plow agent", glyph: "Pl", blurb: "From your Plow chats", action: { kind: "plow" } },
  { key: "grok", label: "Grok", glyph: KINDS.grok.mono, blurb: "With your xAI API key", action: { kind: "grok" } },
  { key: "hermes", label: "Hermes", glyph: "He", blurb: "Coming soon", action: { kind: "soon" } },
  { key: "muse", label: "Muse", glyph: "Mu", blurb: "Coming soon", action: { kind: "soon" } },
];

/** The first of "codex-1", "codex-2"… that isn't one of `taken`. */
export function nextCookName(backend: HireBackend, taken: Iterable<string>): string {
  const used = new Set(taken);
  for (let n = 1; ; n++) if (!used.has(`${backend}-${n}`)) return `${backend}-${n}`;
}

/** What `agent_hire` came to: started, or something to fix first (with the command to run, if any). */
export type Hire = { state: "hired" } | { state: "problem"; message: string; command: string | null };
