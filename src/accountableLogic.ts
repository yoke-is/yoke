/** Who is Accountable for a task: always a person, never an agent. The host chooses it on the task
 *  page (kept by Yoke, not bd, so agents can't change it); otherwise it comes from the task's epic,
 *  then from whoever created it when that's a person, then from whoever wrote the chat message the
 *  task was filed from (agents cite it as msg-<id>), then the project's host. */

export interface Member {
  name: string;
  admitted: boolean;
  /** The room role; a room saved before roles has none and counts as a Collaborator. */
  role?: string;
}

/** The host, then each admitted Owner or Collaborator: those who may be Accountable. */
export function accountablePeople(host: string, members: readonly Member[]): string[] {
  const out: string[] = [];
  const add = (name: string) => {
    const n = name.trim();
    if (n && !out.some((p) => p.toLowerCase() === n.toLowerCase())) out.push(n);
  };
  add(host);
  for (const m of members) if (m.admitted && (m.role ?? "collaborator") !== "viewer") add(m.name);
  return out;
}

export type AccountableFrom = "chosen" | "epic" | "creator" | "message" | "host";

interface Task {
  id: string;
  parent?: string | null;
  created_by?: string | null;
  description?: string | null;
}

/** Who sent a chat message, by its id: a person's name, or the host. Null when it isn't a person's. */
export type MessageAuthor = (id: string) => { name: string; host: boolean } | null;

/** The chat messages a task cites (msg-<id> in its description), in order. */
function sourceMessages(t: Task): string[] {
  return [...(t.description ?? "").matchAll(/\bmsg-([0-9A-Za-z]+)/g)].map((m) => m[1]);
}

/** Who is Accountable for `b` and why. `chosen` holds the host's picks by bead id. */
export function accountableFor(
  b: Task,
  byId: ReadonlyMap<string, Task>,
  chosen: Readonly<Record<string, string>>,
  people: readonly string[],
  host: string,
  messageAuthor: MessageAuthor = () => null,
): { name: string; from: AccountableFrom } {
  const person = (n: string | null | undefined) => people.find((p) => p.toLowerCase() === (n ?? "").trim().toLowerCase());
  const seen = new Set<string>();
  const of = (t: Task): { name: string; from: AccountableFrom } => {
    seen.add(t.id);
    const pick = person(chosen[t.id]);
    if (pick) return { name: pick, from: "chosen" };
    const epic = t.parent ? byId.get(t.parent) : undefined;
    if (epic && !seen.has(epic.id)) {
      const up = of(epic);
      // An epic that only falls back to the host leaves the task its own creator or message.
      if (up.from !== "host") return { ...up, from: "epic" };
    }
    const creator = person(t.created_by);
    if (creator) return { name: creator, from: "creator" };
    // The first cited message whose author can be Accountable.
    for (const msg of sourceMessages(t)) {
      const by = messageAuthor(msg);
      const author = by ? (by.host ? host : person(by.name)) : undefined;
      if (author) return { name: author, from: "message" };
    }
    return { name: host, from: "host" };
  };
  return of(b);
}

/** The picker's line for the default, saying where it comes from. */
export function defaultLabel(a: { name: string; from: AccountableFrom }): string {
  const why = a.from === "epic" ? "from the epic" : a.from === "creator" ? "created it" : a.from === "message" ? "asked in chat" : a.from === "host" ? "project owner" : "";
  return why ? `${a.name} (${why})` : a.name;
}
