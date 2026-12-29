// What a person typed about a task or epic and hasn't sent, by project and card. Kept on this Mac,
// so it is there when the card is opened again, after a restart too. A browser, which others may
// use, holds it only until its tab closes.
import { browserGuest } from "./platform";
import { homeOf, movedInto } from "./projectHome";

const key = (project: string) => `yoke.card-drafts.${project}`;
const cache = new Map<string, Record<string, string>>();

function draftsOf(of: string): Record<string, string> {
  const project = homeOf(of);
  let all = cache.get(project);
  if (all) return all;
  if (!browserGuest) try {
    const saved: unknown = JSON.parse(localStorage.getItem(key(project)) ?? "{}");
    all = Object.fromEntries(Object.entries(saved && typeof saved === "object" ? saved : {}).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch { /* nothing readable was kept */ }
  all ??= {};
  cache.set(project, all);
  return all;
}

export const cardDraft = (project: string, card: string): string => draftsOf(project)[card] ?? "";

export function keepCardDraft(project: string, card: string, words: string) {
  const all = draftsOf(project);
  if (words.trim()) all[card] = words;
  else delete all[card];
  save(project);
}

/** The posts on their way, which aren't drafts: a card opened meanwhile mustn't offer them again. */
const going = new Set<{ project: string; card: string; words: string }>();

/** A post about a card is on its way. Until the returned function is called, its words are saved
 *  with the card's draft, so they come back with it if Yoke quits first. */
export function cardPostGoing(project: string, card: string, words: string): () => void {
  const post = { project: homeOf(project), card, words };
  going.add(post);
  save(post.project);
  return () => {
    if (going.delete(post)) save(post.project);
  };
}

function save(of: string) {
  if (browserGuest) return;
  const project = homeOf(of);
  const all: Record<string, string> = {};
  for (const post of going) if (post.project === project) all[post.card] = [all[post.card], post.words].filter(Boolean).join(" ");
  for (const [card, words] of Object.entries(draftsOf(project))) all[card] = [all[card], words].filter(Boolean).join(" ");
  try {
    if (Object.keys(all).length) localStorage.setItem(key(project), JSON.stringify(all));
    else localStorage.removeItem(key(project));
  } catch { /* kept until Yoke quits */ }
}

/** Why the last post about each card didn't go, by project and card, until its words change. */
const failures = new Map<string, Map<string, string>>();

export const cardFailure = (project: string, card: string) => failures.get(homeOf(project))?.get(card);

export function setCardFailure(of: string, card: string, why: string) {
  const project = homeOf(of);
  if (!failures.has(project)) failures.set(project, new Map());
  failures.get(project)!.set(card, why);
}

/** True when there was one. */
export const clearCardFailure = (project: string, card: string): boolean => failures.get(homeOf(project))?.delete(card) ?? false;

/** How many times each project's drafts were forgotten. */
const forgotten = new Map<string, number>();

/** Whether `project`'s drafts are still the ones there were at this call. A post or words that
 *  settle after they were forgotten are kept nowhere, even once the project is added again. */
export function cardDraftsStand(project: string): () => boolean {
  const at = forgotten.get(project);
  return () => forgotten.get(project) === at;
}

/** Shows words that came for a card whose box may be open. */
let toOpenBox = (_project: string, _card: string, _words: string) => {};
export function onCardWords(show: typeof toOpenBox) {
  toOpenBox = show;
}

/** The words kept for room `from`, whose project is now in `to`, go there, before any typed there. True
 *  when there were some. */
export function takeCardDrafts(from: string, to: string): boolean {
  const words = Object.entries(draftsOf(from));
  const there = draftsOf(to);
  for (const [card, said] of words) there[card] = [said, there[card]].filter(Boolean).join(" ");
  for (const post of going) if (post.project === from) post.project = to;
  for (const [card, why] of failures.get(from) ?? []) if (!cardFailure(to, card)) setCardFailure(to, card, why);
  cache.delete(from);
  failures.delete(from);
  save(to);
  try { localStorage.removeItem(key(from)); } catch { /* nothing kept */ }
  for (const [card, said] of words) toOpenBox(to, card, said);
  return words.length > 0;
}

/** A project removed from Yoke, or left, takes its unsent words with it, and what may still settle for
 *  a room it moved from. */
export function forgetCardDrafts(project: string) {
  for (const id of [project, ...movedInto(project)]) dropCardDrafts(id);
}

/** Forget what is kept for the one room `project`. */
export function dropCardDrafts(project: string) {
  forgotten.set(project, (forgotten.get(project) ?? 0) + 1);
  cache.delete(project);
  failures.delete(project);
  for (const post of [...going]) if (post.project === project) going.delete(post);
  try { localStorage.removeItem(key(project)); } catch { /* nothing kept */ }
}
