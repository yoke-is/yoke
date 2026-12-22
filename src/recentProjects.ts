// The projects this person opened last in this app, newest first, for the project menu.

const KEY = "yoke.recentProjects";
const KEPT = 20;

/** The project on screen when it was last looked at; undefined until a first one is seen. */
let seen: string | undefined;

export function recentProjects(): string[] {
  try {
    const ids: unknown = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? "[]");
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/** Tell it which project is open. The one a launch starts on is chosen by Yoke, so it counts only
 *  once the person moves on from it, just behind the one they moved to. */
export function noteOpenProject(id: string | null): void {
  if (!id || id === seen) return;
  const opened = seen === undefined ? [] : [id, seen];
  seen = id;
  if (!opened.length) return;
  const ids = [...new Set([...opened, ...recentProjects()])].slice(0, KEPT);
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(ids));
  } catch { /* Storage is full or off: the menu falls back to list order. */ }
}

/** For tests: as at a fresh launch. */
export function resetRecentProjects(): void {
  seen = undefined;
}
