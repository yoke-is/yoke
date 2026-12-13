import table from "./shortcuts.json";

/** One keyboard shortcut. `accel` is in the native menu's syntax ("Cmd+Shift+C"), so the menu,
 *  the window's key handler and the pills all read the same table. */
export interface Shortcut {
  id: string;
  accel: string;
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
  code: string;
}

const CODES: Record<string, string> = { ",": "Comma", ".": "Period", "/": "Slash", "[": "BracketLeft", "]": "BracketRight", Escape: "Escape" };
const GLYPHS: Record<string, string> = { Escape: "Esc" };

function parse(accel: string): Combo {
  const parts = accel.split("+");
  const key = parts.pop()!;
  const code = CODES[key] ?? (/^\d$/.test(key) ? `Digit${key}` : `Key${key.toUpperCase()}`);
  return { meta: parts.includes("Cmd"), shift: parts.includes("Shift"), code };
}

/** How the key reads on a Mac: "⌘⇧C", "⌘,", "Esc". */
export function glyphs(accel: string): string {
  const parts = accel.split("+");
  const key = parts.pop()!;
  return `${parts.includes("Cmd") ? "⌘" : ""}${parts.includes("Shift") ? "⇧" : ""}${GLYPHS[key] ?? key}`;
}

/** The same keys for assistive tech, in aria-keyshortcuts syntax. */
export function ariaKeys(accel: string): string {
  return accel.replace("Cmd", "Meta").replace(/\+([a-z])$/, (_, k: string) => `+${k.toUpperCase()}`);
}

type Key = Pick<KeyboardEvent, "code" | "metaKey" | "shiftKey" | "ctrlKey" | "altKey">;

/** The shortcut a key press means, if any. Matched by physical key, so ⌘⇧. is found though the
 *  browser reports its key as ">". Control and Option never match: ⌃K and friends belong to text
 *  fields and the terminal. */
export function shortcutFor(e: Key): Shortcut | undefined {
  if (e.ctrlKey || e.altKey) return undefined;
  return SHORTCUTS.find((s) => {
    const c = parse(s.accel);
    return c.code === e.code && c.meta === e.metaKey && c.shift === e.shiftKey;
  });
}

/** The project `step` places from `current` in sidebar order, wrapping at either end. */
export function stepProject(ids: readonly string[], current: string | null, step: 1 | -1): string | undefined {
  if (!ids.length) return undefined;
  const at = current === null ? -1 : ids.indexOf(current);
  if (at < 0) return step === 1 ? ids[0] : ids[ids.length - 1];
  return ids[(at + step + ids.length) % ids.length];
}

/** The shortcuts grouped for the ⌘/ sheet, in table order; ⌘1–⌘9 collapse into one row. */
export function sheetRows(): { group: string; rows: { keys: string; label: string }[] }[] {
  const groups = new Map<string, { keys: string; label: string }[]>();
  for (const s of SHORTCUTS) {
    if (/^project-[2-9]$/.test(s.id)) continue;
    const row = s.id === "project-1" ? { keys: "⌘1–⌘9", label: "Projects, in sidebar order" } : { keys: glyphs(s.accel), label: s.label.replace(/…$/, "") };
    groups.set(s.group, [...(groups.get(s.group) ?? []), row]);
  }
  return [...groups].map(([group, rows]) => ({ group, rows }));
}
