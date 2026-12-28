/** The projects that moved to their server, which this Mac may keep nothing readable of. The window's
 *  own storage is a plain file, so what it would keep of their words stays in memory instead. */
const moved = new Set<string>();

export const hasMoved = (project: string): boolean => moved.has(project);

/** Take what the app says of its projects, before anything of theirs is saved. A list that doesn't
 *  say leaves a project as it was. True when that changed for one. */
export function noteMoved(projects: readonly { id: string; moved?: boolean }[]): boolean {
  let changed = false;
  for (const p of projects) {
    if (p.moved === undefined || p.moved === null || p.moved === moved.has(p.id)) continue;
    if (p.moved) moved.add(p.id);
    else moved.delete(p.id);
    changed = true;
  }
  return changed;
}

/** Tests only. */
export const resetMoved = () => moved.clear();
