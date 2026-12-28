/** Searching the Inbox: every word typed must appear in an item, accents and case ignored, as ⌘K matches. */
import { normalized } from "./commandPaletteLogic";

/** The words of a search; none for a blank one, which shows everything. */
export function searchWords(query: string): string[] {
  return normalized(query.trim()).split(/\s+/).filter(Boolean);
}

/** Whether `text` holds every one of `words`. */
export function matchesAll(text: string, words: readonly string[]): boolean {
  const t = normalized(text);
  return words.every((w) => t.includes(w));
}

/** The line under the search field: how many of the Inbox's items the search shows. */
export function searchSummary(shown: number, total: number, query: string): string {
  const q = `“${query.trim()}”`;
  if (!shown) return `Nothing in the Inbox matches ${q}.`;
  return `${shown} of ${total} ${total === 1 ? "item matches" : "items match"} ${q}.`;
}
