/** Room a project moved from → the room it is in now. */
const homes = new Map<string, string>();

/** The id `project` goes by now. */
export const homeOf = (project: string): string => homes.get(project) ?? project;

/** Every id `project` went by before this one. */
export const movedInto = (project: string): string[] => [...homes].filter(([, to]) => to === project).map(([from]) => from);

export function noteMove(from: string, to: string) {
  for (const id of movedInto(from)) homes.set(id, to);
  homes.set(from, to);
}

/** Forget that a project moved away from `room`; true when one had. */
export const endMove = (room: string): boolean => homes.delete(room);
