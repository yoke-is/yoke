/** The projects that moved to their server, which this Mac may keep nothing readable of. The window's
 *  own storage is a plain file, so what it would keep of their words stays in memory instead. */
const moved = new Set<string>();

export const hasMoved = (project: string): boolean => moved.has(project);

/** Take what the app says of its projects, before anything of theirs is saved. A list that doesn't
 *  say leaves a project as it was. True when one is now known to have moved. */
export function noteMoved(projects: readonly { id: string; moved?: boolean }[]): boolean {
  let more = false;
  for (const p of projects) {
    if (p.moved === true && !moved.has(p.id)) {
      moved.add(p.id);
      more = true;
    } else if (p.moved === false) moved.delete(p.id);
  }
  return more;
}

/** Tests only. */
export const resetMoved = () => moved.clear();
