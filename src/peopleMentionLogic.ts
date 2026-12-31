// The people in a project (the host and the people admitted to its room) as @-mention handles.
// A person answers to their first name ("@Mark") while no one else in the project shares it, and
// always to their whole name joined with hyphens ("@Mark-Smith"), with a number after it for each
// further person of that whole name ("@Mark-Smith-2"). A name an agent, a Concierge or
// a project already answers to stays theirs: mentioning it still reaches that agent.
// Handles come from who is in the project now, on each Mac: when a second Mark joins, "@Mark"
// stops meaning either, and an older message's "@Mark" shows as plain text from then on.

import { authoredMentions, mentionKey, scriptRuns, withoutShared, type Author, type Mentionable } from "./thread";

/** What a person without a name is called; it names no one, so it is never offered. */
export const NO_NAME = "Someone with no name";

export interface Person {
  /** Their room member id, when they have one. */
  id?: string;
  name: string;
  photo?: string | null;
  /** The person at this Mac. */
  self?: boolean;
  /** Whose project it is. */
  host?: boolean;
}

export interface PersonMention extends Mentionable {
  person: Person;
}

export const isPersonMention = (m: Mentionable): m is PersonMention => "person" in m;

/** Whose side panel a mention of `person` opens, or null when it opens none. A guest's window
 *  knows the room's people by name alone. On the host's Mac the person at this Mac is the host and
 *  anyone else is the room member with that id; one without an id can't be told apart. */
export function mentionAuthor(person: Person, guest: boolean): Author | null {
  if (guest) return null;
  if (person.self) return { name: person.name, role: "host" };
  if (!person.id) return null;
  return { id: person.id, name: person.name, role: "guest" };
}

/** A handle's characters are those a mention can hold (see `HANDLE` in thread.ts), in any script.
 *  Accents go from Latin letters ("Émile" is @Emile); other scripts keep their marks, which can be
 *  vowels ("प्रिया"). A space inside a Chinese or Korean name goes ("李 雷" is @李雷), and a
 *  change of script inside a word becomes "-", where a mention would end. */
export function fullHandle(name: string): string {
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

/** Everyone else in a guest's room, as the host's app sends them with the tasks: who may be
 *  Accountable, then the Viewers (none from an older Yoke). The host is among the first by their
 *  Mac's account name, and left out once `host` names them. `choices` has each member's id; an older
 *  Yoke sends `people`, the names alone. */
export function sentPeople(sent: unknown, me: { member?: string; name?: string }, host: { id?: string | null; named: boolean }): Person[] {
  const from = (sent ?? {}) as { host?: unknown; people?: unknown; choices?: unknown; viewers?: unknown };
  const listed: unknown = from.choices ?? from.people;
  // A Viewer without an id couldn't be told from this person under an earlier name.
  const viewers = Array.isArray(from.viewers) ? from.viewers.filter((v) => typeof v?.id === "string" && v.id) : [];
  return [...(Array.isArray(listed) ? listed : []), ...viewers].flatMap((c: unknown): Person[] => {
    if (typeof c === "string") {
      const theHost = c === from.host;
      const left = theHost ? host.named : sameName(c, me.name ?? "");
      return left || !c.trim() ? [] : [{ name: c, ...(theHost && { host: true }) }];
    }
    const { id, name } = (c ?? {}) as { id?: unknown; name?: unknown };
    if (typeof name !== "string" || !name.trim() || (id && (id === me.member || id === host.id))) return [];
    return [typeof id === "string" && id ? { id, name } : { name }];
  });
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** One person: the same member, or the same name where either has no id to go by. */
const samePerson = (a: Person, b: Person) => (a.id && b.id ? a.id === b.id : sameName(a.name, b.name));

/** Each person's handles, the first one the one to offer: first name, then whole name. `taken`
 *  are the handles that already mean someone else, in any case. */
export function personMentions(project: string, people: readonly Person[], taken: Iterable<string>): PersonMention[] {
  const used = new Set(Array.from(taken, mentionKey));
  const unique: Person[] = [];
  for (const p of people) {
    if (!p.name.trim()) continue;
    const same = unique.findIndex((u) => samePerson(u, p));
    if (same < 0) unique.push(p);
    else unique[same] = { ...unique[same], id: unique[same].id ?? p.id, self: unique[same].self || p.self, host: unique[same].host || p.host };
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
  // Of people with one whole name, the host has it plain, else the lowest id, so every Mac numbers
  // them alike whatever order it lists them in.
  const rank = (i: number) => (unique[i].host ? "" : unique[i].id ?? "\uffff");
  const byRank = full.map((_, i) => i).sort((a, b) => (rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : a - b));
  const whole = full.map(() => false);
  const plain = new Set<string>();
  for (const i of byRank) if ((whole[i] = claim(full[i]))) plain.add(mentionKey(full[i]));
  // Numbered once every whole name is claimed, so none takes someone's real name.
  for (const i of byRank) {
    const name = full[i];
    if (whole[i] || !plain.has(mentionKey(name))) continue;
    for (let n = 2; !whole[i]; n++) whole[i] = claim((full[i] = `${name}-${n}`));
  }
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

/** `text` split around @-mentions of people by their whole name written with spaces, the way an
 *  agent writes it ("@Mark Ku"), longest name first, in any case. Only names of two or more words;
 *  a one-word name is an ordinary handle. A mention must start the text or follow a space or
 *  punctuation that isn't part of an address ("me@x.com" is none). `bare`: also the name without
 *  its @, anywhere but inside a word, and over a line break. */
export function spacedNameRuns<T extends { person: Person }>(text: string, people: readonly T[], bare = false): (string | { text: string; mention: T })[] {
  const words = (name: string) => name.trim().split(/\s+/);
  const key = (name: string) => words(name).join(" ").toLowerCase();
  // A whole name two people share is left to their handles, which tell them apart.
  const byName = new Map<string, T | null>();
  for (const m of people) {
    if (words(m.person.name).length < 2) continue;
    const k = key(m.person.name);
    const seen = byName.get(k);
    byName.set(k, seen === undefined || seen?.person === m.person ? m : null);
  }
  // Typed without its accents, a name is still theirs, unless it is someone else's as written.
  for (const m of [...byName.values()]) if (m && !byName.has(mentionKey(key(m.person.name)))) byName.set(mentionKey(key(m.person.name)), m);
  const named = [...byName].filter((e): e is [string, T] => e[1] !== null).sort((a, b) => b[0].length - a[0].length);
  if (!named.length || !(bare || text.includes("@"))) return [text];
  const escape = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['’]/g, "['’]");
  // One group per name, so a match names its person without folding case again.
  const groups = named.map(([n]) => `(${words(n).map(escape).join(bare ? String.raw`\s+` : String.raw`[^\S\r\n]+`)})`);
  const pattern = new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}_${bare ? "" : "@/.-"}])@${bare ? "?" : ""}(?:${groups.join("|")})(?![\p{L}\p{M}\p{N}_])`, "giu");
  const out: (string | { text: string; mention: T })[] = [];
  let at = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index! > at) out.push(text.slice(at, match.index));
    out.push({ text: match[0], mention: named[match.slice(1).findIndex((g) => g !== undefined)][1] });
    at = match.index! + match[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out.length ? out : [text];
}
