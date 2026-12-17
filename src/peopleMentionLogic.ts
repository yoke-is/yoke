// The people in a project (the host and the people admitted to its room) as @-mention handles.
// A person answers to their first name ("@Mark") while no one else in the project shares it, and
// always to their whole name joined with hyphens ("@Mark-Smith"). A name an agent, a Concierge or
// a project already answers to stays theirs: mentioning it still reaches that agent.
// Handles come from who is in the project now, on each Mac: when a second Mark joins, "@Mark"
// stops meaning either, and an older message's "@Mark" shows as plain text from then on.

import { authoredMentions, type Mentionable } from "./thread";

export interface Person {
  name: string;
  photo?: string | null;
  /** The person at this Mac. */
  self?: boolean;
}

export interface PersonMention extends Mentionable {
  person: Person;
}

export const isPersonMention = (m: Mentionable): m is PersonMention => "person" in m;

/** A handle's characters are those a mention can hold (see `MENTION` in thread.ts): accents go. */
function fullHandle(name: string): string {
  return name.trim().normalize("NFD").replace(/\p{M}+/gu, "").replace(/[^A-Za-z0-9_]+/g, "-").replace(/^-+|-+$/g, "");
}

/** Each person's handles, the first one the one to offer: first name, then whole name. `taken`
 *  are the handles that already mean someone else, in any case. */
export function personMentions(project: string, people: readonly Person[], taken: Iterable<string>): PersonMention[] {
  const used = new Set(Array.from(taken, (t) => t.toLowerCase()));
  const unique: Person[] = [];
  for (const p of people) {
    const key = p.name.trim().toLowerCase();
    if (!key) continue;
    const same = unique.findIndex((u) => u.name.trim().toLowerCase() === key);
    if (same < 0) unique.push(p);
    else if (p.self) unique[same] = { ...unique[same], self: true };
  }
  const full = unique.map((p) => fullHandle(p.name));
  // The first word as written, so "O'Brien" is "@O-Brien" and not "@O"; a one-letter one is no handle.
  const first = unique.map((p) => {
    const word = fullHandle(p.name.trim().split(/\s+/)[0]);
    return word.length > 1 ? word : "";
  });
  const out: PersonMention[] = [];
  unique.forEach((person, i) => {
    const shared = !first[i] || first.some((f, j) => j !== i && f.toLowerCase() === first[i].toLowerCase());
    for (const handle of shared ? [full[i]] : [first[i], full[i]]) {
      const key = handle.toLowerCase();
      if (!handle || used.has(key)) continue;
      used.add(key);
      out.push({ handle, project, label: person.name.trim(), person });
    }
  });
  return out;
}

/** Whether `text` @-mentions one of `handles` outside code and quotes. */
export function mentionsAny(text: string, handles: readonly string[]): boolean {
  if (!handles.length) return false;
  const mine = new Set(handles.map((h) => h.toLowerCase()));
  return authoredMentions(text).some((m) => mine.has(m));
}
