// Which agent an @name in a message names, so every agent's mention draws as the same pill: the
// project's own agents and Concierge, another project's Concierge or agent the mention reaches (a
// Concierge on another Mac, such as AP), and a Plow chat's agent, in whatever case it was typed.

import { agentName, kindOf, type KindKey } from "./agentLogic";
import type { AgentState, Project } from "./logic";
import { isOwnerAgentMention } from "./ownerAgentsLogic";
import { mentionKey, type ChatEvent, type Mentionable } from "./thread";

export interface MentionedAgent {
  /** The project whose agent it is; empty for a Plow chat's agent or an Owner's own. */
  project: string;
  /** Its roster entry, when its project's roster is read; null when it isn't, or for a Plow agent. */
  agent: AgentState | null;
  /** The name the pill shows. */
  name: string;
  /** What runs it, for its icon; null when that isn't known. */
  kind: KindKey | null;
}

export interface MentionWorld {
  projects: readonly Project[];
  /** What the thread can mention in `here`: agents, Concierges, people and groups. */
  known: readonly Mentionable[];
  roster: (project: string) => readonly AgentState[];
  aliases: (project: string) => Record<string, string> | undefined;
  /** The configured Plow chats' aliases. */
  bots: readonly string[];
}

/** The agent `written` (an @name, with its @) names in `here`, or null when it names none: a
 *  person, a group, Yoke's Help, or no one known. Its own roster comes first, by its runtime name
 *  or the name shown for it; a name in another case finds it only when one agent has it. */
export function mentionedAgent(here: Project, written: string, world: MentionWorld): MentionedAgent | null {
  const typed = written.replace(/^@/, "");
  const own = inRoster(here, typed, world);
  if (own) return own;
  const key = mentionKey(typed);
  const hit = world.known.find((k) => mentionKey(k.handle) === key && !("person" in k) && !("group" in k));
  if (hit && isOwnerAgentMention(hit)) return { project: "", agent: null, name: hit.handle, kind: kindOf(hit.owned.runtime)?.key ?? null };
  if (hit?.project) {
    const project = world.projects.find((p) => p.id === hit.project);
    if (!project) return null;
    const cook = "cook" in hit && typeof hit.cook === "string" ? hit.cook : null;
    // Here's own agents are its roster's to name: a name two of them share in another case stays unguessed.
    if (cook && project.id === here.id && world.roster(here.id).length) return null;
    const roster = world.roster(project.id);
    const agent = cook ? roster.find((a) => a.name === cook) : roster.find((a) => a.role === "sous");
    // The pill keeps the handle written (a project's, say), so a copy reaches whom the message did; a
    // name in another case shows as the agent's own.
    const shown = agent ? agentName(project, agent, world.aliases(project.id)) : (cook ?? hit.label);
    const name = mentionKey(shown) === key ? shown : hit.handle;
    return { project: project.id, agent: agent ?? null, name, kind: kindOf(agent?.backend)?.key ?? null };
  }
  // What runs a Plow chat's agent isn't known here, and its alias's words are no evidence of it.
  const bot = world.bots.find((b) => mentionKey(b) === key);
  return bot ? { project: "", agent: null, name: bot, kind: null } : null;
}

function inRoster(p: Project, typed: string, world: MentionWorld): MentionedAgent | null {
  const roster = world.roster(p.id);
  const names = roster.flatMap((a): [string, AgentState][] => [[a.name, a], [agentName(p, a, world.aliases(p.id)), a]]);
  const exact = names.find(([n]) => n === typed);
  if (exact) return { ...found(p, exact[1], world), name: exact[0] };
  const loose = names.filter(([n]) => n.toLowerCase() === typed.toLowerCase());
  if (new Set(loose.map(([, a]) => a.name)).size !== 1) return null;
  return { ...found(p, loose[0][1], world), name: loose[0][0] };
}

function found(p: Project, agent: AgentState, world: MentionWorld): MentionedAgent {
  return { project: p.id, agent, name: agentName(p, agent, world.aliases(p.id)), kind: kindOf(agent.backend)?.key ?? null };
}

/** The agent of `project` that `e` shows there was: one a ticket or a person's message went to, a
 *  report came from, or the roster gained or lost. Who sent a ticket isn't always an agent. */
function agentIn(e: ChatEvent, project: string): string | undefined {
  if (e.type === "sent" || e.type === "steered" || e.type === "interrupted") return e.to === project ? e.cook : undefined;
  if (e.type !== "agent_chat" || !e.activity) return undefined;
  const end = e.activity === "report" ? e.from : e.to;
  return end.project === project ? end.name : undefined;
}

const seen = new WeakMap<readonly ChatEvent[], { length: number; names: Set<string> }>();
/** Every agent `events`, `project`'s thread, shows it has had, those that have left included. */
export function seenAgents(project: string, events: readonly ChatEvent[]): ReadonlySet<string> {
  const held = seen.get(events);
  if (held?.length === events.length) return held.names;
  const names = new Set<string>();
  for (const e of events) {
    const name = agentIn(e, project);
    if (name) names.add(name);
  }
  seen.set(events, { length: events.length, names });
  return names;
}
