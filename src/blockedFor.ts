/** For each project, when each of its blocked tasks' current block began (ms), as the host's Mac
 *  saw it: null when it began unseen. The Inbox and the open task both read it here. */
const starts = new Map<string, Record<string, number | null>>();

/** Take the starts that came with a task list; an answer without them (a joined project's) has none. */
export function noteBlockStarts(project: string, answer: unknown) {
  const s = (answer as { blocked_since?: Record<string, number | null> } | null)?.blocked_since;
  if (s) starts.set(project, s);
  else starts.delete(project);
}

/** "Blocked for 3 h", or that the start isn't known; null when nothing says the task is blocked. */
export function blockedFor(project: string, id: string, now = Date.now()): string | null {
  const since = starts.get(project)?.[id];
  if (since === undefined) return null;
  if (since === null) return "Blocked, start time not known";
  const m = Math.floor((now - since) / 60_000);
  if (m < 1) return "Blocked for under a minute";
  if (m < 60) return `Blocked for ${m} min`;
  return m < 48 * 60 ? `Blocked for ${Math.floor(m / 60)} h` : `Blocked for ${Math.floor(m / 1440)} d`;
}
