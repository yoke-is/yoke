// What a person typed about a task or epic and hasn't sent, by project and card. Kept on this Mac,
// so it is there when the card is opened again, after a restart too. A browser, which others may
// use, holds it only until its tab closes.
import { browserGuest } from "./platform";

const key = (project: string) => `yoke.card-drafts.${project}`;
const cache = new Map<string, Record<string, string>>();

function draftsOf(project: string): Record<string, string> {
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
  if (!browserGuest) try {
    if (Object.keys(all).length) localStorage.setItem(key(project), JSON.stringify(all));
    else localStorage.removeItem(key(project));
  } catch { /* kept until Yoke quits */ }
}

/** A project removed from Yoke, or left, takes its unsent words with it. */
export function forgetCardDrafts(project: string) {
  cache.delete(project);
  try { localStorage.removeItem(key(project)); } catch { /* nothing kept */ }
}
