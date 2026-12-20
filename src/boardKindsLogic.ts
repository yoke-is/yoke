// Which kinds of card the Board's lanes show: epics, tasks or both.

import { isEpic, needsYou, type Bead } from "./boardLogic";

export type BoardKinds = { epics: boolean; tasks: boolean };

export type BoardKind = keyof BoardKinds;

const BOTH: BoardKinds = { epics: true, tasks: true };

/** A saved choice, or both when there is none or it shows nothing. */
export function readBoardKinds(saved: unknown): BoardKinds {
  if (!saved || typeof saved !== "object") return { ...BOTH };
  const { epics, tasks } = saved as Record<string, unknown>;
  const read = { epics: epics !== false, tasks: tasks !== false };
  return read.epics || read.tasks ? read : { ...BOTH };
}

/** Flips one kind. The last one shown stays: a Board of nothing isn't a choice. */
export function toggleBoardKind(kinds: BoardKinds, kind: BoardKind): BoardKinds {
  const next = { ...kinds, [kind]: !kinds[kind] };
  return next.epics || next.tasks ? next : kinds;
}

/** One waiting on its person shows whatever is ticked: a choice of view never hides what they must do.
 *  An epic red only through a task isn't kept: that task's own card is, and it is what they act on. */
export function keptByKind(b: Bead, kinds: BoardKinds): boolean {
  return needsYou(b) || (isEpic(b) ? kinds.epics : kinds.tasks);
}

/** What a lane says it holds out of sight: "2 epics hidden", "1 task hidden". */
export function hiddenByKindText(hidden: Bead[]): string | null {
  const epics = hidden.filter(isEpic).length;
  const tasks = hidden.length - epics;
  const part = (n: number, one: string) => (n ? `${n} ${one}${n === 1 ? "" : "s"}` : null);
  const parts = [part(epics, "epic"), part(tasks, "task")].filter((p): p is string => p !== null);
  return parts.length ? `${parts.join(" and ")} hidden` : null;
}
