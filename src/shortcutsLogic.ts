import table from "./shortcuts.json";

/** One keyboard shortcut. `accel` is in the native menu's syntax ("Cmd+Shift+C"), so the menu,
 *  the window's key handler and the pills all read the same table. */
export interface Shortcut {
  id: string;
  accel: string;
  /** A letter that does the same on its own, while nothing on screen takes typing. */
  key?: string;
  label: string;
  group: string;
  menu?: string;
}

export const SHORTCUTS: readonly Shortcut[] = table;
const byId = new Map(SHORTCUTS.map((s) => [s.id, s]));

export function shortcut(id: string): Shortcut | undefined {
  return byId.get(id);
}

interface Combo {
  meta: boolean;
  shift: boolean;
  /** A letter, matched by the character it types; anything else, by the key's position. */
  letter?: string;
  code: string;
}

const CODES: Record<string, string> = { Left: "ArrowLeft", ",": "Comma", ".": "Period", "/": "Slash", "[": "BracketLeft", "]": "BracketRight", Escape: "Escape" };
const GLYPHS: Record<string, string> = { Escape: "Esc", Left: "←" };

function parse(accel: string): Combo {
  const parts = accel.split("+");
  const key = parts.pop()!;
  const code = CODES[key] ?? (/^\d$/.test(key) ? `Digit${key}` : `Key${key.toUpperCase()}`);
  return { meta: parts.includes("Cmd"), shift: parts.includes("Shift"), code, letter: /^[A-Z]$/i.test(key) ? key.toLowerCase() : undefined };
}

/** How the key reads on a Mac: "⌘⇧C", "⌘,", "Esc". */
export function glyphs(accel: string): string {
  const parts = accel.split("+");
  const key = parts.pop()!;
  return `${parts.includes("Cmd") ? "⌘" : ""}${parts.includes("Shift") ? "⇧" : ""}${GLYPHS[key] ?? key}`;
}

/** The same keys for assistive tech, in aria-keyshortcuts syntax. */
export function ariaKeys(accel: string): string {
  return accel.replace("Cmd", "Meta").replace(/\bLeft$/, "ArrowLeft");
}

type Key = Pick<KeyboardEvent, "key" | "code" | "metaKey" | "shiftKey" | "ctrlKey" | "altKey">;

/** The shortcut a key press means, if any. Letters match the character they type, as the native
 *  menu does, so ⌘⇧C is the key labelled C on any layout; digits and punctuation match by position,
 *  so ⌘⇧. is found though the browser reports its key as ">". Control and Option never match:
 *  ⌃K and friends belong to text fields and the terminal. */
export function shortcutFor(e: Key): Shortcut | undefined {
  if (e.ctrlKey || e.altKey) return undefined;
  return SHORTCUTS.find((s) => sameKey(s.accel, e) && parse(s.accel).meta === e.metaKey);
}

/** Whether `e` is `accel`'s key, with Shift or without as it says, whatever else is held. */
export function sameKey(accel: string, e: Key): boolean {
  const c = parse(accel);
  // A layout that types no Latin letter (Cyrillic, Greek) falls back to the key's position, as macOS menus do.
  const latin = /^[a-z]$/i.test(e.key ?? "");
  const same = c.letter && latin ? e.key.toLowerCase() === c.letter : c.code === e.code;
  return same && c.shift === e.shiftKey;
}

/** The shortcut a letter means on its own, if any. */
export function oneKeyFor(e: Key): Shortcut | undefined {
  if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return undefined;
  const latin = /^[a-z]$/i.test(e.key ?? "");
  return SHORTCUTS.find((s) => s.key && (latin ? e.key.toUpperCase() === s.key : e.code === `Key${s.key}`));
}

/** The project `step` places from `current` in sidebar order, wrapping at either end. */
export function stepProject(ids: readonly string[], current: string | null, step: 1 | -1): string | undefined {
  if (!ids.length) return undefined;
  const at = current === null ? -1 : ids.indexOf(current);
  if (at < 0) return step === 1 ? ids[0] : ids[ids.length - 1];
  return ids[(at + step + ids.length) % ids.length];
}

/** The shortcuts grouped for the ⌘/ sheet, in table order; ⌘1–⌘9 collapse into one row.
 *  `oneKey`: with the letters that work on their own. */
export function sheetRows(oneKey = false): { group: string; rows: { keys: string[]; label: string }[] }[] {
  const groups = new Map<string, { keys: string[]; label: string }[]>();
  for (const s of SHORTCUTS) {
    if (/^project-[2-9]$/.test(s.id)) continue;
    const row = s.id === "project-1" ? { keys: ["⌘1–⌘9"], label: "Projects, in sidebar order" } : { keys: [...(oneKey && s.key ? [s.key] : []), glyphs(s.accel)], label: s.label.replace(/…$/, "") };
    groups.set(s.group, [...(groups.get(s.group) ?? []), row]);
  }
  return [...groups].map(([group, rows]) => ({ group, rows }));
}
