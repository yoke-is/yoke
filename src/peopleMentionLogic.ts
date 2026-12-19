// The people in a project (the host and the people admitted to its room) as @-mention handles.
// A person answers to their first name ("@Mark") while no one else in the project shares it, and
// always to their whole name joined with hyphens ("@Mark-Smith"). A name an agent, a Concierge or
// a project already answers to stays theirs: mentioning it still reaches that agent.
// Handles come from who is in the project now, on each Mac: when a second Mark joins, "@Mark"
// stops meaning either, and an older message's "@Mark" shows as plain text from then on.

import { authoredMentions, mentionKey, scriptRuns, withoutShared, type Mentionable } from "./thread";

export interface Person {
  /** Their room member id, when they have one. */
  id?: string;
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
 *  vowels ("प्रिया"). A space inside a Chinese or Korean name goes ("李 雷" is @李雷), and a
 *  change of script inside a word becomes "-", where a mention would end. */
function fullHandle(name: string): string {
  const cjk = String.raw`[\p{scx=Han}\p{scx=Hangul}]`;
  return withoutShared(name)
    .trim()
    .replace(new RegExp(String.raw`(?<=${cjk})\s+(?=${cjk})`, "gu"), "")
    .normalize("NFD")
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .normalize("NFC")
    .split(/[^\p{L}\p{M}\p{N}_\u200C\u200D]+/u)
    .map((word) => scriptRuns(word.replace(/^[\p{M}\u200C\u200D]+|[\u200C\u200D]+$/gu, "")))
    .filter(Boolean)
    .join("-");
}

/** Each person's handles, the first one the one to offer: first name, then whole name. `taken`
 *  are the handles that already mean someone else, in any case. */
export function personMentions(project: string, people: readonly Person[], taken: Iterable<string>): PersonMention[] {
  const used = new Set(Array.from(taken, mentionKey));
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
    return Array.from(word).length > 1 ? word : "";
  });
  // Whole names first, so a first name never takes someone else's whole name.
  const claim = (handle: string) => {
    const key = mentionKey(handle);
    if (!handle || used.has(key)) return false;
    used.add(key);
    return true;
  };
  const whole = full.map(claim);
  const short = unique.map((_, i) => {
    const shared = !first[i] || first.some((f, j) => j !== i && mentionKey(f) === mentionKey(first[i]));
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
  const mine = new Set(handles.map(mentionKey));
  return authoredMentions(text, (m) => mine.has(m)).some((m) => mine.has(m));
}

/** How much of `after`, the text right after a mention of `person` by `handle`, finishes their
 *  name as written with spaces: " Ku" after "@Mark" for Mark Ku. 0 when it doesn't, or when
 *  `handle` isn't the first word of their name. */
export function restOfName(after: string, handle: string, person: Person): number {
  const words = person.name.trim().split(/\s+/);
  if (words.length < 2 || mentionKey(fullHandle(words[0])) !== mentionKey(handle)) return 0;
  const rest = words.slice(1).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(String.raw`\s+`);
  return new RegExp(String.raw`^[ \t]+${rest}(?![\p{L}\p{M}\p{N}_])`, "iu").exec(after)?.[0].length ?? 0;
}
