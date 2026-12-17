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

/** A handle's characters are those a mention can hold (see `HANDLE` in thread.ts), in any script.
 *  Accents go from Latin letters ("Émile" is @Emile); other scripts keep their marks, which can be
 *  vowels ("प्रिया"). */
function fullHandle(name: string): string {
  return name
    .trim()
    .normalize("NFD")
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}\p{N}_]+/gu, "-")
    .replace(/^[-\p{M}]+|-+$/gu, "");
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
  // The first name up to its first mark ("Jean-Luc" is @Jean). One that leaves a single letter
  // ("O'Brien", "J.R.") gives none: the whole name is the handle then.
  const first = full.map((f) => {
    const word = f.split("-")[0];
    return word.length > 1 ? word : "";
  });
  // Whole names first, so a first name never takes someone else's whole name.
  const claim = (handle: string) => {
    const key = handle.toLowerCase();
    if (!handle || used.has(key)) return false;
    used.add(key);
    return true;
  };
  const whole = full.map(claim);
  const short = unique.map((_, i) => {
    const shared = !first[i] || first.some((f, j) => j !== i && f.toLowerCase() === first[i].toLowerCase());
    return !shared && claim(first[i]);
  });
  const out: PersonMention[] = [];
  unique.forEach((person, i) => {
    const label = person.name.trim();
    if (short[i]) out.push({ handle: first[i], project, label, person });
    if (whole[i]) out.push({ handle: full[i], project, label, person });
  });
  return out;
}

/** Whether `text` @-mentions one of `handles` outside code and quotes. */
export function mentionsAny(text: string, handles: readonly string[]): boolean {
  if (!handles.length) return false;
  const mine = new Set(handles.map((h) => h.toLowerCase()));
  return authoredMentions(text).some((m) => mine.has(m));
}
