// Which half of Ship is shown, Board or Deploys, and which pull requests are folded on its board.
// Both stay on this Mac.
export type ShipTab = "board" | "deploys";
const TAB_KEY = "yoke.ship";
const FOLDS_KEY = "yoke.ship.folds.";

export const shipTab = (): ShipTab => (localStorage.getItem(TAB_KEY) === "deploys" ? "deploys" : "board");
export const setShipTab = (tab: ShipTab) => localStorage.setItem(TAB_KEY, tab);

/** The numbers of the project's folded pull requests. */
export function savedFolds(project: string): Set<number> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(FOLDS_KEY + project) ?? "[]");
    return new Set(Array.isArray(saved) ? saved.filter((n) => typeof n === "number") : []);
  } catch {
    return new Set();
  }
}

export function saveFolds(project: string, folds: ReadonlySet<number>) {
  if (folds.size) localStorage.setItem(FOLDS_KEY + project, JSON.stringify([...folds]));
  else localStorage.removeItem(FOLDS_KEY + project);
}
