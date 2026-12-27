import { spelled } from "./spelledName";

/** Who can be Responsible for a task: the host and everyone let into the project's room, then the
 *  project's agents. While the host is the only person, the picker offers to invite people instead. */
export function assigneeChoices(
  host: string,
  members: readonly { name: string; admitted: boolean }[],
  current: string | null | undefined,
  canInvite: boolean,
  roster: readonly string[] = [],
): { people: string[]; agents: string[]; others: string[]; invite: boolean } {
  const people: string[] = [];
  const agents: string[] = [];
  const others: string[] = [];
  const taken = (n: string) => [...people, ...agents, ...others].some((p) => p.toLowerCase() === n.toLowerCase());
  const add = (to: string[], name: string | null | undefined) => {
    const n = name?.trim() ?? "";
    if (n && !taken(n)) to.push(n);
  };
  add(people, spelled(host));
  for (const m of members) if (m.admitted) add(people, spelled(m.name));
  const persons = people.length;
  for (const a of roster) add(agents, a);
  // bd may name someone else (an agent no longer running, or a person set by hand): shown as it is,
  // apart from the people once there are agents to tell them from.
  add(agents.length ? others : people, spelled(current ?? ""));
  return { people, agents, others, invite: canInvite && persons <= 1 };
}
