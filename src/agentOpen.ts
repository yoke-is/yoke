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
}
