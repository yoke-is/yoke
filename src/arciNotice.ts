/** The Accountable person hears when a task becomes blocked or finishes, and so does everyone on
 *  its Informed list. This Mac tells its own person, the host. Each guest is told by their own
 *  Yoke, to which the host's app sends the changes that concern them. */
import { columnOf, openBlockers, type Bead } from "./boardLogic";
import { accountableFor, accountablePeople, type Member, type MessageAuthor } from "./accountableLogic";

export interface TaskChange {
  id: string;
  title: string;
  to: "blocked" | "done";
  /** Tells one change from another: a list read late carries the change's own time again. */
  key: string;
}

export interface ArciLists {
  consulted?: string[];
  informed?: string[];
}

/** Tasks (not epics) that are blocked or done in `after` and weren't in `before`. */
export function changesBetween(before: readonly Bead[], after: readonly Bead[]): TaskChange[] {
  const was = new Map(before.map((b) => [b.id, b]));
  const byId = new Map(after.map((b) => [b.id, b]));
  const state = (b: Bead, all: Map<string, Bead>) => (b.status === "closed" ? "done" : columnOf(b, all) === "blocked" ? "blocked" : null);
  const out: TaskChange[] = [];
  for (const b of after) {
    if (b.issue_type === "epic") continue;
    const prior = was.get(b.id);
    if (!prior) continue;
    const to = state(b, byId);
    if (!to || state(prior, was) === to) continue;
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
  chosen: Readonly<Record<string, string>>,
  lists: Readonly<Record<string, ArciLists>>,
  host: string,
  members: readonly Member[],
  messageAuthor?: MessageAuthor,
): "accountable" | "informed" | null {
  const h = host.trim().toLowerCase();
  if (!h) return null;
  const people = accountablePeople(host, members);
  // The same Accountable the task page shows, the chat message the task came from included.
  if (accountableFor(b, byId, chosen, people, host, messageAuthor).name.toLowerCase() === h) return "accountable";
  return (lists[b.id]?.informed ?? []).some((n) => n.trim().toLowerCase() === h) ? "informed" : null;
}

/** What the host is told of one read's changes: "Done: Title" and why they hear it, or for several
 *  "3 tasks changed" and each one on a line. */
export function noticeFor(told: readonly { change: Pick<TaskChange, "title" | "to">; why: "accountable" | "informed" }[]): { title: string; body: string } | null {
  const line = (c: Pick<TaskChange, "title" | "to">) => `${c.to === "blocked" ? "Blocked" : "Done"}: ${c.title}`;
  if (!told.length) return null;
  if (told.length === 1) {
    const { change, why } = told[0];
    return { title: line(change), body: why === "accountable" ? "You're Accountable for it." : "You're on its Informed list." };
  }
  return { title: `${told.length} tasks changed`, body: told.map((t) => line(t.change)).join("; ") };
}

/** Under Informed, who is really told when the task is blocked or done: the host here, and `guests`,
 *  those let into the project, in their own Yoke. Anyone else who should be (an agent, or someone
 *  who has left) is named as not told yet. */
export function informedNote(host: string, guests: readonly string[], accountable: string, informed: readonly string[]): string | null {
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const hostTold = !!host.trim() && (same(accountable, host) || informed.some((n) => same(n, host)));
  const others: string[] = [];
  for (const n of [accountable, ...informed]) if (n.trim() && ![host, ...guests, ...others].some((o) => same(o, n))) others.push(n.trim());
  const named = others.length > 2 ? `${others.slice(0, -1).join(", ")} and ${others.at(-1)}` : others.join(" and ");
  const parts = [
    hostTold ? "You're told here when it's blocked or done." : null,
    others.length ? `${named} ${others.length === 1 ? "isn't" : "aren't"} told yet: Yoke tells only the project's people for now.` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" ") : null;
}
