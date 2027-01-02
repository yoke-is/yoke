// The people in a project (the host and the people admitted to its room) as @-mention handles.
// A person answers to their first name ("@Mark") while no one else in the project shares it, and
// always to their whole name joined with hyphens ("@Mark-Smith"). A name an agent, a Concierge or
// a project already answers to stays theirs: mentioning it still reaches that agent.
// Handles come from who is in the project now, on each Mac: when a second Mark joins, "@Mark"
// stops meaning either, and an older message's "@Mark" shows as plain text from then on.

import { authoredMentions, mentionKey, mentionSource, scriptRuns, splitMentions, withoutShared, type Author, type Mentionable } from "./thread";

/** What a person without a name is called; it names no one, so it is never offered. */
export const NO_NAME = "Someone with no name";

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

let whole: { project: string; people: readonly Person[]; names: PersonMention[] } | undefined;

/** `people` by their whole names, whoever else has them: an agent of exactly the same name gets the
 *  message (`agentWords`), but the chat shows the person. The same list again until one of them changes. */
export function wholeNameMentions(project: string, people: readonly Person[]): PersonMention[] {
  // Every field there is, so one added to Person later is compared too.
  const same = (a: Person, b: Person) => (Object.keys({ ...a, ...b }) as (keyof Person)[]).every((k) => a[k] === b[k]);
  if (whole?.project !== project || whole.people.length !== people.length || people.some((x, i) => !same(x, whole!.people[i])))
    whole = { project, people, names: personMentions(project, people, []).filter((m) => mentionKey(m.handle) === mentionKey(fullHandle(m.label))) };
  return whole.names;
}

/** Whether `text` @-mentions one of `handles` outside code and quotes. */
export function mentionsAny(text: string, handles: readonly string[]): boolean {
  if (!handles.length) return false;
  const mine = new Set(handles.map(mentionKey));
  return authoredMentions(text, (m) => mine.has(m)).some((m) => mine.has(m));
}

/** `text`, as written, split around each of `people`'s whole names after an @ outside code and quotes:
 *  read before any @name, or the name's first word would be an agent's. */
export function wholeNameRuns<T extends { person: Person }>(text: string, people: () => readonly T[]): { text: string; mention?: T }[] {
  if (!text.includes("@")) return [{ text }];
  // Markdown's _ can touch either end of a name.
  const source = mentionSource(text).replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, " ");
  let at = 0;
  return spacedNameRuns(source, people()).map((run) => {
    const [length, mention] = typeof run === "string" ? [run.length] : [run.text.length, run.mention];
    return { text: text.slice(at, (at += length)), mention };
  });
}

/** `text` with the @-mentions of people by their whole names blanked out, each letter in place, so
 *  what is left says which agents it names. `people` are those the chat draws by their whole names;
 *  one whose name is also that of one of `everyoneElse`, all else an @name can mean, is left as written. */
export function agentWords(text: string, people: readonly PersonMention[], everyoneElse: () => readonly Mentionable[]): string {
  const runs = wholeNameRuns(text, () => people);
  if (!runs.some((r) => r.mention) && !splitMentions(text, [...people]).some((r) => r.mention)) return text;
  const others = everyoneElse();
  const taken = new Set(others.flatMap((m) => [mentionKey(m.handle), mentionKey(fullHandle(m.label))]));
  const theirs = people.filter((m) => !taken.has(mentionKey(m.handle)));
  const keys = new Set(theirs.map((m) => mentionKey(m.handle)));
  const blank = (run: string) => "\0".repeat(run.length);
  const spaced = runs.map((r) => (r.mention && theirs.includes(r.mention) ? blank(r.text) : r.text)).join("");
  return splitMentions(spaced, [...theirs, ...others]).map((r) => (r.mention && keys.has(mentionKey(r.text.slice(1))) ? blank(r.text) : r.text)).join("");
}

/** What finds the names of a list of people, and whose each of its groups is. Null when it has none to find. */
type Names<T> = { pattern: RegExp; whose: T[] } | null;
/** Kept for each list, `bare` or not, as long as the list is: a long message asks at every run of its text. */
const kept = [new WeakMap<object, Names<unknown>>(), new WeakMap<object, Names<unknown>>()];

function namesOf<T extends { person: Person }>(people: readonly T[], bare: boolean): Names<T> {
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
  if (!named.length) return null;
  const escape = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['’]/g, "['’]");
  // One group per name, so a match names its person without folding case again.
  const groups = named.map(([n]) => `(${words(n).map(escape).join(bare ? String.raw`\s+` : String.raw`[^\S\r\n]+`)})`);
  const pattern = new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}_${bare ? "" : "@/.-"}])@${bare ? "?" : ""}(?:${groups.join("|")})(?![\p{L}\p{M}\p{N}_])`, "giu");
  return { pattern, whose: named.map(([, m]) => m) };
}

/** `text` split around @-mentions of people by their whole name written with spaces, the way an
 *  agent writes it ("@Mark Ku"), longest name first, in any case. Only names of two or more words;
 *  a one-word name is an ordinary handle. A mention must start the text or follow a space or
 *  punctuation that isn't part of an address ("me@x.com" is none). `bare`: also the name without
 *  its @, anywhere but inside a word, and over a line break. */
export function spacedNameRuns<T extends { person: Person }>(text: string, people: readonly T[], bare = false): (string | { text: string; mention: T })[] {
  if (!(bare || text.includes("@"))) return [text];
  let names = kept[+bare].get(people) as Names<T> | undefined;
  if (names === undefined) kept[+bare].set(people, (names = namesOf(people, bare)));
  if (!names) return [text];
  const out: (string | { text: string; mention: T })[] = [];
  let at = 0;
  for (const match of text.matchAll(names.pattern)) {
    if (match.index! > at) out.push(text.slice(at, match.index));
    out.push({ text: match[0], mention: names.whose[match.slice(1).findIndex((g) => g !== undefined)] });
    at = match.index! + match[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out.length ? out : [text];
}
