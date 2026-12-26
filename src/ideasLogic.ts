// The Ideas list: which group each idea is in, and when something last happened to it.
import { shortDate } from "./mentionMenuLogic";

export interface Idea {
  id: string;
  title: string;
  words: string;
  by: string | null;
  created_at: string | null;
  comments: number | null;
  set_aside: boolean;
}

/** What the project's chat says about an idea. */
export interface Talk {
  messages: number;
  /** When the latest was sent; null with none. */
  last: number | null;
}

export interface IdeaRow {
  idea: Idea;
  /** Its messages, comments and sketches. */
  entries: number;
  /** Its latest message, or when it was added; null when neither is known. */
  at: number | null;
}

export interface IdeaGroup {
  title: "Being discussed" | "New" | "Set aside";
  rows: IdeaRow[];
}

/** An idea is being discussed once anyone said something about it or added a sketch to it. */
export function groupIdeas(ideas: readonly Idea[], talk: (id: string) => Talk): IdeaGroup[] {
  const groups: IdeaGroup[] = [{ title: "Being discussed", rows: [] }, { title: "New", rows: [] }, { title: "Set aside", rows: [] }];
  for (const idea of ideas) {
    const { messages, last } = talk(idea.id);
    const added = Date.parse(idea.created_at ?? "");
    const at = last ?? (Number.isFinite(added) ? added : null);
    // A sketch is attached by a comment, so the comments count it too.
    const entries = messages + (idea.comments ?? 0);
    groups[idea.set_aside ? 2 : entries ? 0 : 1].rows.push({ idea, entries, at });
  }
  for (const g of groups) g.rows.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  return groups.filter((g) => g.rows.length);
}

/** "now", "12 min", "2 h", then "Yesterday" or "Dec 19". */
export function rowTime(at: number, now: number): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes} min`;
  const day = shortDate(at, now);
  return day === "Today" ? `${Math.floor(minutes / 60)} h` : day;
}

/** "added by Mark Smith today", with whatever is known. */
export function addedLine(idea: Idea, now: number): string {
  const at = Date.parse(idea.created_at ?? "");
  const day = Number.isFinite(at) ? shortDate(at, now) : "";
  const when = day === "Today" || day === "Yesterday" ? day.toLowerCase() : day && `on ${day}`;
  return ["added", idea.by && `by ${idea.by}`, when].filter(Boolean).join(" ");
}
