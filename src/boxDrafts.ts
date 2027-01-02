// What a project's message box holds and hasn't sent, for each channel and thread, kept on this Mac
// so it is there after a restart. A browser, which others may use, keeps it in memory alone.
import { browserGuest } from "./platform";
import type { ReplyReference } from "./replyLogic";

/** What the box holds in one place. Attachments aren't kept, only their names, to say so. */
export interface Kept {
  text?: string;
  about?: string;
  mentions?: string[];
  pastes?: string[];
  reply?: ReplyReference;
  /** The channels it was written in. */
  written?: string[];
  files?: string[];
}

const key = (project: string) => `yoke.box-drafts.${project}`;
/** What each project's storage holds, as last read or written; absent when a write failed. */
const stored = new Map<string, string>();
/** Projects removed from Yoke while the window still lists them: nothing more of theirs is kept. */
const forgotten = new Set<string>();

/** Whether what was last saved for `project` is there after a restart. */
export const onDisk = (project: string) => stored.has(project);

/** Keep `places`, by place; false when this window can't. */
export function saveBox(project: string, places: Record<string, Kept>): boolean {
  if (browserGuest || forgotten.has(project)) return false;
  const now = Object.keys(places).length ? JSON.stringify(places) : "";
  if (stored.get(project) === now) return true;
  try {
    if (now) localStorage.setItem(key(project), now);
    else localStorage.removeItem(key(project));
    stored.set(project, now);
    return true;
  } catch {
    // Full, or refused: they are here until Yoke quits.
    stored.delete(project);
    return false;
  }
}

const words = (x: unknown) => (typeof x === "string" && x ? x : undefined);
const list = (x: unknown) => {
  const all = Array.isArray(x) ? x.filter((s): s is string => typeof s === "string" && !!s) : [];
  return all.length ? all : undefined;
};
function reply(x: unknown): ReplyReference | undefined {
  const r = x as ReplyReference | null | undefined;
  return r && [r.id, r.source, r.from, r.text].every((s) => typeof s === "string") ? r : undefined;
}

export function savedBox(project: string): Record<string, Kept> {
  if (browserGuest) return {};
  try {
    const all: unknown = JSON.parse(localStorage.getItem(key(project)) ?? "{}");
    if (!all || typeof all !== "object") return {};
    return Object.fromEntries(Object.entries(all).flatMap(([place, x]) => (x && typeof x === "object"
      ? [[place, { text: words(x.text), about: words(x.about), mentions: list(x.mentions), pastes: list(x.pastes), reply: reply(x.reply), written: list(x.written), files: list(x.files) }]]
      : [])));
  } catch {
    return {};
  }
}

/** A project removed from Yoke, or left, takes its unsent words with it. */
export function forgetBox(project: string) {
  forgotten.add(project);
  stored.delete(project);
  try { localStorage.removeItem(key(project)); } catch { /* nothing kept */ }
}

/** The window lists the projects that are `gone` no more: one joined again is kept as any other. */
export function dropBoxes(gone: (project: string) => boolean) {
  for (const project of [...forgotten]) if (gone(project)) forgotten.delete(project);
  for (const project of [...stored.keys()]) if (gone(project)) stored.delete(project);
}
