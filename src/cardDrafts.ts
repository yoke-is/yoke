// What a person typed about a task or epic and hasn't sent, by project and card. Kept on this Mac,
// so it is there when the card is opened again, after a restart too. A browser, which others may
// use, holds it only until its tab closes, and so does any window for a project that moved to its
// server.
import { hasMoved, surelyMoved } from "./movedProjects";
import { browserGuest } from "./platform";

const KEY = "yoke.card-drafts.";
const key = (project: string) => KEY + project;
const cache = new Map<string, Record<string, string>>();

function draftsOf(project: string): Record<string, string> {
  let all = cache.get(project);
  if (all) return all;
  all = browserGuest ? {} : savedOf(project);
  cache.set(project, all);
  return all;
}

function savedOf(project: string): Record<string, string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key(project)) ?? "{}");
    return Object.fromEntries(Object.entries(saved && typeof saved === "object" ? saved : {}).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    return {}; // nothing readable was kept
  }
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
  const post = { project, card, words };
  going.add(post);
  save(project);
  return () => {
    if (going.delete(post)) save(project);
  };
}

function save(project: string) {
  if (browserGuest) return;
  let all: Record<string, string> = {};
  for (const post of going) if (post.project === project) all[post.card] = [all[post.card], post.words].filter(Boolean).join(" ");
  for (const [card, words] of Object.entries(draftsOf(project))) all[card] = [all[card], words].filter(Boolean).join(" ");
  // Of these, only what was saved before may stay, for a card that still has words.
  if (hasMoved(project)) all = surelyMoved(project) ? {} : Object.fromEntries(Object.entries(savedOf(project)).filter(([card]) => card in all));
  try {
    if (Object.keys(all).length) localStorage.setItem(key(project), JSON.stringify(all));
    else localStorage.removeItem(key(project));
  } catch { /* kept until Yoke quits */ }
}

/** Take the drafts of projects known to have moved out of storage, into this window, and put back those
 *  of any that hasn't. */
export function holdMovedDrafts() {
  if (browserGuest) return;
  const kept = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? "");
  const saved = kept.filter((k) => k.startsWith(KEY)).map((k) => k.slice(KEY.length));
  for (const project of new Set([...saved.filter(hasMoved), ...cache.keys()])) save(project);
}

/** Why the last post about each card didn't go, by project and card, until its words change. */
const failures = new Map<string, Map<string, string>>();

export const cardFailure = (project: string, card: string) => failures.get(project)?.get(card);

export function setCardFailure(project: string, card: string, why: string) {
  if (!failures.has(project)) failures.set(project, new Map());
  failures.get(project)!.set(card, why);
}

/** True when there was one. */
export const clearCardFailure = (project: string, card: string): boolean => failures.get(project)?.delete(card) ?? false;

/** How many times each project's drafts were forgotten. */
const forgotten = new Map<string, number>();

/** Whether `project`'s drafts are still the ones there were at this call. A post or words that
 *  settle after they were forgotten are kept nowhere, even once the project is added again. */
export function cardDraftsStand(project: string): () => boolean {
  const at = forgotten.get(project);
  return () => forgotten.get(project) === at;
}

/** A project removed from Yoke, or left, takes its unsent words with it. */
export function forgetCardDrafts(project: string) {
  forgotten.set(project, (forgotten.get(project) ?? 0) + 1);
  cache.delete(project);
  failures.delete(project);
  for (const post of [...going]) if (post.project === project) going.delete(post);
  try { localStorage.removeItem(key(project)); } catch { /* nothing kept */ }
}
