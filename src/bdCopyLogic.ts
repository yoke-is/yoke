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
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** One line for each thing the host should know about the copy, none when all is well. */
export function copyLines(c: BdCopy | null): string[] {
  if (!c) return [];
  const lines: string[] = [];
  if (c.error) lines.push("Yoke couldn't bring this Mac's copy of the tasks up to date with the project server. It tries again every 30 seconds.");
  if (c.put_back.length) {
    const n = c.put_back.length;
    lines.push(`Someone changed ${plural(n, "task or memory", "tasks or memories")} in bd on this Mac. bd only copies the project server here, so Yoke put ${n === 1 ? "it" : "them"} back to what the server says: ${c.put_back.join(", ")}.`);
  }
  if (c.only_in_bd.length) {
    const n = c.only_in_bd.length;
    lines.push(`${plural(n, "task or memory is", "tasks or memories are")} in bd on this Mac but not on the project server, so no one else sees ${n === 1 ? "it" : "them"}: ${c.only_in_bd.join(", ")}.`);
  }
  if (c.comments_only_in_bd.length)
    lines.push(`Comments on ${plural(c.comments_only_in_bd.length, "task", "tasks")} are only in bd on this Mac: ${c.comments_only_in_bd.join(", ")}.`);
  if (c.status_bd_lacks.length)
    lines.push(`bd has no word for the server's status of ${plural(c.status_bd_lacks.length, "task", "tasks")}, so it shows what it had: ${c.status_bd_lacks.map(([id, s]) => `${id} (${s})`).join(", ")}.`);
  if (c.not_taken.length)
    lines.push(`bd didn't take the server's version of ${plural(c.not_taken.length, "task", "tasks")}: ${c.not_taken.join(", ")}.`);
  return lines;
}
