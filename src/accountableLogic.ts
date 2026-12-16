/** Who is Accountable for a task: always a person, never an agent. The host chooses it on the task
 *  page (kept by Yoke, not bd, so agents can't change it); otherwise it comes from the task's epic,
 *  then from whoever created it when that's a person, then from whoever wrote the chat message the
 *  task was filed from (agents cite it as msg-<id>), then the project's host. */

export interface Member {
  id?: string;
  name: string;
  admitted: boolean;
  /** The room role; a room saved before roles has none and counts as a Collaborator. */
  role?: string;
}

export type MemberNames = Readonly<Record<string, readonly string[]>>;

export interface AccountableIdentity {
  members: readonly Member[];
  priorNames?: MemberNames;
  hostId?: string | null;
}

function nameKey(name: string | null | undefined): string {
  return (name ?? "").trim().toLowerCase();
}

/** Resolve a current member. A name from an older record must identify exactly one person. */
export function memberForIdentity(members: readonly Member[], name: string | null | undefined, id?: string, priorNames: MemberNames = {}): Member | undefined {
  if (id) return members.find((m) => m.admitted && m.id === id);
  const key = nameKey(name);
  if (!key) return undefined;
  const admitted = members.filter((m) => m.admitted);
  // A name means whoever has it now; an earlier name only while no one has it and one person had it.
  const now = admitted.filter((m) => nameKey(m.name) === key);
  if (now.length) return now.length === 1 ? now[0] : undefined;
  const had = Object.entries(priorNames).filter(([, names]) => names.some((n) => nameKey(n) === key)).map(([id]) => id);
  return had.length === 1 ? admitted.find((m) => m.id === had[0]) : undefined;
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
export type MessageAuthor = (id: string) => { name: string; host: boolean; id?: string } | null;

type AccountablePerson = { name: string; from: AccountableFrom; id?: string };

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
  identity?: AccountableIdentity,
): AccountablePerson {
  const owner = { name: host, ...(identity?.hostId ? { id: identity.hostId } : {}) };
  const person = (name: string | null | undefined, id?: string) => {
    if (id ? id === identity?.hostId : nameKey(name) && nameKey(name) === nameKey(host)) return owner;
    if (identity) {
      // A Viewer is never Accountable, so a name is matched among those who may be.
      const eligible = identity.members.filter((m) => m.role !== "viewer");
      const member = memberForIdentity(eligible, name, id, identity.priorNames);
      if (!member) return undefined;
      return { name: member.name, ...(member.id ? { id: member.id } : {}) };
    }
    if (id) return undefined;
    const display = people.find((p) => nameKey(p) === nameKey(name));
    return display ? { name: display } : undefined;
  };
  const seen = new Set<string>();
  const of = (t: Task): AccountablePerson => {
    seen.add(t.id);
    const pick = person(chosen[t.id]);
    if (pick) return { ...pick, from: "chosen" };
    // A pick of a current name that can't say whom it means (two have it, now or before) still stands.
    const shared = identity?.members.find((m) => m.admitted && m.role !== "viewer" && nameKey(chosen[t.id]) && nameKey(m.name) === nameKey(chosen[t.id]));
    if (shared) return { name: shared.name, from: "chosen" };
    const epic = t.parent ? byId.get(t.parent) : undefined;
    if (epic && !seen.has(epic.id)) {
      const up = of(epic);
      // An epic that only falls back to the host leaves the task its own creator or message.
      if (up.from !== "host") return { ...up, from: "epic" };
    }
    // bd records the creator by name (its --actor), never by sign-in id.
    const creator = person(t.created_by);
    if (creator) return { ...creator, from: "creator" };
    // The first cited message whose author can be Accountable.
    for (const msg of sourceMessages(t)) {
      const by = messageAuthor(msg);
      const author = by ? (by.host ? owner : person(by.name, by.id)) : undefined;
      if (author) return { ...author, from: "message" };
    }
    return { ...owner, from: "host" };
  };
  return of(b);
}

/** The picker's line for the default, saying where it comes from. */
export function defaultLabel(a: { name: string; from: AccountableFrom }): string {
  const why = a.from === "epic" ? "from the epic" : a.from === "creator" ? "created it" : a.from === "message" ? "asked in chat" : a.from === "host" ? "project owner" : "";
  return why ? `${a.name} (${why})` : a.name;
}

const FROM: readonly AccountableFrom[] = ["chosen", "epic", "creator", "message", "host"];

/** The defaults a host's Mac sent with its tasks, for those whose default turned on a cited chat
 *  message, by task id. One in a shape this board doesn't know is left out. */
export function sentDefaults(sent: unknown): Record<string, { name: string; from: AccountableFrom }> {
  if (!sent || typeof sent !== "object" || Array.isArray(sent)) return {};
  return Object.fromEntries(Object.entries(sent).flatMap(([id, d]) => {
    const { name, from } = (d ?? {}) as { name?: unknown; from?: unknown };
    return typeof name === "string" && name.trim() && FROM.includes(from as AccountableFrom) ? [[id, { name, from: from as AccountableFrom }]] : [];
  }));
}
