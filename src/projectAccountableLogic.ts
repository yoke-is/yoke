/** Who answers for everything done in a project, agents' actions included: the person named in its
 *  details, else the host. Yoke's core keeps and checks it (`accountable.rs`); this reads what it sends. */

import { arciName, type ArciEntry } from "./arciPeople";
import { spelled } from "./spelledName";

export interface ProjectAccountable {
  name: string;
  /** Their member id, for a member picked by id. */
  id?: string;
  /** False while it is the host by default. */
  chosen: boolean;
}

/** What the host's window reads: who it is, whom the host may name instead, and the change count to send back. */
export interface ProjectAccountableView {
  now: ProjectAccountable;
  choices: ArciEntry[];
  version: number;
  /** After a change: who it was before. */
  before?: ProjectAccountable;
}

/** The project's Accountable person as a host sent it to a guest, or null when it didn't (an older host). */
export function readProjectAccountable(sent: unknown): ProjectAccountable | null {
  if (!sent || typeof sent !== "object") return null;
  const { name, id, chosen } = sent as Record<string, unknown>;
  if (typeof name !== "string" || !name.trim()) return null;
  return { name, ...(typeof id === "string" && id ? { id } : {}), chosen: chosen === true };
}

/** One key per person: a member by id, the host (and picks from before ids) by name. */
export const choiceKey = (c: ArciEntry): string => (typeof c === "string" ? `name:${c.toLowerCase()}` : `id:${c.id}`);

export const currentKey = (now: ProjectAccountable): string => (now.id ? `id:${now.id}` : `name:${now.name.toLowerCase()}`);

/** How the person reads beside "Accountable": the host by default says so. */
export function accountableLine(now: ProjectAccountable): string {
  const name = spelled(now.name);
  return now.chosen ? name : `${name} (project owner, by default)`;
}

/** What a change sends for `choice`: the member's id, or just the name for the host. */
export function changeArgs(choice: ArciEntry): { name: string; member: string | null } {
  return { name: arciName(choice), member: typeof choice === "string" ? null : choice.id };
}
