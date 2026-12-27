// What a person typed in Settings, or in one of a project's forms, and hasn't saved or sent, by box.
// Kept on this Mac, so it is there when the form is opened again, after a restart too. A browser, which others may use, holds it only
// until its tab closes. Never given a password or a key: those boxes start empty.
import { browserGuest } from "./platform";
import { homeOf } from "./projectHome";

const KEY = "yoke.settings-drafts";
/** Longer words are here only until Yoke quits: the window's storage is small, and other settings share it. */
export const KEPT_CHARS = 200_000;
let drafts: Record<string, string> | null = null;

function all(): Record<string, string> {
  if (drafts) return drafts;
  if (!browserGuest) try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    drafts = Object.fromEntries(Object.entries(saved && typeof saved === "object" ? saved : {}).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch { /* nothing readable was kept */ }
  return (drafts ??= {});
}

/** The name box `name` goes by now: that of a project's form follows the project to a new room. */
const nameNow = (name: string) => {
  const project = name.slice(name.lastIndexOf(":") + 1);
  return name.slice(0, name.length - project.length) + homeOf(project);
};

/** The unsaved words of box `name`; an emptied box has "". */
export const settingsDraft = (name: string): string | undefined => all()[nameNow(name)];

/** Keep `words` as box `name`'s unsaved ones, or drop what is kept for it. */
export function keepSettingsDraft(box: string, words: string | null) {
  const name = nameNow(box);
  if (words === null) delete all()[name];
  else all()[name] = words;
  if (!browserGuest) try {
    const kept = Object.entries(all()).filter(([, w]) => w.length <= KEPT_CHARS);
    if (kept.length) localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(kept)));
    else localStorage.removeItem(KEY);
  } catch { /* kept until Yoke quits */ }
}

/** The name of the box `what` in `project`'s own forms. */
export const projectBox = (what: string, project: string) => `${what}:${project}`;

/** A project removed from Yoke, or left, takes its unsent words with it. */
export function forgetProjectDrafts(project: string) {
  for (const name of Object.keys(all())) if (name.endsWith(projectBox("", project))) keepSettingsDraft(name, null);
}

/** The words kept for room `from`, whose project is now in `to`, go there, before any typed there. True
 *  when there were some. */
export function takeProjectDrafts(from: string, to: string): boolean {
  const names = Object.keys(all()).filter((name) => name.endsWith(projectBox("", from)));
  for (const name of names) {
    const there = projectBox(name.slice(0, -projectBox("", from).length), to);
    keepSettingsDraft(there, [settingsDraft(name), settingsDraft(there)].filter(Boolean).join(" "));
    keepSettingsDraft(name, null);
  }
  return names.length > 0;
}

type Box = HTMLInputElement | HTMLTextAreaElement;

/** Says that what a box holds isn't saved, with a way back to what is. */
export function unsavedNote(discard: () => void): { el: HTMLElement; show: (what: string | null) => void } {
  const words = document.createElement("span");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "link";
  button.textContent = "Discard";
  // The box keeps the focus while this is pressed: one that saves when left would save what is discarded.
  button.addEventListener("mousedown", (e) => e.preventDefault());
  button.addEventListener("click", discard);
  const el = document.createElement("p");
  el.className = "help unsaved";
  el.append(words, " ", button);
  el.hidden = true;
  return {
    el,
    show: (what) => {
      if (what !== null && words.textContent !== what) words.textContent = what;
      if (el.hidden !== (what === null)) el.hidden = what === null;
    },
  };
}

/** Keeps what is typed in `box`, whose saved words `saved` gives once they are read. `loaded` goes
 *  after each read: it fills the box, unless the person has changed it. While `saving`, `saved` may be
 *  about to change, so words put back to it are a change too. */
export function keptBox(name: string, box: Box, saved: () => string | undefined, saving: () => boolean): { note: HTMLElement; loaded: () => void } {
  // Saving trims, so space at the ends is no edit.
  const same = (a: string, b: string) => a.trim() === b.trim();
  let shown: string | null = null;
  let edited = false;
  const note = unsavedNote(() => {
    box.value = saved() ?? "";
    typed();
    box.focus();
  });
  const check = () => {
    const now = saved();
    const unsaved = now === undefined || !same(box.value, now);
    if (!saving()) edited = unsaved;
    keepSettingsDraft(name, unsaved || edited ? box.value : null);
    note.show(unsaved && now !== undefined ? "Not saved yet." : null);
  };
  const typed = () => {
    edited = true;
    check();
  };
  box.addEventListener("input", typed);
  return {
    note: note.el,
    loaded: () => {
      const now = saved();
      if (now === undefined) return;
      if (shown === null) {
        edited = settingsDraft(name) !== undefined;
        box.value = settingsDraft(name) ?? now;
      } else if (!edited && same(box.value, shown) && !same(box.value, now)) box.value = now;
      shown = now;
      check();
    },
  };
}

export type Entry = Record<"keep" | "unkeep" | "sent", () => void>;

/** Keeps what is typed in a box of a form that adds or sends something, until `sent`. `unkeep` leaves
 *  the words in the box alone, for a form that was cancelled, and `keep` keeps them again. */
export function keptEntry(name: string, box: Box): Entry {
  box.value = settingsDraft(name) ?? "";
  const keep = () => keepSettingsDraft(name, box.value || null);
  box.addEventListener("input", keep);
  return {
    keep,
    unkeep: () => keepSettingsDraft(name, null),
    sent: () => {
      // The same form opened since may hold newer words.
      if (settingsDraft(name) === box.value) keepSettingsDraft(name, null);
      box.value = "";
    },
  };
}
