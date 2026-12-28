// Group mentions: @all reaches everyone in a project, @all-people its people and @all-agents its
// agents. The people are told by the same banner as a mention of their own name; the agents each
// get the message, as when it names them one by one. A name an agent or a person already answers
// to stays theirs, so a group's handle never takes one. A group someone made (a channel for chosen
// people) has a handle too: it tells the people in it, whose apps alone know the group.

import type { Channel } from "./channelsLogic";
import { fullHandle } from "./peopleMentionLogic";
import { mentionKey, type Mentionable } from "./thread";

export type Group = "all" | "people" | "agents";

export interface GroupMention extends Mentionable {
  group: Group;
}

const GROUPS: readonly { handle: string; group: Group; label: string }[] = [
  { handle: "all", group: "all", label: "Everyone here" },
  { handle: "all-people", group: "people", label: "Every person here" },
  { handle: "all-agents", group: "agents", label: "Every agent here" },
];

export const isGroupMention = (m: Mentionable): m is GroupMention => "group" in m;

export const reachesPeople = (g: Group) => g !== "agents";
export const reachesAgents = (g: Group) => g !== "people";

/** The group handles that send a message to every agent in the project. */
export const ALL_AGENTS: readonly string[] = GROUPS.filter((g) => reachesAgents(g.group)).map((g) => g.handle);

/** The group handles in `project`, leaving out any that `taken` (handles that already mean an
 *  agent, a Concierge, a project or a person, in any case) holds. */
export function groupMentions(project: string, taken: Iterable<string>): GroupMention[] {
  const used = new Set(Array.from(taken, (t) => t.toLowerCase()));
  return GROUPS.filter((g) => !used.has(g.handle)).map((g) => ({ ...g, project }));
}

/** The groups made in `project`, each by its name as a handle ("Go to market" is @go-to-market).
 *  A window lists only the groups its person is in, so each of these mentions them. A name in
 *  `taken`, or one an earlier group has, gives none. */
export function madeGroupMentions(project: string, channels: readonly Channel[], taken: Iterable<string>): GroupMention[] {
  const used = new Set(Array.from(taken, mentionKey));
  return channels.flatMap((c) => {
    const handle = fullHandle(c.name).toLowerCase();
    if (!c.people || !handle || used.has(mentionKey(handle))) return [];
    used.add(mentionKey(handle));
    return [{ handle, group: "people" as const, label: `Everyone in ${c.name}`, project }];
  });
}

/** The groups the @ list offers: one reaching people only while there are other people to reach,
 *  and one reaching agents only to someone whose message can go to every agent. */
export function offeredGroups(groups: readonly GroupMention[], { people, agents }: { people: boolean; agents: boolean }): GroupMention[] {
  return groups.filter((g) => (!reachesPeople(g.group) || people) && (!reachesAgents(g.group) || agents));
}
