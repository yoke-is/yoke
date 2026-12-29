// What the Board says about this Mac's bd copy of a project that moved to its project server.

/** Where the copy stands, as `bd_mirror_now` gives it. */
export interface BdCopy {
  seq: number;
  matched?: number;
  error?: string;
  put_back: string[];
  only_in_bd: string[];
  comments_only_in_bd: string[];
  status_bd_lacks: [string, string][];
  not_taken: string[];
  /** Said instead of the rest: why Yoke can't tell whether bd here is a copy, or that a move shut it. */
  unread?: string;
}

/** A task or memory the note names. bd's lists mix the two where `either` is set. */
export interface CopyRef { id: string; either?: true }
export type CopyPart = string | CopyRef;

/** What to draw `ref` as, from what this Mac has read: "unknown" when that names neither, or both. */
export function refKind(ref: CopyRef, isTask: boolean, isMemory: boolean): "task" | "memory" | "unknown" {
  const memory = !!ref.either && isMemory;
  return isTask === memory ? "unknown" : memory ? "memory" : "task";
}

/** Which answers to "where does the copy stand" are still good. One asked for before the host's
 *  Got it was saved may list again what it cleared. */
export function copyAnswers() {
  const saved = new Map<string, number>();
  const count = (project: string) => saved.get(project) ?? 0;
  return {
    /** Call as the question goes out; what it returns says whether the answer is still good. */
    asked(project: string): () => boolean {
      const then = count(project);
      return () => count(project) === then;
    },
    /** Got it: earlier questions go stale once `save` succeeds, and not at all if it fails. */
    async seen<T>(project: string, save: Promise<T>): Promise<T> {
      const copy = await save;
      saved.set(project, count(project) + 1);
      return copy;
    },
  };
}

const listed = (refs: CopyPart[][]): CopyPart[] => refs.flatMap((r, i) => (i ? [", ", ...r] : r));
const tasks = (ids: string[]) => listed(ids.map((id) => [{ id }]));
const either = (ids: string[]) => listed(ids.map((id) => [{ id, either: true }]));
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** One line for each thing the host should know about the copy, none when all is well. */
export function copyLines(c: BdCopy | null): CopyPart[][] {
  if (!c) return [];
  if (c.unread) return [[c.unread]];
  const lines: CopyPart[][] = [];
  if (c.error) lines.push(["Yoke couldn't bring this Mac's copy of the tasks up to date with the project server."]);
  if (c.put_back.length) {
    const n = c.put_back.length;
    lines.push([`${plural(n, "task or memory", "tasks or memories")} in bd on this Mac didn't match the project server. bd only copies the server here, so Yoke put ${n === 1 ? "it" : "them"} back to what the server says: `, ...either(c.put_back), "."]);
  }
  if (c.only_in_bd.length) {
    const n = c.only_in_bd.length;
    lines.push([`${plural(n, "task or memory is", "tasks or memories are")} in bd on this Mac but not on the project server, so no one else sees ${n === 1 ? "it" : "them"}: `, ...either(c.only_in_bd), "."]);
  }
  if (c.comments_only_in_bd.length)
    lines.push([`Comments on ${plural(c.comments_only_in_bd.length, "task", "tasks")} are only in bd on this Mac: `, ...tasks(c.comments_only_in_bd), "."]);
  if (c.status_bd_lacks.length)
    lines.push([`bd has no word for the server's status of ${plural(c.status_bd_lacks.length, "task", "tasks")}, so it shows what it had: `, ...listed(c.status_bd_lacks.map(([id, s]) => [{ id }, ` (${s})`])), "."]);
  if (c.not_taken.length)
    lines.push([`bd didn't take the server's version of ${plural(c.not_taken.length, "task", "tasks")}: `, ...tasks(c.not_taken), "."]);
  return lines;
}
