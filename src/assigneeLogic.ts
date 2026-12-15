/** Who a task can be assigned to: the host and everyone let into the project's room. While the host
 *  is the only person, the picker offers to invite people instead. */
export function assigneeChoices(
  host: string,
  members: readonly { name: string; admitted: boolean }[],
  current: string | null | undefined,
  canInvite: boolean,
): { people: string[]; invite: boolean } {
  const people: string[] = [];
  const add = (name: string | null | undefined) => {
    const n = name?.trim() ?? "";
    if (n && !people.some((p) => p.toLowerCase() === n.toLowerCase())) people.push(n);
  };
  add(host);
  for (const m of members) if (m.admitted) add(m.name);
  const persons = people.length;
  // bd may name someone else (an agent, or a person set by hand): shown as it is.
  add(current);
  return { people, invite: canInvite && persons <= 1 };
}
