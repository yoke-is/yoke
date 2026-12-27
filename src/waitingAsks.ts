// Whom this window already asked its person about: each one waiting to join is asked about once, until
// they are answered. Someone who only leaves and comes back is not news; someone let in or removed
// who waits again is.

/** Told of in a banner, or put away with Not now, by project and member. */
export const told = new Set<string>();
export const putAway = new Set<string>();
/** Removed from here, until a list of the project's people comes without them. */
const removed = new Set<string>();
/** Waiting after a removal, when last listed. */
const returned = new Set<string>();

export const askKey = (project: string, member: string) => JSON.stringify([project, member]);

/** Runs `go`, this person's removal of `member`: once it holds, they are asked about if they wait again. */
export async function removing<T>(project: string, member: string, go: () => Promise<T>): Promise<T> {
  const key = askKey(project, member);
  // Marked first: the list without them can come before the answer does.
  removed.add(key);
  try {
    return await go();
  } catch (e) {
    removed.delete(key);
    throw e;
  }
}

/** Forgets who was answered, by `people`, everyone now in `project` or waiting to be: whoever was let
 *  in or removed, from here or another device. A removal elsewhere shows once they wait again: they
 *  are `returning` and weren't before. Someone who already was looks the same after another one, so they
 *  stay put away. */
export function forgetAnswered(project: string, people: readonly { id: string; admitted: boolean; returning?: boolean }[]) {
  const waiting = new Set(people.filter((m) => !m.admitted).map((m) => askKey(project, m.id)));
  const answered = people.filter((m) => m.admitted).map((m) => askKey(project, m.id));
  for (const k of removed) if ((JSON.parse(k) as string[])[0] === project && !waiting.has(k)) answered.push(k);
  for (const m of people) {
    const k = askKey(project, m.id);
    if (m.admitted || !m.returning) returned.delete(k);
    else if (!returned.has(k)) {
      returned.add(k);
      answered.push(k);
    }
  }
  for (const k of answered) for (const kept of [told, putAway, removed]) kept.delete(k);
}

/** `project` stopped being shared: whoever waits once it is shared again is asked about. */
export function forgetProject(project: string) {
  for (const kept of [told, putAway, removed, returned]) {
    for (const k of kept) if ((JSON.parse(k) as string[])[0] === project) kept.delete(k);
  }
}
