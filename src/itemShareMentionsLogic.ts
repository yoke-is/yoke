// Who a shared item's @-names are, for its page to draw as the app does: each agent with the mark
// of what runs it, each person with their photo. The Mac keeps only the names the item mentions.

import { kindOf } from "./agentLogic";

/** One name the project answers to: an agent (`agent` is its kind's key, "" when unknown) or a
 *  person (`photo` when they have one). */
export interface ShareMention {
  name: string;
  agent?: string;
  photo?: string;
}

/** Agents' names first (each one's runtime name and the name shown for it), then people's
 *  handles, which already leave out names an agent goes by. */
export function shareMentionTable(
  agents: readonly { names: readonly string[]; backend?: string | null }[],
  people: readonly { handle: string; photo?: string | null }[],
): ShareMention[] {
  const table: ShareMention[] = [];
  const seen = new Set<string>();
  const add = (m: ShareMention) => {
    const key = m.name.toLowerCase();
    if (!m.name || seen.has(key)) return;
    seen.add(key);
    table.push(m);
  };
  for (const a of agents) {
    const kind = kindOf(a.backend)?.key ?? "";
    // The shared page has no mark for Hermes, and a name sent with a kind it lacks is left out.
    const agent = kind === "hermes" ? "" : kind;
    for (const name of a.names) add({ name, agent });
  }
  for (const p of people) add(p.photo ? { name: p.handle, photo: p.photo } : { name: p.handle });
  return table;
}
