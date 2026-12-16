/** The Accountable person hears when a task becomes blocked or finishes, and so does everyone on
 *  its Informed list. This Mac can only tell its own person, so it tells the host when they are
 *  one of those. */
import { columnOf, type Bead } from "./boardLogic";
import { accountableFor, accountablePeople, type Member } from "./accountableLogic";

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
  const byIdBefore = new Map(before.map((b) => [b.id, b]));
  const byId = new Map(after.map((b) => [b.id, b]));
  const state = (b: Bead, all: Map<string, Bead>) => (b.status === "closed" ? "done" : columnOf(b, all) === "blocked" ? "blocked" : null);
  const out: TaskChange[] = [];
  for (const b of after) {
    if (b.issue_type === "epic") continue;
    const prior = was.get(b.id);
    if (!prior) continue;
    const to = state(b, byId);
    if (!to || state(prior, byIdBefore) === to) continue;
    out.push({ id: b.id, title: b.title, to, key: `${b.id}|${to}|${b.closed_at ?? b.updated_at ?? ""}` });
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
): "accountable" | "informed" | null {
  const h = host.trim().toLowerCase();
  if (!h) return null;
  const people = accountablePeople(host, members);
  if (accountableFor(b, byId, chosen, people, host).name.toLowerCase() === h) return "accountable";
  return (lists[b.id]?.informed ?? []).some((n) => n.trim().toLowerCase() === h) ? "informed" : null;
}

/** What the host is told: "Blocked: Title" / "Done: Title", and why they hear it. */
export function noticeFor(c: TaskChange, why: "accountable" | "informed"): { title: string; body: string } {
  return { title: `${c.to === "blocked" ? "Blocked" : "Done"}: ${c.title}`, body: why === "accountable" ? "You're Accountable for it." : "You're on its Informed list." };
}
