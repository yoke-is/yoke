/** Which agent rows in the Agents panel the person opened. Closed is the default; the choice is
 * kept per project and agent, across restarts. */
const KEY = "yoke.agents-open";

let open: Set<string> | null = null;

const keyOf = (project: string, cook: string) => `${project}:${cook}`;

function load(): Set<string> {
  if (open) return open;
  open = new Set();
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (Array.isArray(stored)) for (const k of stored) if (typeof k === "string") open.add(k);
  } catch { /* an unreadable list opens nothing */ }
  return open;
}

export function isOpen(project: string, cook: string): boolean {
  return load().has(keyOf(project, cook));
}

export function setOpen(project: string, cook: string, on: boolean) {
  const all = load();
  if (on) all.add(keyOf(project, cook));
  else all.delete(keyOf(project, cook));
  try { localStorage.setItem(KEY, JSON.stringify([...all])); } catch { /* still open for this session */ }
}

/** Forgets what was read, so the next call reads storage again (tests). */
export function reloadOpen() {
  open = null;
  folded = null;
}

/** Which levels of the agents tree the person folded: a person's agents, or one Mac's. Open is the
 * default, the opposite of an agent row's, so the list shows everyone until someone folds it. Kept
 * across restarts, for every project the person or Mac shows in. */
const FOLDED_KEY = "yoke.agents-folded";

let folded: Set<string> | null = null;

function loadFolded(): Set<string> {
  if (folded) return folded;
  folded = new Set();
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? "[]");
    if (Array.isArray(stored)) for (const k of stored) if (typeof k === "string") folded.add(k);
  } catch { /* an unreadable list folds nothing */ }
  return folded;
}

export function isFolded(level: string): boolean {
  return loadFolded().has(level);
}

export function setFolded(level: string, on: boolean) {
  const all = loadFolded();
  if (on) all.add(level);
  else all.delete(level);
  try { localStorage.setItem(FOLDED_KEY, JSON.stringify([...all])); } catch { /* still folded for this session */ }
}
