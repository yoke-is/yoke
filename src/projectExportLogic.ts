// A copy of a project on the server, for the person who made it to keep before deleting their account:
// one readable JSON file, with people's names where the server has ids.

/** A project that goes with its creator's account, and how many other people are in it. */
export interface LostProject { project: string; name: string | null; people: number }

type Fields = Record<string, any>;
export interface LogEvent { seq: number; at: number; by: string; agent?: string; kind: string; ref: string; data: Fields }
export interface ProjectRead { tasks: Fields[]; channels: { id: string; name: string; people: string[] | null }[]; members: { id: string; name: string; role: string; admitted: boolean }[]; memories: { key: string; seq: number; text: string }[]; events: LogEvent[] }

export const projectName = (p: LostProject) => p.name || "Unnamed project";

/** What happens to `p`, for the list in Delete account. */
export const loses = (p: LostProject) =>
  p.people === 0 ? "Only you are in it" : p.people === 1 ? "1 other person loses it" : `${p.people} other people lose it`;

/** The box a person ticks before the account goes. */
export function agreement(lost: readonly LostProject[]): string {
  const what = lost.length === 0 ? "" : lost.length === 1 ? ", erases this project for everyone in it" : `, erases these ${lost.length} projects for everyone in them`;
  return `I understand this deletes my account for good${what}${what && ","} and can't be undone.`;
}

export const exportFile = (p: LostProject, now: Date) => `${projectName(p)} ${now.toISOString().slice(0, 10)}`;

export function buildExport(p: LostProject, read: ProjectRead, now: Date): string {
  // The server names someone with no name by their email address; the copy is passed on, so it
  // never does. Each such person gets a number instead, the same wherever they appear, given in the
  // order the copy first names them.
  const nameless = new Map<string, number>();
  const shown = (name: string) => {
    const address = name.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/.test(address)) return name;
    if (!nameless.has(address)) nameless.set(address, nameless.size + 1);
    return `Someone with no name (${nameless.get(address)})`;
  };
  const names = new Map<string, string>();
  // Someone who left is named by the line that says they joined.
  for (const e of read.events) if (e.kind === "member" && e.data.name) names.set(e.ref, e.data.name);
  for (const m of read.members) names.set(m.id, m.name || m.id);
  const name = (id: string) => shown(names.get(id) ?? id);
  const when = (at: number) => new Date(at).toISOString();
  const who = (e: LogEvent) => ({ by: name(e.by), ...(e.agent && { agent: e.agent }), at: when(e.at) });
  const of = (kind: string, ref: string) => read.events.filter((e) => e.kind === kind && e.ref === ref);
  const bySeq = new Map(read.events.map((e) => [e.seq, e]));
  const states = new Map(read.events.filter((e) => e.kind === "request").map((e) => [e.data.id as string, e.data.state as string]));
  const message = (e: LogEvent) => {
    const { id, text, re, to } = e.data;
    return { id, ...who(e), text, ...(re && { reply_to: re }), ...(to && { to: { agent: to.agent, of: name(to.member) }, request: states.get(id) ?? "waiting" }) };
  };
  return JSON.stringify({
    project: projectName(p),
    saved_at: now.toISOString(),
    people: read.members.filter((m) => m.admitted).map((m) => ({ name: name(m.id), role: m.role })),
    tasks: read.tasks.map(({ seq: _, ...t }) => ({
      ...t,
      ...(t.created_by && { created_by: name(t.created_by) }),
      ...(t.assignee && { assignee: shown(t.assignee) }),
      comments: of("comment", t.id).map((e) => e.data.imported
        ? { by: e.data.author == null ? null : shown(e.data.author), at: e.data.created_at ?? null, text: e.data.text }
        : { ...who(e), text: e.data.text }),
    })),
    channels: read.channels.map((c) => ({ name: c.name, only_for: c.people && c.people.map(name), messages: of("message", c.id).map(message) })),
    // A memory's seq is that of the event that last saved it, which names who did.
    memories: read.memories.map((m) => {
      const saved = bySeq.get(m.seq);
      return { key: m.key, text: m.text, ...(saved && who(saved)) };
    }),
  }, null, 2);
}
