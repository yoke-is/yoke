/** The Accountable person hears when a task becomes blocked or finishes, and so does everyone on
 *  its Informed list. This Mac tells its own person, the host. Each guest is told by their own
 *  Yoke, to which the host's app sends the changes that concern them. */
import { columnOf, openBlockers, type Bead } from "./boardLogic";
import { accountableFor, accountablePeople, type AccountableIdentity, type Member, type MemberNames, type MessageAuthor } from "./accountableLogic";
import { arciName, arciPerson, resolveArci, type ArciEntry } from "./arciPeople";

export interface TaskChange {
  id: string;
  title: string;
  to: "blocked" | "done";
  /** Tells one change from another: a list read late carries the change's own time again. */
  key: string;
}

export interface ArciLists {
  consulted?: ArciEntry[];
  informed?: ArciEntry[];
}

/** Whether `b` is done, blocked (as the Board shows it, among `all`) or neither. */
export function taskState(b: Bead, all: Map<string, Bead>): TaskChange["to"] | null {
  return b.status === "closed" ? "done" : columnOf(b, all) === "blocked" ? "blocked" : null;
}

/** Tasks (not epics) that are blocked or done in `after` and weren't in `before`. */
export function changesBetween(before: readonly Bead[], after: readonly Bead[]): TaskChange[] {
  const was = new Map(before.map((b) => [b.id, b]));
  const byId = new Map(after.map((b) => [b.id, b]));
  const out: TaskChange[] = [];
  for (const b of after) {
    if (b.issue_type === "epic") continue;
    const prior = was.get(b.id);
    if (!prior) continue;
    const to = taskState(b, byId);
    if (!to || taskState(prior, was) === to) continue;
    // A blocker reopened later changes its own time, not this task's: each blocker's time is in
    // the key, so blocked again counts as new while a late read of the same block doesn't.
    const blockers = to === "blocked" ? openBlockers(b, byId).map((id) => `${id}@${byId.get(id)?.updated_at ?? ""}`).sort().join(",") : "";
    out.push({ id: b.id, title: b.title, to, key: `${to}|${b.closed_at ?? b.updated_at ?? ""}|${blockers}` });
  }
  return out;
}

/** Why the host hears about `b`: they're its Accountable person, or on its Informed list; null if neither. */
export function hostHears(
  b: Bead,
  byId: ReadonlyMap<string, Bead>,
  chosen: Readonly<Record<string, ArciEntry>>,
  lists: Readonly<Record<string, ArciLists>>,
  host: string,
  members: readonly Member[],
  messageAuthor?: MessageAuthor,
  identity?: AccountableIdentity,
): "accountable" | "informed" | null {
  const h = host.trim().toLowerCase();
  if (!h) return null;
  const people = accountablePeople(host, members);
  // The same Accountable the task page shows, the chat message the task came from included.
  const picked = accountableFor(b, byId, chosen, people, host, messageAuthor, identity);
  if (picked.id ? picked.id === identity?.hostId : picked.name.toLowerCase() === h) return "accountable";
  const me = arciPerson(host, identity?.hostId);
  const audience = [me, ...members.filter((m) => m.admitted).map((m) => arciPerson(m.name, m.id))];
  return (lists[b.id]?.informed ?? []).some((entry) => resolveArci(entry, audience, identity?.priorNames, me) === me) ? "informed" : null;
}

/** Why someone is told of a task's change (`Why` in src-tauri/src/task_changes.rs): "asked" is a
 *  guest whose chat message a comment on the task cites, their ask added to it. */
export type TellWhy = "accountable" | "informed" | "asked";

const BECAUSE: Record<TellWhy, string> = {
  accountable: "You're Accountable for it.",
  informed: "You're on its Informed list.",
  asked: "You asked for it.",
};

/** What the host is told of one read's changes: "Done: Title" and why they hear it, or for several
 *  "3 tasks changed" and each one on a line. */
export function noticeFor(told: readonly { change: Pick<TaskChange, "title" | "to">; why: TellWhy }[]): { title: string; body: string } | null {
  const line = (c: Pick<TaskChange, "title" | "to">) => `${c.to === "blocked" ? "Blocked" : "Done"}: ${c.title}`;
  if (!told.length) return null;
  if (told.length === 1) {
    const { change, why } = told[0];
    return { title: line(change), body: BECAUSE[why] };
  }
  return { title: `${told.length} tasks changed`, body: told.map((t) => line(t.change)).join("; ") };
}

/** Under Informed, who is really told when the task is blocked or done: the host here, `guests`,
 *  those let into the project, in their own Yoke, and `agents`, the project's agents other than
 *  its Concierge (each by its handle and its display name), by a line from Yoke, under the name the
 *  list has. Anyone else (someone who has left, the Concierge, or an agent no longer in the
 *  project) is named as not told; while the agents aren't known yet (`agents` null), no one but a
 *  person is named either way. */
export function informedNote(host: ArciEntry, guests: readonly ArciEntry[], accountable: ArciEntry, informed: readonly ArciEntry[], priorNames?: MemberNames, agents: readonly string[] | null = []): string | null {
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const audience = [host, ...guests];
  const recipients = [accountable, ...informed].map((entry) => ({ entry, person: resolveArci(entry, audience, priorNames, host) }));
  const hostTold = !!arciName(host).trim() && recipients.some(({ person }) => person === host);
  const told: string[] = [];
  const others: string[] = [];
  for (const { entry, person } of recipients) {
    const name = arciName(entry).trim();
    if (person || !name || [...told, ...others].some((o) => same(o, name))) continue;
    // Agents are kept by name; a member's pick is kept by id even when they share an agent's name.
    const listed = typeof entry === "string" && entry !== accountable;
    if (listed && !agents) continue;
    if (listed && agents!.some((a) => same(a, name))) told.push(name);
    else others.push(name);
  }
  const named = (ns: readonly string[]) => ns.length > 2 ? `${ns.slice(0, -1).join(", ")} and ${ns.at(-1)}` : ns.join(" and ");
  const parts = [
    hostTold ? "You're told here when it's blocked or done." : null,
    told.length ? `Yoke tells ${named(told)} in chat when it's blocked or done.` : null,
    others.length ? `${named(others)} ${others.length === 1 ? "isn't" : "aren't"} told.` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" ") : null;
}
