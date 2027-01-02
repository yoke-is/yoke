/** The projects this Mac may keep nothing readable of: those that moved to their server, and those the app
 *  can't tell of, as when a project's disk is away. The window's own storage is a plain file, so what it
 *  would keep of their words stays in memory instead. What was saved before is cleared only once a project
 *  is known to have moved: one whose disk is away may never have, and would lose words nobody else has. */
const projects = new Map<string, "moved" | "unsure">();

/** Whether nothing new of `project` may be saved. */
export const hasMoved = (project: string): boolean => projects.has(project);

/** Whether what was saved of it before goes too. */
export const surelyMoved = (project: string): boolean => projects.get(project) === "moved";

export type Listed = { id: string; moved?: boolean | null };

/** Take what the app says of its projects, before anything of theirs is saved: `null` is that it can't
 *  tell. One it says nothing of stays as it was. True when that changed for one. */
export function noteMoved(listed: readonly Listed[]): boolean {
  let changed = false;
  for (const { id, moved } of listed) {
    const was = projects.get(id);
    if (moved === undefined) continue;
    if (moved === false) projects.delete(id);
    else projects.set(id, moved ? "moved" : "unsure");
    changed ||= projects.get(id) !== was;
  }
  return changed;
}

type Entry = { project: string; id: string };

const same = (a: Entry, b: Entry) => a.project === b.project && a.id === b.id;

/** Which of `list` may be in storage, that has `saved` now. */
export const savable = <T extends Entry>(list: readonly T[], saved: readonly T[]): T[] =>
  list.flatMap((e) => (hasMoved(e.project) ? saved.filter((s) => same(s, e) && !surelyMoved(e.project)) : [e]));

/** What was saved, with what this window holds in its place. */
export const withHeld = <T extends Entry>(saved: readonly T[], held: readonly T[]): T[] =>
  [...saved.filter((s) => !held.some((h) => same(h, s))), ...held];

/** Tests only. */
export const resetMoved = () => projects.clear();
